import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, resolve, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Project, Statement, Transaction } from "./storage.ts";
import { createHandoffs, handoffSchema } from "./handoffs.ts";
import { createWork, workSchema } from "./work.ts";
import { importWork, recordsSchema } from "./work-records.ts";
import { managedLedger } from "./managed-authority.ts";

const LEASE_MS = 30_000;
const LAUNCH_MS = 60_000;
const PRD1 = 0x50524431;
const APPLICATION_ID = 0x50524432; // PRD2. Old writers reject this, not just a user_version bump.
const FORMAT = 1;
const needsUpgrade = "This Projects registry needs an offline upgrade. See pi-projects upgrade --help.";
export type State = "needs-you" | "interrupted" | "ready" | "working" | "queued" | "idle" | "done";
export type ReportState = "needs-you" | "ready" | "done";
export type Chat = {
  id: string; title: string; cwd: string; path: string | null; project: string | null;
  parent: string | null; task: string | null; mode: string | null; state: State; live: boolean; attached: boolean;
  block: string | null; note: string | null; updated: number; reportId: string | null;
  reportState: ReportState | null; reportNote: string | null; unreadHandoffs: number;
};
export type ChatRow = Pick<Chat, "id" | "title" | "cwd" | "path" | "project" | "parent" | "task" | "mode" | "block" | "note" | "updated"> & {
  activity: State; report: ReportState | null; report_id: string | null; prompt: string | null;
  request: string | null; digest: string | null; owner: string | null; pid: number | null; heartbeat: number | null;
  launch: string | null; launch_at: number | null; unread_handoffs: number;
};

export type Registry = ReturnType<typeof openRegistry>;
export type RegistryServices = {
  statement: Statement; tx: Transaction; row: (id: string) => ChatRow | undefined;
  project: (name: string) => Project | undefined; now: () => number; alive: (pid: number) => boolean;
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

function configure(db: DatabaseSync) {
  db.exec("PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
}
const appId = (db: DatabaseSync) => db.prepare("PRAGMA application_id").get()!.application_id;
function verifyFormat(db: DatabaseSync) {
  const format = appId(db);
  if (format === PRD1) throw new Error(needsUpgrade);
  if (format !== APPLICATION_ID || db.prepare("PRAGMA user_version").get()!.user_version !== FORMAT) {
    throw new Error("This is not a supported ordinary Projects registry. Leave unrelated databases intact.");
  }
}
const newSchema = `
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
    ${recordsSchema}
    PRAGMA user_version=${FORMAT};
    PRAGMA application_id=${APPLICATION_ID};
`;

/** The operator must stop all old sessions before invoking this. A SQLite
 * writer lock cannot evict an old writer that already has the DB open. */
export function upgradeRegistry(backup: string, { file = defaultFile(), alive = livePid } = {}) {
  file = resolve(file);
  if (!existsSync(file) || existsSync(managedLedger(dirname(file)))) throw new Error("Select an existing ordinary PRD1 registry to upgrade.");
  const db = new DatabaseSync(file);
  function offline() {
    if (appId(db) !== PRD1) throw new Error("Only a recognized PRD1 Projects registry can be upgraded.");
    if (db.prepare("SELECT pid FROM chats WHERE owner IS NOT NULL AND pid IS NOT NULL").all()
      .some(({ pid }) => typeof pid === "number" && pid > 0 && alive(pid))) {
      throw new Error("Close attached Pi sessions and old sidecars before upgrading.");
    }
  }
  try {
    configure(db);
    offline();
    // VACUUM INTO backs up committed data, including data still in the WAL.
    // Reserve a new owner-only file; never replace an earlier backup.
    const fd = openSync(backup, "wx", 0o600);
    try {
      db.prepare("VACUUM INTO ?").run(backup);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    db.exec("BEGIN IMMEDIATE;");
    try {
      offline();
      db.exec(`${handoffSchema}\n${workSchema}\n${recordsSchema}`);
      importWork(((sql: string) => db.prepare(sql)) as Statement);
      db.exec(`PRAGMA user_version=${FORMAT}; PRAGMA application_id=${APPLICATION_ID}; COMMIT;`);
    } catch (err) { db.exec("ROLLBACK;"); throw err; }
  } finally { db.close(); }
}

type OpenOptions = { file?: string; now?: () => number; alive?: (pid: number) => boolean };
export function readRegistry({ file = defaultFile(), ...options }: OpenOptions = {}): Registry | undefined {
  return existsSync(file) ? openRegistry({ ...options, file, readOnly: true }) : undefined;
}

export function openRegistry({ file = defaultFile(), now = Date.now, alive = livePid, readOnly = false, existing = false }:
  OpenOptions & { readOnly?: boolean; existing?: boolean } = {}) {
  file = resolve(file);
  if (existsSync(managedLedger(dirname(file)))) throw new Error("Use pi-projects status --store for managed assignments. Ordinary Projects cannot attach to this store.");
  if (existing && !existsSync(file)) throw new Error("No Projects registry exists.");
  if (!readOnly && !existing) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { readOnly });
  try {
    configure(db);
    if (readOnly || existing) verifyFormat(db);
    else {
      db.exec("BEGIN IMMEDIATE;");
      if (appId(db) === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
        chmodSync(file, 0o600);
        db.exec(newSchema);
      }
      verifyFormat(db);
      db.exec("COMMIT;");
      // First-open races can report SQLITE_BUSY before busy_timeout applies.
      const deadline = Date.now() + 1500;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (;;) {
        try { db.exec("PRAGMA journal_mode=WAL;"); break; }
        catch (err) {
          if (((err as { errcode: number }).errcode & 255) !== 5 || Date.now() >= deadline) throw err;
          Atomics.wait(pause, 0, 0, 25);
        }
      }
    }
  } catch (err) { db.close(); throw err; }
  const statement = ((sql: string) => db.prepare(sql)) as Statement;
  // The previous worker registry may still be on disk. Old worker rows
  // are never converted into plain chats or eligible for new launches.
  const selectChats = `SELECT chats.*, (SELECT count(*) FROM handoffs
    WHERE recipient=chats.id AND read_at IS NULL) AS unread_handoffs,
    (SELECT tc.task FROM task_chats tc JOIN project_tasks t ON tc.task=t.id
      WHERE tc.chat=chats.id AND t.project=chats.project) AS task
    FROM (SELECT * FROM chats WHERE mode IS NULL AND request IS NULL) AS chats`;
  const isRetiredChat = (id: string) => Boolean(statement("SELECT 1 FROM chats WHERE id=? AND (mode IS NOT NULL OR request IS NOT NULL)").get(id));
  const row = (id: string) => statement<ChatRow>(`${selectChats} WHERE chats.id = ?`).get(id);
  const project = (name: string) => statement<Project>(`SELECT p.name, p.coordinator, a.archived_at AS archivedAt
    FROM projects p LEFT JOIN archived_projects a ON a.project=p.name WHERE p.name=?`).get(name);
  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); db.exec("COMMIT"); return value; }
    catch (err) { db.exec("ROLLBACK"); throw err; }
  }

  function view(r: ChatRow): Chat {
    const attached = Boolean(r.owner && alive(r.pid!));
    const live = attached && now() - r.heartbeat! < LEASE_MS;
    const unconfirmed = r.activity === "queued" && r.launch_at !== null && now() - r.launch_at >= LAUNCH_MS;
    const state = r.report === "needs-you" || (live && r.prompt) ? "needs-you"
      : r.activity === "working" ? live ? "working" : "interrupted"
      : unconfirmed || r.activity === "interrupted" ? "interrupted" : r.report ?? r.activity;
    const note = r.report === "needs-you" ? r.note : live && r.prompt ? r.prompt
      : unconfirmed ? "Launch not confirmed. Check Rex before reopening."
      : state === "ready" && !r.report ? null : r.note;
    return {
      id: r.id, title: r.title, cwd: r.cwd, path: r.path, project: r.project, parent: r.parent, task: r.task ?? null,
      mode: r.mode, state, live, attached, block: attached ? r.block : null,
      note, unreadHandoffs: r.unread_handoffs,
      reportId: r.report_id, reportState: r.report ?? (r.report_id ? "ready" : null),
      reportNote: r.note, updated: r.updated,
    };
  }

  const work = createWork({ statement, tx, row, project, now, alive, chatState: (r) => view(r).state });
  const intentStillOpen = (r: ChatRow | undefined) => project(r?.project ?? "")?.archivedAt == null;
  const launchPending = (r: ChatRow | undefined) => r?.launch_at != null && now() - r.launch_at < LAUNCH_MS;
  const reserveLaunch = (id: string, ticket: string) => statement("UPDATE chats SET launch=?, launch_at=?, updated=MAX(updated+1, ?) WHERE id=?")
    .run(ticket, now(), now(), id);
  const setActivity = (id: string, owner: string, state: State) =>
    statement("UPDATE chats SET activity=?, prompt=NULL, heartbeat=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?")
      .run(state, now(), now(), id, owner);
  return {
    close: () => db.close(),
    file,
    work,
    isRetiredChat,
    project,
    handoffs: createHandoffs({ statement, tx, row, project, now }),
    get(id: string) { const r = row(id); return r ? view(r) : undefined; },
    owns(id: string, owner: string) { const r = row(id); return Boolean(r?.owner === owner && r.pid && alive(r.pid)); },
    list: (name?: string | null) => (name
      ? statement<ChatRow>(`${selectChats} WHERE project = ?`).all(name)
      : statement<ChatRow>(selectChats).all()
    ).map(view).sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.updated - a.updated),
    claim({ id, owner, pid, cwd, path, title, block, launch = null }: {
      id: string; owner: string; pid: number; cwd: string; path: string; title: string;
      block?: string | undefined; launch?: string | null | undefined;
    }) {
      return tx(() => {
        if (isRetiredChat(id)) return false;
        const existing = row(id);
        if (launch && (!existing || existing.launch !== launch || !launchPending(existing) || !intentStillOpen(existing) ||
            (existing.path != null && existing.path !== path))) return false;
        if (!launch && launchPending(existing)) return false;
        if (existing?.owner && existing.owner !== owner && alive(existing.pid!)) return false;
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
    heartbeat(id: string, owner: string) {
      statement("UPDATE chats SET heartbeat=? WHERE id=? AND owner=?").run(now(), id, owner);
    },
    rename(id: string, owner: string, title: string) {
      statement("UPDATE chats SET title=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=?").run(line(title), now(), id, owner);
    },
    activity(id: string, owner: string, state: State) {
      setActivity(id, owner, state);
    },
    prompt(id: string, owner: string, title: string | null) {
      const prompt = title === null ? null : line(title);
      statement("UPDATE chats SET prompt=?, updated=MAX(updated+1, ?) WHERE id=? AND owner=? AND prompt IS NOT ?")
        .run(prompt, now(), id, owner, prompt);
    },
    release(id: string, owner: string) {
      statement(`UPDATE chats SET owner=NULL, pid=NULL, block=NULL, prompt=NULL,
        activity=CASE activity WHEN 'working' THEN 'interrupted' ELSE activity END, launch=NULL, updated=MAX(updated+1, ?)
        WHERE id=? AND owner=?`).run(now(), id, owner);
    },
    report(id: string, owner: string, state: ReportState | null, note?: string) {
      if (![null, "needs-you", "ready", "done"].includes(state)) throw new Error("Invalid report state.");
      const text = state ? line(note, 1500) : null;
      if (state && !text) throw new Error("Give the coordinator a question or result to return to.");
      return tx(() => {
        const chat = row(id);
        if (!chat || chat.owner !== owner) return;
        if (chat.project && project(chat.project)?.archivedAt != null) throw new Error("Reopen the archived project before reporting.");
        const receipt = state ? randomUUID() : null;
        const saved = statement(`UPDATE chats SET report=?, report_id=?, note=?, updated=MAX(updated+1, ?),
          activity=CASE WHEN ? IS NOT NULL AND activity='interrupted' THEN 'idle' ELSE activity END
          WHERE id=? AND owner=?`).run(state, receipt, text, now(), state, id, owner);
        if (!saved.changes) return;
        if (chat.task && chat.project && (text || chat.report)) {
          work.recordReport(id, chat.task, chat.project, state ?? "resolved", text ?? "Cleared the report.", receipt ?? chat.report_id);
        }
        return receipt;
      });
    },
    seen(id: string, updated: number, reportId: string | null, expectedProject?: string) {
      // Check the effective state (including native prompts) under the same
      // write lock. `updated` is a logical timestamp, not just wall time:
      // distinct turns and prompts can change a chat in the same clock tick.
      return tx(() => {
        const current = row(id);
        if (!current || (expectedProject && (current.project !== expectedProject || project(expectedProject)?.archivedAt !== null)) ||
          current.updated !== updated || current.report_id !== reportId ||
          (current.report !== "done" && view(current).state !== "ready") ||
          !["idle", "ready", "done"].includes(current.activity) || (current.report === "done" && view(current).state !== "done")) return false;
        return statement("UPDATE chats SET report=NULL, activity=?, updated=MAX(updated+1, ?) WHERE id=?")
          .run(current.report === "done" ? "done" : "idle", now(), id).changes === 1;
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
            (other.launch_at !== null && now() - other.launch_at < LAUNCH_MS))) {
          throw new Error("Quit the project's other chats first. /projects shows them.");
        }
        // The remaining launch tickets are expired. Invalidate them so a
        // delayed Rex launch cannot attach after reopening.
        statement(`UPDATE chats SET launch=NULL, launch_at=NULL,
          activity=CASE activity WHEN 'queued' THEN 'interrupted' ELSE activity END,
          updated=MAX(updated+1, ?) WHERE project=? AND launch_at IS NOT NULL AND mode IS NULL AND request IS NULL`).run(now(), record.name);
        statement("INSERT INTO archived_projects VALUES (?, ?)").run(record.name, now());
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
        if (isRetiredChat(id)) throw new Error("Retired worker chats cannot be attached or detached.");
        statement("UPDATE chats SET project=NULL, parent=NULL, report=NULL, report_id=NULL, note=NULL, updated=MAX(updated+1, ?) WHERE id=?")
          .run(now(), id);
      });
    },
    beginOpen(id: string, launch: string) {
      return tx(() => {
        const r = row(id);
        if (!r || !intentStillOpen(r) || (r.owner && alive(r.pid!)) || launchPending(r)) return false;
        reserveLaunch(id, launch);
        return true;
      });
    },
    cancelOpen(id: string, launch: string) {
      statement("UPDATE chats SET launch=NULL, launch_at=NULL WHERE id=? AND launch=? AND launch_at IS NOT NULL").run(id, launch);
    },
  };
}
