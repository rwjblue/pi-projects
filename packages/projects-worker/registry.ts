import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { Project, Statement, Transaction } from "./storage.ts";
import type { Authorization, ResearchGrant, ResearchTarget, WorkerMode, Workspace } from "./protocol-types.ts";
import { createHandoffs, handoffSchema } from "./handoffs.ts";
import { createWork, workSchema } from "./work.ts";
import { durableRegistry, durableSchema } from "./durable-registry.ts";
import { createCompletions, completionSchema, type CompletionCandidate } from "./completions.ts";
import { canonical, validateAuthorization, validateResearch, researchTarget } from "./durable-protocol.ts";

const LEASE_MS = 30_000;
const LAUNCH_MS = 60_000;
const workerLimit = 4;
const APPLICATION_ID = 0x50524431; // PRD1, not the legacy registry.
export type WorkerBrief = { title: string; brief?: string | null | undefined };
export type Reservation = {
  parent: string; key: string; mode: WorkerMode; task?: string | null | undefined; cwd?: string;
  model?: ModelRef; thinkingLevel?: ModelThinkingLevel | undefined; workspace?: Workspace;
  authorization?: Authorization | undefined; research?: ResearchGrant | undefined; target?: ResearchTarget | undefined;
  taskRevision?: number;
};
export type State = "needs-you" | "interrupted" | "ready" | "working" | "queued" | "idle" | "done";
export type ReportState = "needs-you" | "ready" | "done";
export type DecisionSummary = { state: string; reason: string; id: string };
export type Chat = {
  id: string; title: string; cwd: string; path: string | null; project: string | null;
  parent: string | null; task: string | null; mode: WorkerMode | null; state: State; live: boolean; attached: boolean;
  block: string | null; note: string | null; updated: number; reportId: string | null;
  reportState: ReportState | null; reportNote: string | null; unreadHandoffs: number;
  durable?: boolean; decision?: DecisionSummary;
};
export type ChatRow = Pick<Chat, "id" | "title" | "cwd" | "path" | "project" | "parent" | "task" | "mode" | "block" | "note" | "updated"> & {
  activity: State; report: ReportState | null; report_id: string | null; prompt: string | null;
  request: string | null; digest: string | null; owner: string | null; pid: number | null; heartbeat: number | null;
  launch: string | null; launch_at: number | null; unread_handoffs: number;
  durable_status: State | null; durable_pid: number | null; durable_question: string | null;
  durable_detail: string | null; durable_review: string | null; durable_reviewing: number;
};

export type Registry = ReturnType<typeof openRegistry>;
export type RegistryServices = {
  statement: Statement; tx: Transaction; row: (id: string) => ChatRow | undefined;
  project: (name: string) => Project | undefined; now: () => number; alive: (pid: number) => boolean;
  isLive: (row: ChatRow) => boolean;
};
const states: State[] = ["needs-you", "interrupted", "ready", "working", "queued", "idle", "done"];

export function projectSlug(name: unknown) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Use a project slug like my-project.");
  return name;
}

export function defaultFile(env = process.env, platform = process.platform, home = homedir()) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const override = env.PI_PROJECTS_DIR;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error("PI_PROJECTS_DIR must be an absolute path.");
    return path.join(override, "durable-board.sqlite");
  }
  const base = windows ? env.LOCALAPPDATA : env.XDG_STATE_HOME;
  const fallback = windows ? path.join(home, "AppData", "Local") : path.join(home, ".local", "state");
  return path.join(base && path.isAbsolute(base) ? base : fallback, "pi-projects-durable", "durable-board.sqlite");
}

export function livePid(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function line(text: string | null | undefined, max = 180) {
  return [...(text ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, max).join("");
}

export function openRegistry({ file = defaultFile(), now = Date.now, alive = livePid } = {}) {
  file = resolve(file);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    const format = db.prepare("PRAGMA application_id").get()!.application_id;
    if (format !== APPLICATION_ID) {
      if (format || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
        throw new Error("Use a fresh Pi Projects Durable registry; leave the old database intact.");
      }
      db.exec(`PRAGMA application_id=${APPLICATION_ID};`);
    }
    db.exec("COMMIT;");
    chmodSync(file, 0o600);
    // On first open, upgrading to WAL can lose a race before busy_timeout
    // applies. Retry the upgrade briefly when Pi and the board start together.
    const deadline = Date.now() + 1500;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try { db.exec("PRAGMA journal_mode=WAL;"); break; }
      catch (err) {
        if (((err as { errcode: number }).errcode & 255) !== 5 || Date.now() >= deadline) throw err;
        Atomics.wait(pause, 0, 0, 25);
      }
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, coordinator TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS archived_projects (
      project TEXT PRIMARY KEY REFERENCES projects(name), archived_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, path TEXT,
      project TEXT REFERENCES projects(name), parent TEXT, mode TEXT, request TEXT, digest TEXT,
      report TEXT, report_id TEXT, note TEXT, prompt TEXT, activity TEXT NOT NULL DEFAULT 'idle',
      owner TEXT, pid INTEGER, block TEXT, heartbeat INTEGER,
      launch TEXT, launch_at INTEGER, updated INTEGER NOT NULL, UNIQUE(request)
    );
    ${handoffSchema}
    ${workSchema}
    ${completionSchema}
    ${durableSchema}
    `);
  } catch (err) { db.close(); throw err; }
  const statement = ((sql: string) => db.prepare(sql)) as Statement;
  const selectChats = `SELECT chats.*, (SELECT count(*) FROM handoffs
    WHERE recipient=chats.id AND read_at IS NULL) AS unread_handoffs,
    (SELECT tc.task FROM task_chats tc JOIN project_tasks t ON tc.task=t.id
      WHERE tc.chat=chats.id AND t.project=chats.project) AS task,
    d.status AS durable_status, d.question AS durable_question, d.detail AS durable_detail, d.host_pid AS durable_pid,
    (SELECT json_object('state', a.state, 'reason', a.reason, 'id', a.question) FROM durable_reviews a
      WHERE a.worker=chats.id ORDER BY a.rowid DESC LIMIT 1) AS durable_review,
    EXISTS(SELECT 1 FROM durable_reviews a WHERE a.question=d.question AND a.state IN ('reviewing', 'delivering')) AS durable_reviewing
    FROM chats LEFT JOIN durable_workers d ON d.worker=chats.id`;
  const row = (id: string) => statement<ChatRow>(`${selectChats} WHERE chats.id = ?`).get(id);
  const project = (name: string) => statement<Project>(`SELECT p.name, p.coordinator, a.archived_at AS archivedAt
    FROM projects p LEFT JOIN archived_projects a ON a.project=p.name WHERE p.name=?`).get(name);
  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); db.exec("COMMIT"); return value; }
    catch (err) { db.exec("ROLLBACK"); throw err; }
  }

  const isLive = (r: ChatRow) => Boolean(r.owner && now() - r.heartbeat! < LEASE_MS && alive(r.pid!));
  function view(r: ChatRow): Chat {
    const attached = Boolean(r.owner && alive(r.pid!));
    const live = attached && now() - r.heartbeat! < LEASE_MS;
    const unconfirmed = r.activity === "queued" && r.launch_at !== null && now() - r.launch_at >= LAUNCH_MS;
    const offline = r.durable_status === "working" && (!r.durable_pid || !alive(r.durable_pid));
    const state = r.durable_status ? offline ? "interrupted" : r.durable_status === "idle" ? r.report ?? "idle" : r.durable_status
      : r.report === "needs-you" || (live && r.prompt) ? "needs-you"
      : r.activity === "working" ? live ? "working" : "interrupted"
      : unconfirmed || r.activity === "interrupted" ? "interrupted" : r.report ?? r.activity;
    const note = r.durable_status ? offline ? "Worker host is offline. Restart it and recover explicitly." : r.durable_detail ?? r.note
      : r.report === "needs-you" ? r.note : live && r.prompt ? r.prompt
      : unconfirmed ? "Launch not confirmed. Check Rex before reopening."
      : state === "ready" && !r.report ? null : r.note;
    return {
      id: r.id, title: r.title, cwd: r.cwd, path: r.path, project: r.project, parent: r.parent, task: r.task ?? null,
      mode: r.mode, state, live, attached, block: attached ? r.block : null,
      note, unreadHandoffs: r.unread_handoffs,
      ...(r.durable_status ? { durable: true } : {}),
      ...(r.durable_review ? { decision: JSON.parse(r.durable_review) as DecisionSummary } : {}),
      reportId: (r.durable_reviewing ? null : r.durable_question) ?? r.report_id,
      reportState: r.durable_question && !r.durable_reviewing ? "needs-you" : r.report ?? (r.report_id ? "ready" : null),
      reportNote: r.durable_question && !r.durable_reviewing ? note : r.note, updated: r.updated,
    };
  }

  const work = createWork({ statement, tx, row, project, now, alive, chatState: (r) => view(r).state });
  const completions = createCompletions({ statement, tx, row, project, now, isLive });
  const intentStillOpen = (r: ChatRow | undefined) => project(r?.project ?? "")?.archivedAt == null;
  const fresh = (r: ChatRow | undefined) => r?.parent && r.request && !r.path && !r.owner && !r.report_id && r.activity === "queued";
  const launchPending = (r: ChatRow | undefined) => r?.launch_at != null && now() - r.launch_at < LAUNCH_MS;
  const reserveLaunch = (id: string, ticket: string) => statement("UPDATE chats SET launch=?, launch_at=?, updated=MAX(updated+1, ?) WHERE id=?")
    .run(ticket, now(), now(), id);
  function activeCoordinator(id: string, owner: string | undefined) {
    const r = row(id);
    if (!owner || r?.owner !== owner || !isLive(r) || project(r.project ?? "")?.coordinator !== id) {
      throw new Error("Continue from the attached project coordinator.");
    }
    return r;
  }
  const durable = durableRegistry({ statement, tx, row, project, work, activeCoordinator, now, line });
  function reserveWorkers(
    { parent, key, mode, task = null, cwd, model, thinkingLevel, workspace, authorization, research, target, taskRevision }: Reservation,
    workers: readonly WorkerBrief[], owner?: string, preview = false,
  ): Array<Chat & { created: boolean }> {
    if (research !== undefined) {
      research = validateResearch(research);
      if (authorization || mode !== "read-only" || workers.length !== 1 || !workers[0]?.brief || !owner || !task ||
          !target || canonical(target) !== canonical(researchTarget(target)) || target.provider !== model?.provider || target.id !== model?.modelId) {
        throw new Error("Research requires an exact single read-only assignment.");
      }
    }
    if (authorization !== undefined) {
      validateAuthorization(authorization);
      if (mode !== "normal" || workers.some(({ brief }) => !brief)) throw new Error("Only a writable assignment can carry a review grant.");
    }
    if (!workers.length || workers.length > workerLimit) throw new Error(`Choose 1–${workerLimit} workers.`);
    return tx(() => {
      const root = row(parent);
      const record = root?.project && project(root.project);
      if (!root || !record || record.coordinator !== parent || (owner && (root.owner !== owner || !isLive(root)))) {
        throw new Error("Only an attached project coordinator can start a linked chat.");
      }
      if (record.archivedAt !== null) throw new Error("Reopen the archived project before creating a worker.");
      if (!workers.length || workers.length > workerLimit) throw new Error(`Choose 1–${workerLimit} workers.`);
      const assignment = task ? work.task(task, root.project) : null;
      const dir = cwd ?? root.cwd;
      const briefs = workers.map(({ title, brief = null }) => {
        const name = line(title);
        if (!name) throw new Error("Name the focused chat.");
        return { title: name, brief };
      });
      const plans = briefs.map(({ title, brief }, index) => {
        const intent: unknown[] = [title, brief, mode, ...(assignment || cwd ? [assignment?.id ?? null, dir] : []), model ?? null, thinkingLevel ?? null, workspace ?? null];
        if (authorization) intent.push(authorization);
        if (research) intent.push(research, target);
        if (briefs.length > 1) intent.push(briefs); // Bind every slot to the exact whole batch.
        const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
        const request = JSON.stringify(index === 0 ? [parent, key] : [parent, key, index]);
        const existing = statement<ChatRow>(`${selectChats} WHERE request=?`).get(request);
        if (existing && existing.digest !== digest) throw new Error("This worker request already has a different brief, title, or scope.");
        return { title, brief, digest, request, existing };
      });
      if (plans.some(({ existing }) => existing)) {
        if (!plans.every(({ existing }) => existing)) throw new Error("This worker batch is already reserved in part. Check /projects; no launch repeated.");
        return plans.map(({ existing }) => ({ ...view(existing!), created: false }));
      }
      if (research && (!Number.isSafeInteger(taskRevision) || assignment?.updated !== taskRevision)) {
        throw new Error("Task revision changed before research reservation. Nothing was launched.");
      }
      if (assignment?.status === "done") throw new Error("Delegate against an open task.");
      const slots = assignment ? briefs.filter(({ brief }) => brief).length : 0;
      if (briefs.some(({ brief }) => brief !== null) && (!owner || !assignment || !model || !workspace)) {
        throw new Error("Delegation requires an attached coordinator, open task, fixed model and checkout.");
      }
      if (slots) {
        const active = statement<ChatRow>(`${selectChats} WHERE parent=? AND d.worker IS NOT NULL`)
          .all(parent).map(view).filter(r => ["queued", "working", "needs-you"].includes(r.state)).length;
        if (active + slots > workerLimit) throw new Error(`This dispatch would exceed ${workerLimit} workers in flight. Collect their reports first.`);
      }
      if (preview) return [];
      return plans.map(({ title, brief, digest, request }) => {
        const id = randomUUID();
        statement(`INSERT INTO chats(id, title, cwd, project, parent, request, digest, mode, activity, updated)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`)
          .run(id, title, dir, root.project, parent, request, digest, mode, now());
        if (assignment) statement("INSERT INTO task_chats VALUES(?,?)").run(id, assignment.id);
        if (brief !== null) durable.reserve(row(id)!, assignment!, brief, model!, thinkingLevel, workspace!, owner!, authorization, research, target);
        return { ...view(row(id)!), created: true };
      });
    });
  }
  return {
    close: () => db.close(),
    file,
    work,
    durable,
    completions,
    project,
    handoffs: createHandoffs({ statement, tx, row, project, now }),
    get(id: string) { const r = row(id); return r ? view(r) : undefined; },
    list: (name?: string | null) => (name
      ? statement<ChatRow>(`${selectChats} WHERE project = ?`).all(name)
      : statement<ChatRow>(selectChats).all()
    ).map(view).sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.updated - a.updated),
    claim({ id, owner, pid, cwd, path, title, block, launch = null }: {
      id: string; owner: string; pid: number; cwd: string; path: string; title: string;
      block?: string | undefined; launch?: string | null | undefined;
    }) {
      return tx(() => {
        const existing = row(id);
        if (existing?.durable_status) return false;
        if (launch && (!existing || existing.launch !== launch || !launchPending(existing) || !intentStillOpen(existing) ||
            (existing.path != null && existing.path !== path))) return false;
        if (!launch && launchPending(existing)) return false;
        if (existing?.owner && existing.owner !== owner) {
          if (alive(existing.pid!)) return false;
          completions.discard(id, existing.owner);
        }
        statement(`INSERT INTO chats(id, title, cwd, path, owner, pid, block, heartbeat, updated, launch)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
            owner=excluded.owner, pid=excluded.pid, block=excluded.block, path=excluded.path,
            title=excluded.title, heartbeat=excluded.heartbeat, prompt=NULL,
            launch=excluded.launch, launch_at=NULL, updated=MAX(chats.updated+1, excluded.updated),
            activity=CASE chats.activity WHEN 'working' THEN 'interrupted' WHEN 'queued' THEN 'idle' ELSE chats.activity END
        `).run(id, line(title), cwd, path, owner, pid, block ?? null, now(), now(), launch);
        return true;
      });
    },
    attachWorker(id: string, owner: string, pid: number, block: string | undefined, launch: string) {
      return tx(() => {
        const r = row(id);
        if (!r?.durable_status || !launch || !launchPending(r) || r.launch !== launch || !intentStillOpen(r) ||
            (r.owner && alive(r.pid!))) return false;
        return statement(`UPDATE chats SET owner=?,pid=?,block=?,heartbeat=?,launch=NULL,launch_at=NULL WHERE id=?`)
          .run(owner, pid, block ?? null, now(), id).changes === 1;
      });
    },
    heartbeat(id: string, owner: string) {
      statement("UPDATE chats SET heartbeat=? WHERE id=? AND owner=?").run(now(), id, owner);
    },
    rename(id: string, owner: string, title: string) {
      statement("UPDATE chats SET title=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?").run(line(title), now(), id, owner);
    },
    activity(id: string, owner: string, state: State) {
      statement("UPDATE chats SET activity=?, prompt=NULL, heartbeat=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?")
        .run(state, now(), now(), id, owner);
    },
    prompt(id: string, owner: string, title: string | null) {
      const prompt = title === null ? null : line(title);
      statement("UPDATE chats SET prompt=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=? AND prompt IS NOT ?")
        .run(prompt, now(), id, owner, prompt);
    },
    release(id: string, owner: string, { keepCompletions = false } = {}) {
      tx(() => {
        const result = statement(`UPDATE chats SET owner=NULL, pid=NULL, block=NULL, prompt=NULL,
          activity=CASE activity WHEN 'working' THEN 'interrupted' ELSE activity END, launch=NULL, updated=MAX(updated+1, ?)
          WHERE id=? AND owner=?`).run(now(), id, owner);
        if (result.changes && !keepCompletions) completions.discard(id, owner);
      });
    },
    report(id: string, owner: string, state: ReportState | null, note?: string, { handback = false, priorHandback, savedReport }: {
      handback?: boolean; priorHandback?: CompletionCandidate | undefined; savedReport?: (receipt: string | null) => void;
    } = {}) {
      if (![null, "needs-you", "ready", "done"].includes(state)) throw new Error("Invalid report state.");
      const text = state ? line(note, 1500) : null;
      if (state && !text) throw new Error("Give the coordinator a question or result to return to.");
      return tx(() => {
        const chat = row(id);
        if (chat?.project && project(chat.project)?.archivedAt != null) throw new Error("Reopen the archived project before reporting.");
        const receipt = state ? randomUUID() : null;
        const saved = statement(`UPDATE chats SET report=?, report_id=?, note=?, updated=MAX(updated+1, ?),
          activity=CASE WHEN ? IS NOT NULL AND activity='interrupted' THEN 'idle' ELSE activity END
          WHERE id=? AND owner=?`).run(state, receipt, text, now(), state, id, owner);
        if (saved.changes) savedReport?.(receipt);
        if (!saved.changes || !receipt || !handback || (state !== "ready" && state !== "done")) return;
        // Keep issuing normal report receipts. An identical repeat in the
        // same run carries the pending handback forward, never a second one.
        if (chat!.note === text && (chat!.report ?? "ready") === state) {
          if (priorHandback && priorHandback.receipt === chat!.report_id) return { ...priorHandback, receipt };
          return;
        }
        return completions.candidate(chat, receipt, state);
      });
    },
    seen(id: string, updated: number, reportId: string | null) {
      // Check the effective state (including native prompts) under the same
      // write lock. `updated` is a logical timestamp, not just wall time:
      // distinct turns and prompts can change a chat in the same clock tick.
      return tx(() => {
        const current = row(id);
        if (!current || current.updated !== updated || current.report_id !== reportId ||
          view(current).state !== "ready" || !["idle", "ready"].includes(current.activity)) return false;
        return statement("UPDATE chats SET report=NULL, activity='idle', updated=MAX(updated+1, ?) WHERE id=?")
          .run(now(), id).changes === 1;
      });
    },
    createProject(name: string, chat: { id: string; cwd: string; path: string; title: string }) {
      projectSlug(name);
      return tx(() => {
        if (project(name)) throw new Error("That project already exists. Open or reopen it instead.");
        statement("INSERT INTO projects VALUES (?, ?)").run(name, chat.id);
        statement("INSERT INTO chats (id, title, cwd, path, project, updated) VALUES (?, ?, ?, ?, ?, ?)")
          .run(chat.id, line(chat.title), chat.cwd, chat.path, name, now());
      });
    },
    closeProject(id: string, owner: string) {
      return tx(() => {
        const chat = row(id);
        const record = chat?.project && project(chat.project);
        if (!record || record.coordinator !== id || chat?.owner !== owner) {
          throw new Error("Close a project from its coordinator.");
        }
        if (record.archivedAt !== null) return record.name;
        const others = statement<ChatRow>(`${selectChats} WHERE project=? AND id<>?`).all(record.name, id);
        if (others.some((other) => view(other).attached ||
            (other.durable_status && ["working", "needs-you", "queued"].includes(view(other).state)) ||
            (other.launch_at !== null && now() - other.launch_at < LAUNCH_MS))) {
          throw new Error("Quit the project's other chats first, including parked workers. /projects shows them.");
        }
        // The remaining launch tickets are expired. Invalidate them so a
        // delayed Rex launch cannot attach and send a brief after reopening.
        statement(`UPDATE chats SET launch=NULL, launch_at=NULL,
          activity=CASE activity WHEN 'queued' THEN 'interrupted' ELSE activity END,
          updated=MAX(updated+1, ?) WHERE project=? AND launch_at IS NOT NULL`).run(now(), record.name);
        statement("INSERT INTO archived_projects VALUES (?, ?)").run(record.name, now());
        completions.archive(record.name);
        return record.name;
      });
    },
    reopenProject(name: string) {
      return tx(() => {
        if (!project(name)) throw new Error(`No project named ${name}.`);
        return statement("DELETE FROM archived_projects WHERE project=?").run(name).changes === 1;
      });
    },
    attach(name: string, id: string, coordinator = false) {
      projectSlug(name);
      return tx(() => {
        const chat = row(id);
        if (!chat) throw new Error("This Pi session is not registered.");
        if (chat.project && chat.project !== name) throw new Error("Detach from the current project first.");
        const existing = project(name);
        if (existing?.archivedAt != null) throw new Error("Reopen the archived project before attaching chats.");
        if (coordinator && existing && existing.coordinator !== id) throw new Error("This project already has a coordinator.");
        if (coordinator && !existing) statement("INSERT INTO projects VALUES (?, ?)").run(name, id);
        if (!coordinator && !existing) throw new Error("Create the project in its coordinator chat first.");
        statement("UPDATE chats SET project=?, parent=?, updated=MAX(updated+1, ?) WHERE id=?")
          .run(name, coordinator || existing?.coordinator === id ? null : existing!.coordinator, now(), id);
      });
    },
    detach(id: string) {
      return tx(() => {
        if (statement("SELECT 1 FROM projects WHERE coordinator=?").get(id)) {
          throw new Error("Cannot detach a project coordinator.");
        }
        if (row(id)?.durable_status) throw new Error("Durable worker scope is fixed.");
        statement("UPDATE chats SET project=NULL, parent=NULL, report=NULL, report_id=NULL, note=NULL, updated=MAX(updated+1, ?) WHERE id=?")
          .run(now(), id);
      });
    },
    reserve({ title, brief, ...spec }: Reservation & WorkerBrief) { return reserveWorkers(spec, [{ title, brief }])[0]!; },
    reserveWorkers,
    failReservation(id: string) {
      return statement("UPDATE chats SET activity='interrupted', updated=MAX(updated+1, ?) WHERE id=? AND activity='queued' AND launch_at IS NULL AND owner IS NULL")
        .run(now(), id).changes === 1;
    },
    beginOpen(id: string, launch: string) {
      return tx(() => {
        const r = row(id);
        if (!r || !intentStillOpen(r) || (r.owner && alive(r.pid!)) || launchPending(r) ||
            (!r.durable_status && launch?.startsWith("manual-new.") && !fresh(r))) return false;
        reserveLaunch(id, launch);
        return true;
      });
    },
    cancelOpen(id: string, launch: string) {
      statement("UPDATE chats SET launch=NULL, launch_at=NULL WHERE id=? AND launch=? AND launch_at IS NOT NULL").run(id, launch);
    },
  };
}
