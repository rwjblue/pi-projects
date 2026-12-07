import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createModels, normalizeContext } from "@earendil-works/pi-ai";
import { expect, text, uuid } from "./durable-protocol.ts";
import { managedSocket, openManaged } from "./managed-authority.ts";
import { managedProvider, pinnedTransport } from "./managed-model.ts";
import { managedProtocolVersion, serveManaged, workerVersion, type ManagedRequest } from "./managed-wire.ts";
import { openWorker } from "./worker.ts";

const entry = fileURLToPath(import.meta.url);
type Worker = Awaited<ReturnType<typeof openWorker>>;

export async function startManagedHost(dir: string, key: string | undefined, { cleanup = false, now = Date.now,
  beforeStart, effectBoundary }: { cleanup?: boolean; now?: () => number;
    beforeStart?: () => void | Promise<void>; effectBoundary?: (tool: string) => void | Promise<void> } = {}) {
  const store = openManaged(dir, now);
  const target = store.launch.destination;
  const epoch = randomUUID();
  const sessions = new Map<string, Promise<Worker>>();
  const lanes = new Map<string, Promise<unknown>>();
  const models = createModels();
  let lock: DatabaseSync | undefined;
  let closeSocket: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined, closing: Promise<void> | undefined;
  const inLane = <T>(id: string, callback: () => Promise<T>) => {
    const result = (lanes.get(id) ?? Promise.resolve()).then(callback, callback);
    lanes.set(id, result);
    return result.finally(() => { if (lanes.get(id) === result) lanes.delete(id); });
  };
  function prepare(id: string) {
    const binding = store.worker(id);
    const file = join(store.dir, `${id}.sqlite`);
    // Only a newly claimed dispatch may create a conversation. Cleanup and
    // status rely on the ledger; neither opens a Durable scheduler from disk.
    closeSync(openSync(file, "wx", 0o600));
    const handle = openWorker(file, binding.scope, { models, now, effectBoundary, managed: {
      check: () => store.checkRun(id),
      begin: (task, tool, detail) => store.begin(id, task, tool, detail),
      complete: task => store.complete(id, task),
      interrupted: reason => store.cut(id, reason),
      stream(model, input, options) {
        const marker = randomUUID();
        return stream(model, normalizeContext(input), options, {
          begin: advertised => store.begin(id, marker, "model", `${target.model} at ${target.url}`, advertised),
          returned: () => store.complete(id, marker),
          interrupted: () => store.cut(id, "The model send may have reached the pinned endpoint"),
        });
      },
    } });
    sessions.set(id, handle);
    void handle.catch(() => { if (sessions.get(id) === handle) sessions.delete(id); });
    return handle;
  }
  async function settle(id: string, worker: Worker) {
    const view = await worker.inspect(), outcome = await worker.managedSettlement();
    if (outcome) store.finish(id, outcome.success, outcome.report);
    else store.projectBlocker(id, view.question?.kind === "question" && typeof view.question.args.note === "string"
      ? { question: view.question.id, note: view.question.args.note } : null);
  }
  const stream = (() => {
    try { return pinnedTransport(target, key); } catch (err) { store.close(); throw err; }
  })();
  models.setProvider(managedProvider(target, stream, () => ({
    begin: () => { throw new Error("Managed sends require the generation's exact run fence."); },
    returned: () => {}, interrupted: () => {},
  })));

  function close() {
    if (closing) return closing;
    clearInterval(timer);
    closing = (async () => {
      try {
        await closeSocket?.();
        await Promise.allSettled([...lanes.values()]);
        await Promise.allSettled([...sessions.values()].map(async h => (await h).close()));
      } finally { store.close(); lock?.close(); }
    })();
    return closing;
  }
  const status = (id: string) => store.status({ id })[0]!;
  async function handle(input: ManagedRequest) {
    if (closing) throw new Error("The managed host is closing.");
    if (input.op === "ping") return { ready: true, launch: store.launch.id, epoch, cleanup, version: managedProtocolVersion, workerVersion };
    if (input.op === "shutdown") {
      if (store.status({ active: true }).length) throw new Error("Stop and reconcile active work before shutting down the host.");
      setImmediate(() => { void close(); });
      return { stopped: true };
    }
    if (!("worker" in input) || !uuid(input.worker)) throw new Error("Invalid managed worker request.");
    const id = input.worker;
    if (input.op === "stop") {
      // The closure is durable before waiting on any runner or socket reply.
      store.cut(id, "Stopped by operator");
      return status(id);
    }
    return inLane(id, async () => {
      if (input.op === "apply") {
        if (cleanup) throw new Error("A reopened managed host can only inspect and clean up.");
        if (!store.claimPreparation(id, input.intent)) return status(id);
        try {
          const worker = await prepare(id);
          const { command } = store.worker(id);
          await worker.submit(command, () => { store.checkAttached(); }, async receipt => {
            await beforeStart?.();
            store.start(id, receipt);
          });
          return status(id);
        } catch (err) {
          store.cut(id, "Dispatch interrupted; nothing will be restarted");
          throw err;
        }
      }
      const worker = await sessions.get(id), view = await worker?.inspect();
      if (input.op === "inspect") {
        // Pending/draft tool output doesn't become a coordinator handback.
        const saved = status(id);
        return { ...saved, question: view?.question ?? null, run: view?.run ?? null, paused: view?.paused ?? false,
          failure: view?.failure ?? null, steering: view?.steering ?? [],
          uncertainOperation: saved.reason ? store.unsettled(id) ?? null : null };
      }
      if (input.op === "discard") {
        if (store.unsettled(id)?.id !== input.marker) {
          store.discard(id, input.marker); // Only succeeds as an exact duplicate.
          return status(id);
        }
        if (!status(id).reason) throw new Error("Stop this worker before acknowledging an uncertain operation.");
        await worker?.managedAbort();
        store.discard(id, input.marker);
        return status(id);
      }
      if (!worker || !view || cleanup) throw new Error("No live managed worker to continue.");
      store.checkRun(id);
      if (input.op === "answer" && view.question?.id === input.question && view.question.kind === "question") {
        return worker.submit({ id: randomUUID(), worker: id, kind: "answer", expected: expect(view),
          data: { answer: text(input.text, 2000) } }, () => store.checkRun(id));
      }
      if (input.op === "steer" && view.run && view.run === input.run) {
        return worker.submit({ id: randomUUID(), worker: id, kind: "steer", expected: expect(view),
          data: { text: text(input.text, 6000) } }, () => store.checkRun(id));
      }
      throw new Error("No matching live run or question. Nothing was sent.");
    });
  }
  try {
    const path = join(store.dir, "managed-host-lock.sqlite");
    lock = new DatabaseSync(path);
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    chmodSync(path, 0o600);
    store.bindHost(epoch, cleanup);
    closeSocket = await serveManaged(managedSocket(store.dir), handle);
    timer = setInterval(() => {
      if (closing) return;
      store.enforceDeadline();
      const active = store.status({ active: true });
      if (!cleanup && !active.length && !store.coordinatorAttached()) { void close(); return; }
      for (const r of active) {
        if (lanes.has(r.id) || (r.state === "reserved" && !r.reason)) continue;
        void inLane(r.id, async () => {
          const worker = await sessions.get(r.id);
          const latest = status(r.id);
          if (latest.reason) {
            await worker?.managedAbort();
            store.finish(r.id, false);
          } else if (worker) await settle(r.id, worker);
        }).catch(err => process.stderr.write(`Managed worker ${r.id}: ${(err as Error).message}\n`));
      }
    }, 200);
    return { close };
  } catch (err) { await close(); throw err; }
}

if (process.argv[1] === entry) {
  process.umask(0o077);
  const [dir, option] = process.argv.slice(2);
  if (!dir || (option !== undefined && option !== "--cleanup") || process.argv.length > 4) throw new Error("Invalid managed host invocation.");
  const key = process.env.PI_PROJECTS_MANAGED_KEY;
  delete process.env.PI_PROJECTS_MANAGED_KEY;
  const { close } = await startManagedHost(dir, key, { cleanup: option === "--cleanup" });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => { void close(); });
}
