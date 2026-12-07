import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, digest, text, uuid, workspace } from "./durable-protocol.ts";
import type { CommandReceipt, Handback, WorkerCommand, WorkerScope, Workspace } from "./protocol-types.ts";

export const MANAGED_POLICY = "projects-managed-v1";
export const MANAGED_PROVIDER = "projects-managed";
export const nativeTools = ["read", "edit", "write", "bash"] as const;
export type NativeTool = typeof nativeTools[number];
export type Preset = "local" | "inspect";
export type Destination = { url: string; model: string };
export type ManagedGrant = { launch: string; objective: string; expires: number; tools: NativeTool[]; protectedPaths: string[] };
type Launch = {
  id: string; coordinator: string; task: string; preset: Preset; cwd: string; workspace: Workspace; objective: string; destination: Destination;
  tools: NativeTool[]; protectedPaths: string[]; noTools: boolean; expires: number; pid: number;
};
type Reservation = { id: string; scope: WorkerScope; command: WorkerCommand<"dispatch">; title: string };
type Run = { id: string; title: string; request: string; scope: string; command: string; writer: number;
  prepared: number | null; started: number | null; closed: string | null; terminal: string | null; result: string | null; blocker: string | null };
type ManagedOperation = { id: string; kind: string; detail: string };
type Blocker = { question: string; note: string };
const DB_ID = 0x50524d31; // PRM1. Ordinary registry readers reject it, even if given its full path.
const idleLease = 25_000;
const limit = 4;
const maxRuns = 64;
const isNative = (s: unknown): s is NativeTool => nativeTools.some(tool => tool === s);
const ended = (reason: string): never => { throw new Error(reason); };

export function subset(value: unknown, ceiling: readonly NativeTool[]): NativeTool[] {
  if (!Array.isArray(value) || !value.every(name => isNative(name) && ceiling.includes(name)) || new Set(value).size !== value.length) {
    throw new Error("Requested tools exceed the verified managed ceiling.");
  }
  return nativeTools.filter(name => value.includes(name));
}
export function destination(url: string, model: string): Destination {
  const parsed = new URL(url);
  if (url.length > 512 || parsed.username || parsed.password || parsed.search || parsed.hash ||
      !parsed.pathname.endsWith("/chat/completions") || !(parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(parsed.hostname)))) {
    throw new Error("Use an exact HTTPS Chat Completions URL (HTTP is allowed only on a loopback IP). No credentials, query, or fragment.");
  }
  if (!/^[a-zA-Z0-9][\w./:\-]{0,149}$/.test(model)) throw new Error("Use a single explicit Chat Completions model ID.");
  return { url: parsed.href, model };
}
export const managedLedger = (dir: string) => join(dir, "managed.sqlite");
export const managedSocket = (dir: string) => join(dir, "managed.sock");
const under = (path: string, dir: string) => {
  const rel = relative(dir, path);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

export function createManagedLaunch({ dir, cwd, preset, objective, target, requested, noTools = false, minutes, protectedPaths = [], now = Date.now }:
  { dir: string; cwd: string; preset: Preset; objective: string; target: Destination; requested?: string[]; noTools?: boolean;
    minutes: number; protectedPaths?: string[]; now?: () => number }) {
  if (!process.getuid) throw new Error("Managed launch requires a local Unix account.");
  if (preset !== "local" && preset !== "inspect") throw new Error("Choose local or inspect.");
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 480) throw new Error("Choose a launch window of 1–480 minutes.");
  if (noTools && requested !== undefined) throw new Error("Use --tools or --no-tools, not both.");
  const root = realpathSync.native(cwd);
  const privateDir = join(realpathSync.native(dirname(resolve(dir))), basename(resolve(dir)));
  if (under(privateDir, root) || under(root, privateDir)) throw new Error("Choose a fresh private store outside the checkout.");
  if (Buffer.byteLength(managedSocket(privateDir)) >= 100) throw new Error("Choose a shorter private store path.");
  const maximum = preset === "inspect" ? ["read"] as const : nativeTools;
  const launch: Launch = { id: randomUUID(), coordinator: randomUUID(), task: randomUUID(),
    preset, cwd: root, workspace: workspace(root), objective: text(objective, 6000),
    destination: destination(target.url, target.model), tools: noTools ? [] : subset(requested ?? [...maximum], maximum), noTools,
    protectedPaths: [...new Set([privateDir, ...protectedPaths.map(path => resolve(path))])],
    expires: now() + minutes * 60_000, pid: process.pid };
  // No migration or in-place promotion. A previously used store is never an
  // input to a fresh coordinator/model destination.
  mkdirSync(privateDir, { mode: 0o700 });
  const file = managedLedger(privateDir);
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; PRAGMA application_id=${DB_ID};
      CREATE TABLE launch (id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL, tools TEXT NOT NULL,
        heartbeat INTEGER NOT NULL, attached INTEGER NOT NULL DEFAULT 1, host TEXT, hostPid INTEGER, revoked INTEGER);
      CREATE TABLE runs (id TEXT PRIMARY KEY, title TEXT NOT NULL, request TEXT UNIQUE NOT NULL,
        scope TEXT NOT NULL, command TEXT NOT NULL, writer INTEGER NOT NULL,
        prepared INTEGER, started INTEGER, closed TEXT, terminal TEXT, result TEXT, blocker TEXT);
      CREATE UNIQUE INDEX one_writer ON runs(writer) WHERE writer=1 AND started IS NOT NULL AND terminal IS NULL;
      CREATE TABLE operations (run TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, kind TEXT NOT NULL,
        detail TEXT NOT NULL, finished TEXT, PRIMARY KEY(run,id));
      CREATE UNIQUE INDEX one_operation ON operations(run) WHERE finished IS NULL;`);
    db.prepare("INSERT INTO launch(id,config,tools,heartbeat) VALUES(1,?,?,?)").run(canonical(launch), canonical(launch.tools), now());
    db.exec("COMMIT;");
  } finally { db.close(); }
  return openManaged(privateDir, now);
}

function openLedger(dir: string, readOnly: boolean) {
  const root = realpathSync(dir);
  const st = lstatSync(root), file = managedLedger(root), dbStat = lstatSync(file);
  if (!process.getuid || !st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) ||
      !dbStat.isFile() || dbStat.nlink !== 1 || dbStat.uid !== st.uid || (dbStat.mode & 0o077)) throw new Error("Managed store must be private.");
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
    if (db.prepare("PRAGMA application_id").get()?.application_id !== DB_ID) throw new Error("Not a managed assignment store.");
  } catch (err) { db.close(); throw err; }
  return { db, root };
}

function savedRun(r: Run, scope: WorkerScope, pending: ManagedOperation | undefined) {
  return { id: r.id, title: r.title, tools: scope.managed.tools,
    state: r.terminal ?? (r.closed ? pending ? "uncertain" : "stopping" : r.blocker ? "needs-you" :
      r.started !== null ? "started" : r.prepared !== null ? "prepared" : "reserved"),
    reason: r.closed, operation: pending ? { id: pending.id, kind: pending.kind } : null,
    blocker: !r.closed && r.blocker ? JSON.parse(r.blocker) as Blocker : null,
    report: r.result ? JSON.parse(r.result) as Handback : null };
}

/** Explicit, existing-only inspection. No host, credentials, run operations or
 * Durable transcript opener are reachable from this projection. */
export function readManagedAssignment(dir: string) {
  const { db, root } = openLedger(dir, true);
  try {
    db.exec("BEGIN;");
    const launch = JSON.parse(db.prepare("SELECT config FROM launch WHERE id=1").get()!.config as string) as Launch;
    const ops = db.prepare("SELECT id,kind,detail FROM operations WHERE run=? AND finished IS NULL");
    const runs = (db.prepare("SELECT * FROM runs ORDER BY rowid LIMIT ?").all(maxRuns) as Run[]).map(r => {
      const scope = JSON.parse(r.scope) as WorkerScope;
      const command = JSON.parse(r.command) as WorkerCommand<"dispatch">;
      return { ...savedRun(r, scope, ops.get(r.id) as ManagedOperation | undefined), brief: command.data.text };
    });
    return { dir: root, launch: launch.id, cwd: launch.cwd, expires: launch.expires, preset: launch.preset, runs };
  } finally { db.close(); }
}
export type ManagedAssignmentView = ReturnType<typeof readManagedAssignment>;

export function openManaged(dir: string, now = Date.now) {
  const { db, root } = openLedger(dir, false);
  const sql = (s: string) => db.prepare(s);
  function tx<T>(run: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try { const result = run(); db.exec("COMMIT;"); return result; }
    catch (err) { db.exec("ROLLBACK;"); throw err; }
  }
  const state = () => sql("SELECT * FROM launch WHERE id=1").get() as
    { config: string; tools: string; heartbeat: number; attached: number; host: string | null; hostPid: number | null; revoked: number | null };
  const config = state().config;
  const launch = JSON.parse(config) as Launch;
  const tools = (): NativeTool[] => subset(JSON.parse(state().tools), launch.tools);
  function current(s = state()) {
    if (s.config !== config) throw new Error("The pinned launch changed.");
    if (s.revoked !== null) throw new Error("The operator revoked this launch.");
    if (now() >= launch.expires) throw new Error("The managed launch expired.");
    if (canonical(workspace(launch.cwd)) !== canonical(launch.workspace)) throw new Error("The pinned checkout changed.");
  }
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const coordinatorAttached = (s = state()) => Boolean(s.attached && now() - s.heartbeat < idleLease && alive(launch.pid));
  function attached() {
    const s = state();
    current(s);
    if (!coordinatorAttached(s) || !s.host || !s.hostPid || !alive(s.hostPid)) throw new Error("There is no live managed coordinator/host for a new action.");
    return s;
  }
  const lookup = (id: string) => sql("SELECT * FROM runs WHERE id=?").get(id) as Run | undefined;
  const row = (id: string) => lookup(id) ?? ended("Unknown managed worker.");
  const worker = (id: string): Reservation => {
    const r = row(id);
    return { id, title: r.title, scope: JSON.parse(r.scope), command: JSON.parse(r.command) };
  };
  const unsettled = (id: string) => sql("SELECT id,kind,detail FROM operations WHERE run=? AND finished IS NULL").get(id) as ManagedOperation | undefined;
  function openRun(id: string) {
    current();
    const r = row(id);
    if (r.closed || r.terminal || r.started === null) throw new Error("No open admitted managed run.");
    return r;
  }
  return {
    dir: root, launch, tools, worker,
    close: () => db.close(),
    heartbeat() {
      if (process.pid !== launch.pid) throw new Error("Only the launch coordinator can maintain its attachment.");
      sql("UPDATE launch SET heartbeat=? WHERE id=1 AND attached=1").run(now());
    },
    detach() { sql("UPDATE launch SET attached=0 WHERE id=1").run(); },
    revoke() {
      tx(() => {
        sql("UPDATE launch SET revoked=coalesce(revoked,?), attached=0 WHERE id=1").run(now());
        sql("UPDATE runs SET closed=coalesce(closed,'Launch revoked by operator') WHERE terminal IS NULL").run();
      });
    },
    bindHost(epoch: string, cleanup: boolean) {
      tx(() => {
        const previous = state().host;
        if (cleanup ? !previous : previous) throw new Error("Wrong host mode for this managed store.");
        if (!cleanup) {
          current();
          if (!coordinatorAttached()) throw new Error("Only a fresh attached launch can bind a managed host.");
        } else {
          sql("UPDATE runs SET closed=coalesce(closed,'Host restarted') WHERE terminal IS NULL").run();
          sql("UPDATE launch SET attached=0 WHERE id=1").run();
        }
        sql("UPDATE launch SET host=?, hostPid=? WHERE id=1").run(epoch, process.pid);
      });
    },
    checkAttached: attached,
    coordinatorAttached,
    admitCoordinator(requested: readonly string[] = []) {
      tx(() => { attached(); subset(requested, tools()); });
    },
    checkRun: (id: string) => { openRun(id); },
    narrow(requested: string[]) {
      return tx(() => {
        attached();
        const next = subset(requested, tools());
        sql("UPDATE launch SET tools=? WHERE id=1").run(canonical(next));
        for (const { id } of sql("SELECT id FROM runs WHERE closed IS NULL AND terminal IS NULL").all() as { id: string }[]) {
          if (worker(id).scope.managed.tools.some(name => !next.includes(name)))
            sql("UPDATE runs SET closed='Launch tools narrowed' WHERE id=?").run(id);
        }
        return next;
      });
    },
    reserve(key: string, briefs: readonly { title: string; brief: string; tools?: string[] }[]) {
      if (!key || key.length > 256 || !briefs.length || briefs.length > limit) throw new Error("Invalid managed dispatch.");
      return tx(() => {
        attached();
        if (launch.noTools) throw new Error("This launch disabled all model tools.");
        const ceiling = tools();
        const specs = briefs.map(b => ({ title: text(b.title, 100), brief: text(b.brief, 6000), tools: subset(b.tools ?? ceiling, ceiling) }));
        if (new Set(specs.map(s => s.title)).size !== specs.length) throw new Error("Choose distinct worker titles.");
        const writers = specs.filter(s => s.tools.some(t => t !== "read")).length;
        const family = digest([key, specs]);
        const existing = sql("SELECT id FROM runs WHERE request LIKE ? ORDER BY rowid").all(`${digest(key)}:%`) as { id: string }[];
        if (existing.length) {
          const saved = existing.map(({ id }) => row(id).request);
          if (existing.length !== specs.length || saved.some((req, i) => req !== `${digest(key)}:${family}:${i}`)) {
            throw new Error("Dispatch key already names another assignment.");
          }
          return existing.map(({ id }) => ({ ...worker(id), created: false }));
        }
        const count = sql("SELECT count(*) AS n, coalesce(sum(writer),0) AS writers FROM runs WHERE terminal IS NULL").get()!;
        if (Number(count.n) + specs.length > limit) throw new Error("Collect or reconcile current workers first.");
        if (Number(sql("SELECT count(*) AS n FROM runs").get()!.n) + specs.length > maxRuns) throw new Error("This launch reached its worker limit.");
        if (writers + Number(count.writers) > 1) throw new Error("Only one managed writer may hold this checkout; request a narrower inspector or wait.");
        return specs.map((spec, i) => {
          const id = randomUUID(), dispatch = randomUUID();
          const writer = spec.tools.some(t => t !== "read");
          const scope: WorkerScope = { id, project: launch.id, parent: launch.coordinator, task: launch.task, cwd: launch.cwd,
            workspace: launch.workspace, policy: MANAGED_POLICY,
            managed: { launch: launch.id, objective: launch.objective, expires: launch.expires, tools: spec.tools, protectedPaths: launch.protectedPaths } };
          const command: WorkerCommand<"dispatch"> = { id: dispatch, worker: id, kind: "dispatch", expected: { rev: 0, run: null },
            data: { text: spec.brief, model: { provider: MANAGED_PROVIDER, modelId: launch.destination.model }, scopeHash: digest(scope) } };
          sql("INSERT INTO runs(id,title,request,scope,command,writer) VALUES(?,?,?,?,?,?)")
            .run(id, spec.title, `${digest(key)}:${family}:${i}`, canonical(scope), canonical(command), Number(writer));
          return { id, title: spec.title, scope, command, created: true };
        });
      });
    },
    claimPreparation(id: string, intent: string) {
      return tx(() => {
        const r = row(id);
        if (worker(id).command.id !== intent) throw new Error("Dispatch intent does not match this worker.");
        if (r.prepared !== null || r.closed || r.terminal) return false;
        attached();
        subset(worker(id).scope.managed.tools, tools());
        sql("UPDATE runs SET prepared=? WHERE id=?").run(now(), id);
        return true;
      });
    },
    start(id: string, receipt: CommandReceipt) {
      tx(() => {
        attached();
        const r = row(id), w = worker(id);
        subset(w.scope.managed.tools, tools());
        if (r.closed || r.terminal || r.prepared === null || r.started !== null || receipt.run !== w.command.id || receipt.id !== w.command.id ||
            receipt.worker !== id || receipt.kind !== "dispatch" || receipt.state !== "applied" || receipt.hash !== digest(w.command)) {
          throw new Error("No new matching preparation to start.");
        }
        sql("UPDATE runs SET started=? WHERE id=?").run(now(), id);
      });
    },
    begin(id: string, key: string, kind: NativeTool | "model", detail: string, advertised: readonly string[] = []) {
      tx(() => {
        openRun(id);
        const ceiling = subset(worker(id).scope.managed.tools, tools());
        subset(kind === "model" ? advertised.filter(name => name !== "project_report") : [kind], ceiling);
        sql("INSERT INTO operations(run,id,kind,detail) VALUES(?,?,?,?)").run(id, key, kind, detail);
      });
    },
    complete(id: string, key: string) {
      sql("UPDATE operations SET finished='returned' WHERE run=? AND id=? AND finished IS NULL").run(id, key);
    },
    cut(id: string, reason: string) {
      tx(() => {
        row(id);
        sql("UPDATE runs SET closed=coalesce(closed,?) WHERE id=? AND terminal IS NULL").run(reason, id);
      });
    },
    enforceDeadline() {
      let reason = "";
      try { current(); } catch (err) { reason = (err as Error).message; }
      if (reason) tx(() => { sql("UPDATE runs SET closed=coalesce(closed,?) WHERE terminal IS NULL").run(reason); });
      else if (!coordinatorAttached()) tx(() => {
        if (!coordinatorAttached()) sql("UPDATE runs SET closed=coalesce(closed,'Detached before start') WHERE started IS NULL AND terminal IS NULL").run();
      });
    },
    unsettled,
    projectBlocker(id: string, blocker: Blocker | null) {
      const next = blocker && canonical(blocker);
      sql("UPDATE runs SET blocker=? WHERE id=? AND started IS NOT NULL AND closed IS NULL AND terminal IS NULL AND blocker IS NOT ?")
        .run(next, id, next);
    },
    finish(id: string, successful: boolean, report?: Handback) {
      return tx(() => {
        const r = row(id);
        if (r.terminal || unsettled(id)) return false;
        let open = false;
        try { openRun(id); open = true; } catch { /* Closure or deadline wins over handback. */ }
        const success = successful && open;
        sql("UPDATE runs SET terminal=?, closed=coalesce(closed,?), result=? WHERE id=?")
          .run(success ? "completed" : "stopped", success ? "Run settled" : "Run ended", success && report ? canonical(report) : null, id);
        return true;
      });
    },
    discard(id: string, marker: string) {
      if (!uuid(id)) throw new Error("Use the full worker ID.");
      tx(() => {
        const r = row(id);
        if (!r.closed) throw new Error("Stop the run before discarding it.");
        const pending = unsettled(id);
        // Idempotent after a successful discard; a changed marker is not accepted.
        if (r.terminal === "discarded" && sql("SELECT 1 FROM operations WHERE run=? AND id=? AND finished='uncertain' ").get(id, marker)) return;
        if (r.terminal || !pending || pending.id !== marker) throw new Error("Inspect and acknowledge the current exact uncertain operation.");
        sql("UPDATE operations SET finished='uncertain' WHERE run=? AND id=? AND finished IS NULL").run(id, marker);
        sql("UPDATE runs SET terminal='discarded', result=NULL WHERE id=?").run(id);
      });
    },
    status({ active = false, id }: { active?: boolean; id?: string } = {}) {
      const rows = id ? [row(id)] : sql(active ? "SELECT * FROM runs WHERE terminal IS NULL ORDER BY rowid" : "SELECT * FROM runs ORDER BY rowid").all() as Run[];
      return rows.map(r => savedRun(r, worker(r.id).scope, unsettled(r.id)));
    },
  };
}
export type ManagedStore = ReturnType<typeof openManaged>;
