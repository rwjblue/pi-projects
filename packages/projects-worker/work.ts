import { randomUUID } from "node:crypto";
import type { Chat, Registry, RegistryServices, State } from "./registry.ts";
import type { Project } from "./storage.ts";
import { allocateCard, artifactFormats, checkStaticHtml, type ArtifactFormat, type TaskEvent } from "./work-records.ts";
export { artifactFormats, checkStaticHtml } from "./work-records.ts";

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
export const entryKinds = ["summary", "position", "design", "report"] as const;
export type Task = {
  id: string; project: string; title: string; outcome: string; status: typeof taskStates[number];
  owner: string; nextAction: string; verification: string | null; updated: number;
  label: string; rank: number; blocker: string | null;
};
export type DigestTask = Pick<Task, "label" | "title">;
export type ActiveDigestTask = DigestTask & Pick<Task, "status" | "nextAction" | "blocker">;
export type EntryInfo = {
  id: string; project: string; task: string | null; title: string; kind: typeof entryKinds[number];
  status: "draft" | "accepted" | "superseded" | "published"; source: string | null; updated: number;
  revision: number; format: ArtifactFormat; actor: string | null;
};
export type Entry = EntryInfo & { body: string; fallback: string | null };
export type Snapshot = { projects: Project[]; rows: Chat[]; tasks: Task[]; library: EntryInfo[] };
type TaskRow = Omit<Task, "nextAction"> & { next_action: string };
type Draft<T> = { [K in keyof T]?: T[K] | undefined };
export type TaskDraft = Draft<Omit<Task, "project" | "updated" | "label" | "rank">> & {
  expected?: number | undefined; placement?: "top" | "bottom";
};
export type EntryDraft = Draft<Pick<Entry, "id" | "title" | "kind" | "body" | "task" | "source" | "format" | "fallback">>;

function field(value: string | null | undefined, max: number, label: string) {
  const text = (value ?? "").replace(/\r\n?/g, "\n").split("\n")
    .map((part) => part.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n").trim();
  if (!text || text.length > max) throw new Error(`${label} must be between 1 and ${max} characters.`);
  return text;
}

function taskView({ next_action, ...record }: TaskRow): Task {
  return { ...record, nextAction: next_action };
}

export function entryFilename(entry: Pick<EntryInfo, "title" | "format">) {
  const stem = entry.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "document";
  return `${stem}.${entry.format === "markdown" ? "md" : entry.format === "html" ? "html" : "txt"}`;
}

export function documentReference(entry: Pick<EntryInfo, "project" | "id" | "revision">) {
  return `/projects open ${entry.project} --document ${entry.id}@${entry.revision}`;
}

export function createWork({ statement, tx, row, project, now, alive, chatState, refreshTaskDigest }:
  RegistryServices & { chatState: (row: NonNullable<ReturnType<RegistryServices["row"]>>) => State;
    refreshTaskDigest: (project: string, cwd: string) => void }) {
  function coordinator(chat: string, attachment: string) {
    const self = row(chat);
    const record = self?.project && project(self.project);
    if (!self?.project || !record || self.owner !== attachment || !alive(self.pid!) || record.coordinator !== chat) {
      throw new Error("Only the project's attached coordinator can change its work records.");
    }
    if (record.archivedAt !== null) throw new Error("Reopen the archived project before changing its work records.");
    return self as typeof self & { project: string };
  }
  const cards = `SELECT t.*,c.label,c.rank,c.blocker FROM project_tasks t JOIN task_cards c ON c.task=t.id`;
  const revisions = `FROM project_library e JOIN library_revisions v ON v.entry=e.id`;
  const head = `v.revision=(SELECT MAX(revision) FROM library_revisions WHERE entry=e.id)`;
  const documents = `e.id,e.project,v.task,v.title,v.kind,CASE WHEN ${head} THEN e.status ELSE 'draft' END AS status,
    v.source,v.at AS updated,v.revision,v.format,v.actor`;
  function task(id: string | null, scope: string | null) {
    if (!id || !/^[a-z0-9-]{3,36}$/i.test(id)) throw new Error("Use a task ID shown on the board.");
    const matches = statement<TaskRow>(`${cards} WHERE t.project=? AND (c.label=? OR (? AND substr(t.id,1,?)=?)) LIMIT 2`)
      .all(scope, id.toUpperCase(), Number(/^[a-f0-9-]{8,36}$/i.test(id)), id.length, id.toLowerCase());
    if (matches.length !== 1) throw new Error("No single task matches that ID in this project.");
    return matches[0]!;
  }
  function entry(id: string | null, scope: string | null, revision?: number) {
    if (!id || !/^[a-f0-9-]{8,36}$/i.test(id)) throw new Error("Use a Library ID shown on the board.");
    const matches = statement<Entry>(`SELECT ${documents},v.body,v.fallback ${revisions}
      WHERE e.project=? AND substr(e.id,1,?)=? AND ${revision === undefined ? head : "v.revision=?"} LIMIT 2`)
      .all(scope, id.length, id.toLowerCase(), ...(revision === undefined ? [] : [revision]));
    if (matches.length !== 1) throw new Error("No single Library revision matches that ID in this project.");
    return matches[0]!;
  }
  function event(taskId: string, actor: string, kind: string, note: string,
    refs?: { chat?: string; document?: string; revision?: number; receipt?: string | null }) {
    statement(`INSERT INTO task_history(task,at,actor,kind,note,chat,document,revision,receipt) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(taskId, now(), actor, kind, note, refs?.chat ?? null, refs?.document ?? null, refs?.revision ?? null, refs?.receipt ?? null);
  }
  function laneRank(scope: string, status: Task["status"], placement = "bottom") {
    const top = placement === "top";
    const { rank } = statement<{ rank: number }>(`SELECT COALESCE(${top ? "MIN" : "MAX"}(c.rank),0) AS rank
      FROM task_cards c JOIN project_tasks t ON c.task=t.id WHERE t.project=? AND t.status=?`).get(scope, status)!;
    return rank + (top ? -1 : 1);
  }
  return {
    projects() {
      return statement<Project>(`SELECT p.name, p.coordinator, a.archived_at AS archivedAt
        FROM projects p LEFT JOIN archived_projects a ON a.project=p.name ORDER BY p.name`).all();
    },
    tasks: (scope?: string | null) => statement<TaskRow>(`${cards} ${scope ? "WHERE t.project=?" : ""} ORDER BY c.rank,t.id`)
      .all(...(scope ? [scope] : [])).map(taskView),
    digestTasks(scope: string) {
      const limits = { active: 10, planned: 8, done: 5 };
      const from = "FROM project_tasks t JOIN task_cards c ON c.task=t.id";
      const active = statement<ActiveDigestTask>(`SELECT c.label,t.title,t.status,t.next_action AS nextAction,c.blocker ${from}
        WHERE t.project=? AND t.status IN ('in-flight','blocked') ORDER BY c.rank,t.id LIMIT ?`).all(scope, limits.active + 1);
      const planned = statement<DigestTask>(`SELECT c.label,t.title ${from}
        WHERE t.project=? AND t.status='planned' ORDER BY c.rank,t.id LIMIT ?`).all(scope, limits.planned + 1);
      const done = statement<DigestTask>(`SELECT c.label,t.title ${from}
        LEFT JOIN task_history done ON done.sequence=(SELECT sequence FROM task_history
          WHERE task=t.id AND kind IN ('create','move','import') ORDER BY sequence DESC LIMIT 1)
        WHERE t.project=? AND t.status='done' ORDER BY COALESCE(done.at,t.updated) DESC,done.sequence DESC,t.id LIMIT ?`).all(scope, limits.done + 1);
      return {
        active: { items: active.slice(0, limits.active), more: active.length > limits.active },
        planned: { items: planned.slice(0, limits.planned), more: planned.length > limits.planned },
        done: { items: done.slice(0, limits.done), more: done.length > limits.done },
      };
    },
    libraryIndex: (scope?: string | null) => statement<EntryInfo>(`SELECT ${documents} ${revisions}
      WHERE ${head} ${scope ? "AND e.project=?" : ""} ORDER BY e.updated DESC,e.id`).all(...(scope ? [scope] : [])),
    library: (scope?: string | null) => statement<Entry>(`SELECT ${documents},v.body,v.fallback ${revisions}
      WHERE ${head} ${scope ? "AND e.project=?" : ""} ORDER BY e.updated DESC,e.id`).all(...(scope ? [scope] : [])),
    task: (id: string | null, scope: string | null) => taskView(task(id, scope)),
    entry,
    revisions: (id: string, scope: string) => statement<EntryInfo>(`SELECT ${documents} ${revisions}
      WHERE e.project=? AND e.id=? ORDER BY v.revision DESC`).all(scope, id),
    history: (id: string, scope: string) => statement<TaskEvent>(`SELECT sequence,at,actor,kind,note,chat,document,revision,receipt
      FROM task_history WHERE task=? ORDER BY sequence DESC LIMIT 250`).all(task(id, scope).id).reverse(),
    recordReport(chat: string, id: string, scope: string, kind: string, note: string, receipt: string | null) {
      event(task(id, scope).id, chat, kind, note, { chat, receipt });
    },
    linkChat(chat: string, attachment: string, id: string, related: string, expected: number) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const card = task(id, self.project);
        if (card.updated !== expected) throw new Error("Task changed. Review it again before linking.");
        const target = row(related);
        if (card.status === "done" || !target || target.project !== self.project || target.id === self.id) {
          throw new Error("Link an ordinary chat in this project to an open task.");
        }
        if (target.task && target.task !== card.id) throw new Error("This chat is already linked to a different task.");
        if (statement(`INSERT INTO task_chats(chat,task) VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET task=excluded.task
            WHERE task_chats.task<>excluded.task`).run(related, card.id).changes) {
          event(card.id, chat, "link", `Linked chat: ${target.title}`, { chat: related });
        }
      });
    },
    reorderTask(chat: string, attachment: string, id: string, expected: number, expectedRank: number, direction: -1 | 1) {
      const changed = tx(() => {
        const self = coordinator(chat, attachment);
        const card = task(id, self.project);
        if (card.updated !== expected || card.rank !== expectedRank || (direction !== -1 && direction !== 1)) {
          throw new Error("Check the card order before moving again.");
        }
        const lane = statement<TaskRow>(`${cards} WHERE t.project=? AND t.status=? ORDER BY c.rank,t.id`).all(self.project, card.status);
        const from = lane.findIndex(t => t.id === card.id);
        const target = lane[from + direction];
        if (!target) return;
        [lane[from], lane[from + direction]] = [target, card];
        for (const [index, item] of lane.entries()) statement("UPDATE task_cards SET rank=? WHERE task=?").run(index, item.id);
        event(card.id, chat, "reorder", `Moved ${direction < 0 ? "up" : "down"} in the lane.`);
        return self;
      });
      if (changed) refreshTaskDigest(changed.project, changed.cwd);
      return Boolean(changed);
    },
    saveTask(chat: string, attachment: string, spec: TaskDraft) {
      const { saved, cwd, changed } = tx(() => {
        const self = coordinator(chat, attachment);
        const previous = spec.id ? task(spec.id, self.project) : undefined;
        if (spec.expected !== undefined && previous?.updated !== spec.expected) throw new Error("Task changed. Review it again before saving.");
        const id = previous?.id ?? randomUUID();
        const title = field(spec.title ?? previous?.title, 160, "Title").replace(/\s+/g, " ");
        const outcome = field(spec.outcome ?? previous?.outcome, 3000, "Outcome");
        const status = spec.status ?? previous?.status ?? "planned";
        const owner = field(spec.owner ?? previous?.owner ?? "Coordinator", 160, "Owner").replace(/\s+/g, " ");
        if (!taskStates.includes(status)) throw new Error("Invalid task status.");
        if (spec.placement !== undefined && spec.placement !== "top" && spec.placement !== "bottom") throw new Error("Choose top or bottom placement.");
        let verification = null;
        if (status === "done" && previous?.status !== "done") {
          const delegated = previous && statement(`SELECT 1 FROM project_runs
            WHERE project=? AND task IN (?, ?) AND status IN ('running','waiting','blocked') LIMIT 1`)
            .get(self.project, previous.id, previous.label);
          if (delegated) throw new Error("Settle the task's delegated runs before closing it.");
          const links = statement<{ id: string }>(`SELECT c.id FROM task_chats tc JOIN chats c ON tc.chat=c.id
            WHERE tc.task=? AND c.project=?`).all(id, self.project);
          for (const { id: chatId } of links) {
            const linked = row(chatId);
            // A retired assignment has no authoritative reconciliation path on this
            // board. Don't let its removal from the read model prove closure.
            if (!linked) throw new Error("This task has a retired assignment whose disposition cannot be verified here.");
            if (linked.report === "needs-you" || linked.prompt !== null) {
              throw new Error("Resolve the linked chat's question before closing the task.");
            }
            if (["queued", "working", "interrupted"].includes(linked.activity) || linked.launch_at !== null ||
                ["queued", "working", "interrupted"].includes(chatState(linked))) {
              throw new Error("Wait for assigned chats to settle before closing the task.");
            }
          }
        }
        if (status === "done") verification = field(spec.verification ?? previous?.verification, 2000, "Verification");
        const transitioning = status !== previous?.status;
        const blocker = status === "blocked" ? field(spec.blocker ?? (transitioning ? null : previous?.blocker), 1000, "Blocker") : null;
        const needsAction = (status === "blocked" && transitioning) || (status !== "done" && previous?.status === "done");
        const nextAction = status === "done" ? "" : field(needsAction ? spec.nextAction : spec.nextAction ||
          previous?.next_action || "Decide the next step.", 1000, "Next action");
        if (previous && !transitioning && title === previous.title && outcome === previous.outcome && owner === previous.owner &&
            nextAction === previous.next_action && blocker === previous.blocker && verification === previous.verification) {
          if (spec.placement) {
            statement("UPDATE task_cards SET rank=? WHERE task=?").run(laneRank(self.project, status, spec.placement), id);
            event(id, chat, "reorder", `Moved to ${spec.placement} of lane.`);
          }
          return { saved: taskView(task(id, self.project)), cwd: self.cwd, changed: Boolean(spec.placement) };
        }
        const rank = transitioning || spec.placement ? laneRank(self.project, status, spec.placement) : previous!.rank;
        statement(`INSERT INTO project_tasks(id,project,title,outcome,status,owner,next_action,verification,updated)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, outcome=excluded.outcome, status=excluded.status, owner=excluded.owner,
          next_action=excluded.next_action, verification=excluded.verification, updated=MAX(project_tasks.updated+1, excluded.updated)`)
          .run(id, self.project, title, outcome, status, owner, nextAction, verification, now());
        if (!previous) allocateCard(statement, self.project, id, rank);
        statement("UPDATE task_cards SET rank=?,blocker=? WHERE task=?").run(rank, blocker, id);
        const changes = previous ? [title !== previous.title && "title", outcome !== previous.outcome && "outcome",
          owner !== previous.owner && `owner → ${owner}`, nextAction !== previous.next_action && "next action",
          blocker !== previous.blocker && blocker && `blocker: ${blocker}`, verification !== previous.verification && verification && `verification: ${verification}`]
          .filter(Boolean).join("; ") : "";
        event(id, chat, !previous ? "create" : transitioning ? "move" : "edit", !previous ? `Created in ${status}.` : transitioning
          ? `${previous.status} → ${status}${changes ? ` · ${changes}` : ""}` : changes);
        return { saved: taskView(task(id, self.project)), cwd: self.cwd, changed: true };
      });
      if (changed) refreshTaskDigest(saved.project, cwd);
      return saved;
    },
    saveEntry(chat: string, attachment: string, spec: EntryDraft) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const previous = spec.id ? entry(spec.id, self.project) : undefined;
        if (previous && previous.status !== "draft") throw new Error("Only a draft can be edited. Create a new document to replace it.");
        const id = previous?.id ?? randomUUID();
        const title = field(spec.title ?? previous?.title, 160, "Title").replace(/\s+/g, " ");
        const kind = spec.kind ?? previous?.kind;
        if (kind === undefined || !entryKinds.includes(kind)) throw new Error("Choose a summary, position, design, or report.");
        const format = spec.format ?? previous?.format ?? "markdown";
        if (!artifactFormats.includes(format)) throw new Error("Choose Markdown, text, or static HTML.");
        const body = field(spec.body ?? previous?.body, 64_000, "Document");
        if (format === "html") checkStaticHtml(body);
        const fallback = format === "html" ? field(spec.fallback ?? previous?.fallback, 32_000, "Text fallback") : null;
        const source = spec.source === null ? null : spec.source === undefined ? previous?.source ?? null
          : field(spec.source, 500, "Source").replace(/\s+/g, " ");
        const related = spec.task === undefined ? previous?.task : spec.task;
        const taskId = related ? task(related, self.project).id : null;
        const revision = (previous?.revision ?? 0) + 1;
        const state = kind === "report" ? "published" : "draft";
        const at = now();
        statement(`INSERT INTO project_library VALUES(?,?,?,?,?,?,'',?,?) ON CONFLICT(id) DO UPDATE SET
          task=excluded.task,title=excluded.title,kind=excluded.kind,status=excluded.status,body='',source=excluded.source,updated=excluded.updated`)
          .run(id, self.project, taskId, title, kind, state, source, at);
        statement("INSERT INTO library_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(id, revision, title, kind, taskId, source, at, format, body, fallback, chat);
        if (taskId) event(taskId, chat, state === "published" ? "publish" : "draft", title, { document: id, revision });
        return entry(id, self.project);
      });
    },
    entryStatus(chat: string, attachment: string, id: string, status: "accepted" | "superseded", revision: number,
      replaces?: { id: string; revision: number }) {
      return tx(() => {
        const self = coordinator(chat, attachment);
        const previous = entry(id, self.project);
        if (previous.revision !== revision) throw new Error("The Library revision changed. Review the latest version first.");
        if ((status === "accepted" && previous.status !== "draft") || (status === "superseded" && previous.status !== "accepted")) {
          throw new Error("Accept a draft or supersede an accepted entry.");
        }
        if (replaces) {
          const old = entry(replaces.id, self.project);
          if (status !== "accepted" || old.status !== "accepted" || old.revision !== replaces.revision) {
            throw new Error("The revision to replace changed. Review it again.");
          }
          statement("UPDATE project_library SET status='superseded',updated=? WHERE id=?").run(now(), old.id);
          if (old.task) event(old.task, chat, "superseded", old.title, { document: old.id, revision: old.revision });
        }
        statement("UPDATE project_library SET status=?,updated=? WHERE id=?").run(status, now(), previous.id);
        if (previous.task) event(previous.task, chat, status, previous.title, { document: previous.id, revision });
        return entry(previous.id, self.project);
      });
    },
    knownHome: (name: string) => statement<{ session: string | null }>("SELECT session FROM rex_homes WHERE project=?").get(name)?.session ?? null,
    // Persist a generation before placement; concurrent callers use the same Rex idempotency key.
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
        const lease = statement<{ started: number; pid: number }>("SELECT started,pid FROM rex_layout_leases WHERE chat=?").get(chat);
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
    library: store.work.libraryIndex(scope).filter((r) => visible.has(r.project)),
  };
}
