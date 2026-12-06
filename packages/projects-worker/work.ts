import { randomUUID } from "node:crypto";
import type { Chat, Registry, RegistryServices, State } from "./registry.ts";
import type { Project } from "./storage.ts";

export const workSchema = `
  CREATE TABLE IF NOT EXISTS project_tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), title TEXT NOT NULL,
    outcome TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, next_action TEXT NOT NULL,
    verification TEXT, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_by_project ON project_tasks(project, updated);
  CREATE TABLE IF NOT EXISTS task_chats (
    chat TEXT PRIMARY KEY REFERENCES chats(id), task TEXT NOT NULL REFERENCES project_tasks(id)
  );
  CREATE INDEX IF NOT EXISTS chats_by_task ON task_chats(task);
  CREATE TABLE IF NOT EXISTS project_library (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(name), task TEXT REFERENCES project_tasks(id),
    title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, source TEXT, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS library_by_project ON project_library(project, updated);
  CREATE TABLE IF NOT EXISTS rex_homes (
    project TEXT PRIMARY KEY REFERENCES projects(name), key TEXT NOT NULL, session TEXT UNIQUE
  );
  CREATE TABLE IF NOT EXISTS rex_layout_leases (
    chat TEXT PRIMARY KEY REFERENCES chats(id), key TEXT NOT NULL, pid INTEGER NOT NULL, started INTEGER NOT NULL
  );
`;

export const taskStates = ["planned", "in-flight", "blocked", "done"] as const;
export const entryKinds = ["summary", "position", "design"] as const;
export type Task = {
  id: string; project: string; title: string; outcome: string; status: typeof taskStates[number];
  owner: string; nextAction: string; verification: string | null; updated: number;
};
export type Entry = {
  id: string; project: string; task: string | null; title: string; kind: typeof entryKinds[number];
  status: "draft" | "accepted" | "superseded"; body: string; source: string | null; updated: number;
};
export type Snapshot = { projects: Project[]; rows: Chat[]; tasks: Task[]; library: Entry[] };
type TaskRow = Omit<Task, "nextAction"> & { next_action: string };
type EntryRow = Entry;
type Draft<T> = { [K in keyof T]?: T[K] | undefined };
export type TaskDraft = Draft<Omit<Task, "project" | "updated">>;
export type EntryDraft = Draft<Omit<Entry, "project" | "updated" | "status">>;

export function confirmedWorkerText(text: unknown) {
  if (typeof text !== "string" || !text.trim() || text.length > 2000 || /[\p{Cc}\p{Cf}]/u.test(text.replace(/\n/g, ""))) {
    throw new Error("Use 1–2000 characters of plain text for the worker response.");
  }
  return text;
}

function field(value: string | null | undefined, max: number, label: string) {
  const text = (value ?? "").replace(/\r\n?/g, "\n").split("\n")
    .map((part) => part.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n").trim();
  if (!text || text.length > max) throw new Error(`${label} must be between 1 and ${max} characters.`);
  return text;
}

function taskView(r: TaskRow): Task {
  return { id: r.id, project: r.project, title: r.title, outcome: r.outcome, status: r.status,
    owner: r.owner, nextAction: r.next_action, verification: r.verification, updated: r.updated };
}

function entryView(r: EntryRow): Entry {
  return { id: r.id, project: r.project, task: r.task, title: r.title, kind: r.kind,
    status: r.status, body: r.body, source: r.source, updated: r.updated };
}

export function createWork({ statement, tx, row, project, now, alive, chatState }:
  Omit<RegistryServices, "isLive"> & { chatState: (row: NonNullable<ReturnType<RegistryServices["row"]>>) => State }) {
  function coordinator(chat: string, attachment: string) {
    const self = row(chat);
    const record = self?.project && project(self.project);
    if (!self?.project || !record || self.owner !== attachment || record.coordinator !== chat) {
      throw new Error("Only the project's attached coordinator can change its work records.");
    }
    if (record.archivedAt !== null) throw new Error("Reopen the archived project before changing its work records.");
    return self as typeof self & { project: string };
  }
  function lookup<Row extends TaskRow | EntryRow>(id: string | null, scope: string | null, table: "project_tasks" | "project_library", label: string) {
    if (typeof id !== "string" || !/^[a-f0-9-]{8,36}$/i.test(id)) throw new Error(`Use the ${label} ID shown on the board.`);
    const hits = statement<Row>(`SELECT * FROM ${table} WHERE project=? AND substr(id,1,?)=? LIMIT 2`).all(scope, id.length, id.toLowerCase());
    if (hits.length !== 1) throw new Error(`No single ${label} matches that ID in this project.`);
    return hits[0]!;
  }
  const task = (id: string | null, scope: string | null) => lookup<TaskRow>(id, scope, "project_tasks", "task");
  const entry = (id: string | null, scope: string | null) => lookup<EntryRow>(id, scope, "project_library", "library entry");
  return {
    projects() {
      return statement<Project>(`SELECT p.name, p.coordinator, a.archived_at AS archivedAt
        FROM projects p LEFT JOIN archived_projects a ON a.project=p.name ORDER BY p.name`).all();
    },
    tasks: (scope?: string | null) => (scope
      ? statement<TaskRow>("SELECT * FROM project_tasks WHERE project=? ORDER BY updated DESC, id").all(scope)
      : statement<TaskRow>("SELECT * FROM project_tasks ORDER BY updated DESC, id").all()).map(taskView),
    library: (scope?: string | null) => (scope
      ? statement<EntryRow>("SELECT * FROM project_library WHERE project=? ORDER BY updated DESC, id").all(scope)
      : statement<EntryRow>("SELECT * FROM project_library ORDER BY updated DESC, id").all()).map(entryView),
    task: (id: string | null, scope: string | null) => taskView(task(id, scope)),
    entry: (id: string | null, scope: string | null) => entryView(entry(id, scope)),
    saveTask(chat: string, attachment: string, spec: TaskDraft) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const previous = spec.id ? task(spec.id, self.project) : undefined;
        const id = previous?.id ?? randomUUID();
        const title = field(spec.title ?? previous?.title, 160, "Title").replace(/\s+/g, " ");
        const outcome = field(spec.outcome ?? previous?.outcome, 3000, "Outcome");
        const status = spec.status ?? previous?.status ?? "planned";
        const owner = field(spec.owner ?? previous?.owner ?? (self.title || "Coordinator"), 160, "Owner").replace(/\s+/g, " ");
        if (!taskStates.includes(status)) throw new Error("Invalid task status.");
        let verification = null;
        if (status === "done") {
          if (statement(`SELECT 1 FROM task_chats tc JOIN chats c ON tc.chat=c.id
            LEFT JOIN durable_workers d ON d.worker=c.id
            WHERE tc.task=? AND c.project=? AND (c.report='needs-you' OR d.status='needs-you')`).get(id, self.project)) {
            throw new Error("Resolve the worker question before closing the task.");
          }
          const inFlight = statement<{ id: string }>(`SELECT c.id FROM task_chats tc JOIN chats c ON tc.chat=c.id
            WHERE tc.task=? AND c.project=?`).all(id, self.project)
            .some(({ id }) => ["queued", "working"].includes(chatState(row(id)!)));
          if (inFlight) throw new Error("Wait for the assigned workers to settle before closing the task.");
          if (!spec.verification && previous?.status !== "done") throw new Error("Record verification before closing the task.");
          verification = field(spec.verification ?? previous?.verification, 2000, "Verification");
        }
        const nextAction = status === "done" ? "" : field(spec.nextAction ||
          previous?.next_action || "Decide the next step.", 1000, "Next action");
        statement(`INSERT INTO project_tasks VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, outcome=excluded.outcome, status=excluded.status, owner=excluded.owner,
          next_action=excluded.next_action, verification=excluded.verification, updated=MAX(project_tasks.updated+1, excluded.updated)`)
          .run(id, self.project, title, outcome, status, owner, nextAction, verification, now());
        return taskView(task(id, self.project));
      });
    },
    saveEntry(chat: string, attachment: string, spec: EntryDraft) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const previous = spec.id ? entry(spec.id, self.project) : undefined;
        if (previous && previous.status !== "draft") throw new Error("Only a draft can be edited. Create a new draft to replace it.");
        const id = previous?.id ?? randomUUID();
        const title = field(spec.title ?? previous?.title, 160, "Title").replace(/\s+/g, " ");
        const kind = spec.kind ?? previous?.kind;
        if (kind === undefined || !entryKinds.includes(kind)) throw new Error("Choose a summary, position, or design.");
        const body = field(spec.body ?? previous?.body, 5000, "Library note");
        const source = spec.source === null ? null : spec.source === undefined ? previous?.source ?? null
          : field(spec.source, 500, "Source").replace(/\s+/g, " ");
        const related = spec.task === undefined ? previous?.task : spec.task;
        const taskId = related ? task(related, self.project).id : null;
        statement(`INSERT INTO project_library VALUES(?,?,?,?,?,'draft',?,?,?) ON CONFLICT(id) DO UPDATE SET
          task=excluded.task, title=excluded.title, kind=excluded.kind, body=excluded.body, source=excluded.source, updated=excluded.updated`)
          .run(id, self.project, taskId, title, kind, body, source, now());
        return entryView(entry(id, self.project));
      });
    },
    entryStatus(chat: string, attachment: string, id: string, status: Entry["status"]) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const previous = entry(id, self.project);
        if (previous.status === status) return entryView(previous);
        if ((status === "accepted" && previous.status !== "draft") ||
          (status === "superseded" && previous.status !== "accepted") ||
          !["accepted", "superseded"].includes(status)) throw new Error("Accept a draft or supersede an accepted entry.");
        statement("UPDATE project_library SET status=?, updated=? WHERE id=?").run(status, now(), previous.id);
        return entryView(entry(previous.id, self.project));
      });
    },
    // Persist a generation before dispatch; concurrent callers use the same Rex idempotency key.
    home(name: string) {
      statement("INSERT INTO rex_homes(project,key) VALUES(?,?) ON CONFLICT(project) DO NOTHING").run(name, randomUUID());
      return statement<{ key: string; session: string | null }>("SELECT key, session FROM rex_homes WHERE project=?").get(name)!;
    },
    rememberHome(name: string, key: string, session: string) {
      const result = statement(`UPDATE rex_homes SET session=? WHERE project=? AND key=? AND (session IS NULL OR session=?)`)
        .run(session, name, key, session);
      if (result.changes !== 1) throw new Error("The Rex project home changed. Reopen Projects and try again.");
    },
    forgetHome(name: string, key: string, session: string) {
      statement("UPDATE rex_homes SET key=?, session=NULL WHERE project=? AND key=? AND session=?").run(randomUUID(), name, key, session);
    },
    takeLayout(chat: string, pid: number) {
      return tx(() => {
        const lease = statement<{ started: number; pid: number }>("SELECT * FROM rex_layout_leases WHERE chat=?").get(chat);
        if (lease && now() - lease.started < 120_000 && alive(lease.pid)) {
          throw new Error("A Rex layout change is already in progress for this chat.");
        }
        const key = randomUUID();
        statement(`INSERT INTO rex_layout_leases VALUES(?,?,?,?) ON CONFLICT(chat) DO UPDATE SET
          key=excluded.key, pid=excluded.pid, started=excluded.started`).run(chat, key, pid, now());
        return key;
      });
    },
    releaseLayout(chat: string, key: string) {
      statement("DELETE FROM rex_layout_leases WHERE chat=? AND key=?").run(chat, key);
    },
  };
}

export type Visibility = "active" | "archived" | "all";
export function projectSnapshot(store: Registry, scope?: string | null, visibility: Visibility = "active"): Snapshot {
  const projects = store.work.projects().filter((p) => (!scope || p.name === scope) &&
    (visibility === "all" || (visibility === "archived") === (p.archivedAt != null)));
  const visible = new Set(projects.map((p) => p.name));
  return {
    projects,
    rows: store.list(scope).filter((r) => r.project !== null && visible.has(r.project)),
    tasks: store.work.tasks(scope).filter((r) => visible.has(r.project)),
    library: store.work.library(scope).filter((r) => visible.has(r.project)),
  };
}
