import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChatRow, RegistryServices } from "./registry.ts";

const marker = "coordinator-inbox.changed";
export const inboxLimit = 8;
const inboxBytes = 16 * 1024;

export const inboxSchema = `
  CREATE TABLE IF NOT EXISTS coordinator_inbox (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('native-result','durable-result','question','approval')),
    source TEXT NOT NULL, source_task TEXT, run TEXT NOT NULL, created_at INTEGER NOT NULL, deadline INTEGER,
    worker TEXT NOT NULL REFERENCES chats(id), task TEXT REFERENCES project_tasks(id),
    project TEXT NOT NULL REFERENCES projects(name), recipient TEXT NOT NULL REFERENCES chats(id),
    current INTEGER NOT NULL DEFAULT 1, batch TEXT, claimed_by TEXT,
    UNIQUE(kind, worker, source)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS inbox_current_worker ON coordinator_inbox(worker) WHERE current=1;
  CREATE INDEX IF NOT EXISTS inbox_current_recipient ON coordinator_inbox(recipient, created_at, id) WHERE current=1;
  CREATE INDEX IF NOT EXISTS inbox_pending_recipient ON coordinator_inbox(recipient, created_at, id) WHERE current=1 AND batch IS NULL;
  CREATE INDEX IF NOT EXISTS inbox_batch ON coordinator_inbox(batch) WHERE batch IS NOT NULL;
`;

export type InboxSource = {
  kind: "native-result" | "durable-result"; source: string; run: string; at: number;
} | {
  kind: "question" | "approval"; source: string; run: string; at: number; sourceTask: string; deadline: number;
};
export type InboxUpdate = {
  kind: InboxSource["kind"]; chat: string; task: string | null; title: string; report: string;
  state: "needs-you" | "ready" | "done"; note: string; command: string | null;
};

function privateDirectory(file: string) {
  const dir = dirname(file);
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) {
    throw new Error("Projects inbox signaling requires an owned private registry directory.");
  }
  return dir;
}

// Hints are lossy. Nothing that happens after COMMIT can undo publication.
export function signalInbox(file: string) {
  let temporary: string | undefined;
  try {
    const dir = privateDirectory(file);
    temporary = join(dir, `${marker}.${randomUUID()}.tmp`);
    writeFileSync(temporary, "", { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(dir, marker));
  } catch {
    if (temporary) try { unlinkSync(temporary); } catch { /* A missing hint is recovered on attach/reconcile. */ }
  }
}

export function createCoordinatorInbox({ file, statement, tx, row, project, now, isLive, alive, changed }:
  RegistryServices & { file: string; changed: () => void }) {
  const attached = (id: string, owner: string) => {
    const self = row(id);
    const record = self?.project ? project(self.project) : undefined;
    return self && self.owner === owner && isLive(self) && record?.coordinator === id && record.archivedAt === null
      ? self : undefined;
  };

  // The event is only a reference. Check the worker's CURRENT board projection,
  // scope and review state even when reading an already claimed batch.
  const eligible = `SELECT i.id, i.kind, i.worker AS chat, i.task, w.title, i.source AS report,
    CASE i.kind WHEN 'durable-result' THEN h.state WHEN 'native-result' THEN COALESCE(w.report,'ready') ELSE 'needs-you' END AS state,
    CASE i.kind WHEN 'durable-result' THEN h.note WHEN 'native-result' THEN w.note ELSE d.detail END AS note,
    CASE r.state WHEN 'unconfirmed' THEN r.command END AS command,
    CASE WHEN i.deadline IS NOT NULL THEN d.host_pid END AS pid
    FROM coordinator_inbox i JOIN chats w ON w.id=i.worker
    LEFT JOIN task_chats tc ON tc.chat=w.id
    LEFT JOIN project_tasks t ON t.id=i.task AND t.project=i.project
    LEFT JOIN durable_workers d ON d.worker=w.id
    LEFT JOIN durable_handbacks h ON h.id=i.source AND h.worker=w.id
    LEFT JOIN durable_reviews r ON r.question=i.source AND r.worker=w.id
    WHERE i.recipient=? AND i.project=? AND i.current=1 AND w.project=i.project AND w.parent=i.recipient AND tc.task IS i.task
      AND (
        (i.kind='native-result' AND d.worker IS NULL AND w.activity IN ('ready','idle') AND w.report_id=i.source)
        OR (i.kind='durable-result' AND d.status='idle' AND w.report_id=i.source AND h.state IN ('ready','done'))
        OR (i.deadline>? AND t.status<>'done' AND d.status='needs-you' AND d.question=i.source AND d.host_pid IS NOT NULL
          AND COALESCE(r.state,'') NOT IN ('reviewing','delivering','allowed','denied'))
      )
      AND i.source NOT IN (SELECT value FROM json_each(?))`;
  type Candidate = InboxUpdate & { id: number; pid: number | null };
  function select(self: ChatRow, seen: readonly string[], mode: "read" | "pending" | "batch", batch?: string) {
    const filter = mode === "pending" ? " AND i.batch IS NULL"
      : mode === "batch" ? " AND i.batch=? AND i.claimed_by=?" : "";
    const rows = statement<Candidate>(eligible + filter + " ORDER BY i.created_at, i.id")
      .iterate(self.id, self.project, now(), JSON.stringify(seen), ...(mode === "batch" ? [batch!, self.owner] : []));
    const selected: number[] = [];
    const updates: InboxUpdate[] = [];
    for (const { id, pid, ...update } of rows) {
      if (pid !== null && !alive(pid)) continue;
      if (Buffer.byteLength(JSON.stringify([...updates, update], null, 2)) > inboxBytes) break;
      selected.push(id);
      updates.push(update);
      if (updates.length === inboxLimit) break;
    }
    return { selected, updates };
  }

  return {
    // Called INSIDE the same transaction as the board projection. Invalidation
    // keeps the unique source and any earlier attempt; it never deletes history.
    setCurrent(worker: ChatRow, source?: InboxSource) {
      const record = worker.project ? project(worker.project) : undefined;
      const open = record?.archivedAt === null && record.coordinator === worker.parent;
      const next = open ? source : undefined;
      statement("UPDATE coordinator_inbox SET current=0 WHERE worker=? AND current=1 AND NOT (kind IS ? AND source IS ?)")
        .run(worker.id, next?.kind ?? null, next?.source ?? null);
      if (!next) return;
      if (statement(`INSERT INTO coordinator_inbox(kind,source,source_task,run,created_at,deadline,worker,task,project,recipient)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(kind,worker,source) DO UPDATE SET current=1
        WHERE current=0 AND project=excluded.project AND recipient=excluded.recipient AND task IS excluded.task`)
        .run(next.kind, next.source, "sourceTask" in next ? next.sourceTask : null, next.run, next.at,
          "deadline" in next ? next.deadline : null, worker.id, worker.task, worker.project, worker.parent).changes) changed();
    },
    listen(onHint: () => void) {
      const watcher = watch(privateDirectory(file), { persistent: false }, (_event, name) => {
        if (name === marker) onHint();
      });
      watcher.on("error", () => watcher.close()); // Heartbeat reconciliation still works.
      return () => watcher.close();
    },
    hasPending(id: string) {
      return Boolean(statement("SELECT 1 FROM coordinator_inbox WHERE recipient=? AND current=1 AND batch IS NULL LIMIT 1").get(id));
    },
    read(id: string, owner: string, seen: readonly string[]) {
      const self = attached(id, owner);
      return self ? select(self, seen, "read").updates : [];
    },
    claim(id: string, owner: string, batch: string, seen: readonly string[]) {
      const pending = () => {
        const self = attached(id, owner);
        return self && !self.prompt && self.activity !== "working" ? select(self, seen, "pending").selected : [];
      };
      if (pending().length === 0) return false; // Empty/stale/seen queues don't take a write lock.
      return tx(() => {
        const selected = pending();
        for (const id of selected) statement("UPDATE coordinator_inbox SET batch=?,claimed_by=? WHERE id=?").run(batch, owner, id);
        return selected.length > 0;
      });
    },
    delivery(id: string, owner: string, batch: string, seen: readonly string[]) {
      const self = attached(id, owner);
      return self && !self.prompt ? select(self, seen, "batch", batch).updates : [];
    },
  };
}
