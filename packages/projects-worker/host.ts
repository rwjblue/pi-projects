#!/usr/bin/env node
import { createServer, type Server, type Socket } from "node:net";
import type { Models } from "@earendil-works/pi-ai";
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openRegistry, type Registry } from "./registry.ts";
import { RESEARCH_VERSION, REVIEW_VERSION, socketPath, uuid, VERSION } from "./durable-protocol.ts";
import { openWorker } from "./worker.ts";
import { workerVersion } from "./installation.ts";
import { reviewPermission } from "./review.ts";
import type { CommandReceipt, WorkerCommand, WorkerRequest, WorkerResponses, WorkerView } from "./protocol-types.ts";

type Worker = Awaited<ReturnType<typeof openWorker>>;
type HostOptions = {
  models: Models;
  admissionBoundary?: (command: WorkerCommand, receipt: CommandReceipt) => void | Promise<void>;
  effectBoundary?: (tool: string) => void | Promise<void>;
  researchFixture?: boolean; now?: () => number; onError?: (message: string) => void;
};

// Research stays fixture-only until the effective provider destination and
// run authority are both enforced at send time. The CLI never sets this flag.
export async function startHost(file: string,
  { models, admissionBoundary, effectBoundary, researchFixture = false, now = Date.now, onError = console.error }: HostOptions) {
  if (!isAbsolute(file) || !process.getuid) throw new Error("Worker host requires a local Unix account and absolute registry path.");
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw new Error("Worker registry directory must be an owned private directory (0700).");
  const socket = socketPath(file);
  if (Buffer.byteLength(socket) >= 100) throw new Error("Worker socket path is too long; choose a shorter private registry directory.");
  const lockPath = join(dir, "worker-host.lock.sqlite");
  const lock = new DatabaseSync(lockPath);
  let store: Registry, server: Server, timer: NodeJS.Timeout | undefined, pumping: Promise<void> | undefined;
  let listening = false, stopping = false;
  const sessions = new Map<string, Promise<Worker>>();
  const peers = new Set<Socket>();
  const inFlight = new Set<Promise<unknown>>();
  const reviewAbort = new AbortController();
  let reviewing = false, reviewRevision = 0;
  const lanes = new Map<string, Promise<unknown>>();
  const projected = new Map<string, { key: string; reports: number }>();
  function inLane<T>(worker: string, operation: () => Promise<T>) {
    const work = (lanes.get(worker) ?? Promise.resolve()).then(operation, operation);
    lanes.set(worker, work);
    return work.finally(() => { if (lanes.get(worker) === work) lanes.delete(worker); });
  }
  async function close() {
    stopping = true;
    reviewAbort.abort();
    clearInterval(timer);
    for (const sock of peers) sock.destroy();
    if (listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await pumping?.catch(() => {});
    await Promise.allSettled([...inFlight]);
    await Promise.allSettled([...sessions.values()].map(async p => (await p).close()));
    store?.close();
    lock.close();
  }
  async function get(worker: string, create = false) {
    if (!uuid(worker)) throw new Error("Invalid worker ID.");
    const binding = store.durable.binding(worker);
    if (!binding) throw new Error("Unknown Durable worker.");
    if (binding.scope.research !== undefined && researchFixture !== true) throw new Error("Research workers are disabled outside fixtures.");
    let handle = sessions.get(worker);
    if (!handle) {
      const db = join(dir, `${worker}.sqlite`);
      if (!create) {
        try { if (!lstatSync(db).isFile()) throw new Error("Invalid worker database."); }
        catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; }
      }
      handle = openWorker(db, binding.scope, { models, effectBoundary, now,
        checkApproved: id => store.durable.admit(id, { accepted: true }),
        checkFull: tool => store.durable.authorizeFull(worker, tool),
        checkResearch: scope => store.durable.authorizeResearch(worker, scope), onReport: report => onError(`Durable ${report.kind}`) });
      sessions.set(worker, handle);
    }
    return handle;
  }
  async function apply(id: string) {
    if (!uuid(id)) throw new Error("Invalid command ID.");
    const saved = store.durable.intent(id);
    if (!saved) throw new Error("No approved intent for that ID.");
    const { worker, kind } = saved.command;
    return inLane(worker, async () => {
      let w = await get(worker);
      const seen = await w?.receipt(id);
      if (seen) {
        store.durable.record(id, seen);
        return seen; // Never resumes merely because a reply was lost.
      }
      const { command, scope } = store.durable.admit(id);
      w ??= await get(worker, kind === "dispatch");
      if (!w) throw new Error("Dispatch must be admitted before interacting with a worker.");
      const record = async (receipt: CommandReceipt) => {
        await admissionBoundary?.(command, receipt);
        store.durable.record(id, receipt);
      };
      const researchDispatch = kind === "dispatch" && scope.research !== undefined;
      const receipt = await w.submit(command, () => store.durable.admit(id), researchDispatch ? record : undefined);
      if (!researchDispatch) await record(receipt);
      await projectWorker(worker, w);
      return receipt;
    });
  }
  // Both pump and apply take the same lane before inspecting. A model can
  // keep streaming, but an older snapshot can't commit after a newer one.
  async function projectWorker(worker: string, w: Worker) {
    const view = await w.inspect();
    if (view.rev === 0) { store.durable.expireDispatch(worker); return; }
    const key = JSON.stringify([view.rev, view.run, view.question?.id, view.effect?.question,
      view.stopping, view.paused, view.failure, view.question?.kind === "permission" ? reviewRevision : null]);
    const previous = projected.get(worker);
    if (previous?.key === key) return;
    startReview(worker, view, w);
    const settled = await w.settledHandback(view);
    store.durable.project(worker, { ...view, handbacks: view.handbacks.slice(previous?.reports ?? 0) }, process.pid, settled);
    projected.set(worker, { key, reports: view.handbacks.length });
  }
  function startReview(worker: string, view: WorkerView, w: Worker) {
    if (reviewing || stopping) return;
    const review = store.durable.beginReview(worker, view);
    if (!review) return;
    const question = review.expected.question;
    reviewing = true;
    const signal = AbortSignal.any([reviewAbort.signal, AbortSignal.timeout(30_000)]);
    const work = (async () => {
      let command: WorkerCommand<"decide"> | undefined;
      try {
        const verdict = await Promise.race([reviewPermission(models, review, signal), new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        const current = await w.inspect();
        signal.throwIfAborted();
        command = store.durable.saveReview(review, verdict, current);
        if (!command) return;
        const receipt = await apply(command.id);
        store.durable.settleReview(question, receipt.state === "applied" ? verdict.decision === "allow" ? "allowed" : "denied" : "unconfirmed");
      } catch {
        // Never re-run the reviewer or re-send a command on a timeout/crash.
        // A human can review the existing question or look up the saved receipt.
        store.durable.settleReview(question, command ? "unconfirmed" : "escalated",
          command ? `Decision delivery not confirmed. Check receipt ${command.id}.`
            : "Coordinator review unavailable or request changed. Review the current request manually.");
      }
    })();
    inFlight.add(work);
    void work.catch(() => onError("Could not record coordinator review outcome.")).finally(() => {
      inFlight.delete(work);
      reviewing = false;
      reviewRevision++; // Project a still-parked escalation even if WorkerView didn't change.
    });
  }
  async function request(data: WorkerRequest & { v: number }): Promise<WorkerResponses[keyof WorkerResponses]> {
    if (stopping || data?.v !== VERSION) throw new Error("Unsupported worker protocol or host closing.");
    if (data.op === "ping") return { ready: true, permissionReview: REVIEW_VERSION, packageVersion: workerVersion, pid: process.pid,
      ...(researchFixture === true ? { research: RESEARCH_VERSION } : {}) };
    if (data.op === "apply") return apply(data.id);
    const w = await get(data.worker);
    if (data.op === "receipt" && uuid(data.id)) {
      const receipt = await w?.receipt(data.id);
      if (receipt) store.durable.record(data.id, receipt);
      return receipt ?? null;
    }
    if (!w) throw new Error("No admitted dispatch for this worker. Inspection never starts work.");
    if (data.op === "inspect") return w.inspect();
    if (data.op === "history" && Number.isSafeInteger(data.after) && data.after >= 0) return w.history(data.after);
    throw new Error("Unsupported worker request.");
  }
  try {
    // OS releases this transaction on SIGKILL. Never unlink a socket or open
    // a worker store before owning it, including after an ambiguous launch.
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    chmodSync(lockPath, 0o600);
    store = openRegistry({ file, now });
    store.durable.interruptReviews();
    try {
      if (!lstatSync(socket).isSocket()) throw new Error("Refusing to replace a non-socket at the worker endpoint.");
      unlinkSync(socket);
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    server = createServer(sock => {
      peers.add(sock);
      sock.on("error", () => {});
      sock.on("close", () => peers.delete(sock));
      sock.setTimeout(15_000, () => sock.destroy());
      const parts: Buffer[] = [];
      let length = 0;
      function read(chunk: Buffer) {
        length += chunk.length;
        if (length > 8192) { sock.destroy(); return; }
        parts.push(chunk);
        if (!chunk.includes(10)) return;
        sock.off("data", read);
        const work = Promise.resolve().then(() => request(JSON.parse(Buffer.concat(parts).toString()) as WorkerRequest & { v: number }));
        inFlight.add(work);
        void work.then(value => sock.end(JSON.stringify({ ok: true, value }) + "\n"),
          err => sock.end(JSON.stringify({ ok: false, error: err.message }) + "\n"))
          .finally(() => inFlight.delete(work));
      }
      sock.on("data", read);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => { listening = true; resolve(); });
    });
    chmodSync(socket, 0o600);
    // Only project already-persisted state on startup. An empty reservation
    // never creates a worker, and recovered Harnesses open paused.
    const pump = async () => {
      for (const { scope } of store.durable.list()) {
        if (lanes.has(scope.id)) continue; // An apply is in flight; don't stall other workers.
        try {
          await inLane(scope.id, async () => {
            const w = await get(scope.id);
            if (!w) { store.durable.expireDispatch(scope.id); return; }
            await w.tick();
            await projectWorker(scope.id, w);
          });
        } catch (err) { onError(`Could not project worker ${scope.id}: ${(err as Error).message}`); }
      }
    };
    timer = setInterval(() => {
      if (!pumping && !stopping) pumping = pump().catch((err: Error) => onError(err.message)).finally(() => { pumping = undefined; });
    }, 150);
    return { close };
  } catch (err) {
    await close();
    throw err;
  }
}

const realpathOptions = { encoding: "utf8" as const, throwIfNoEntry: false };
if (process.argv[1] && process.argv[1] !== "-" && realpathSync(process.argv[1], realpathOptions) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const [file] = process.argv.slice(2);
  if (!file || process.argv.length !== 3) throw new Error(`Usage: node ${fileURLToPath(import.meta.url)} /absolute/private/durable-board.sqlite`);
  const models = await ModelRuntime.create({ allowModelNetwork: false });
  const host = await startHost(file, { models });
  console.log(`Projects Durable host ready (PID ${process.pid}; no work resumed).`);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await host.close();
    await models.settleCredentialWrites();
  };
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(event, close);
}
