import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Chat } from "@rwjblue/pi-projects-worker/registry";
import type { ManagedAssignmentView } from "@rwjblue/pi-projects-worker/inspect";
import { entryFilename, type EntryInfo, type Snapshot, type Task } from "@rwjblue/pi-projects-worker/work";
import { singleLine } from "./tui-parts.ts";

export const tabs = ["Tasks", "Library", "Workers"] as const;
export type Tab = typeof tabs[number];
export const lanes = [
  { key: "planned", label: "Planned", short: "Plan" },
  { key: "in-flight", label: "In Progress", short: "Prog" },
  { key: "blocked", label: "Blocked", short: "Block" },
  { key: "done", label: "Done", short: "Done" },
] as const;
export const folders = [
  { key: "accepted", label: "Accepted plans" },
  { key: "draft", label: "In flight" },
  { key: "published", label: "Reports" },
  { key: "superseded", label: "Superseded plans" },
] as const;
export const queues = [
  { key: "blocked", label: "Blocked", short: "B" },
  { key: "working", label: "Working", short: "W" },
  { key: "ready", label: "Ready to read", short: "R" },
  { key: "done", label: "Done", short: "D" },
  { key: "idle", label: "Idle", short: "I" },
] as const;
export type Ref = { kind: "task" | "chat" | "entry" | "managed"; id: string; project: string; revision?: number };
export type Item = { key: string; label: string; group: string; ref?: Ref; detail?: string; time?: number; order?: number };
export const refKey = (ref: Ref) => `${ref.kind}:${ref.id}${ref.revision === undefined ? "" : `@${ref.revision}`}`;
export const sameRecord = (a: Ref, b: Ref) => a.kind === b.kind && a.id === b.id && a.project === b.project && a.revision === b.revision;
export const matches = (query: string, ...fields: (string | null | undefined)[]) => {
  const haystack = fields.join(" ").toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(term => haystack.includes(term));
};
export const taskRef = (task: Task): Ref => ({ kind: "task", id: task.id, project: task.project });
export const entryRef = (entry: EntryInfo): Ref => ({ kind: "entry", id: entry.id, project: entry.project, revision: entry.revision });
export const chatRef = (chat: Chat & { project: string }): Ref => ({ kind: "chat", id: chat.id, project: chat.project });
const item = (ref: Ref, label: string, group: string, detail?: string, time?: number, order?: number): Item => ({
  ref, key: refKey(ref), label, group, ...(detail === undefined ? {} : { detail }), ...(time === undefined ? {} : { time }),
  ...(order === undefined ? {} : { order }),
});

export function taskItems(snapshot: Snapshot, scope: string | undefined, query: string, reveal?: string) {
  const questions = new Set(snapshot.rows.flatMap(r => r.task && r.state === "needs-you" ? [r.task] : []));
  return snapshot.tasks.filter(t => t.project === scope && (reveal === refKey(taskRef(t)) || matches(query,
    t.label, t.title, t.id, t.outcome, t.owner, t.nextAction, t.blocker, t.verification, t.status, lanes.find(l => l.key === t.status)?.label)))
    .map(t => item(taskRef(t), `${questions.has(t.id) ? "! " : ""}${t.label} ${t.title}`, t.status,
      t.blocker || t.nextAction || t.verification || undefined));
}

export function libraryItems(snapshot: Snapshot, scope: string | undefined, query: string) {
  return snapshot.library.filter(e => e.project === scope).flatMap(e => {
    const task = snapshot.tasks.find(t => t.id === e.task && t.project === scope);
    const label = `${task ? `${task.label} · ` : ""}${entryFilename(e)}`;
    if (!matches(query, e.title, label, e.source, e.kind, e.status, e.id)) return [];
    return [item(entryRef(e), label, e.status, `Revision ${e.revision} · ${e.format.toUpperCase()}`)];
  });
}

export function workerItems(snapshot: Snapshot, scope: string | undefined, query: string, archived = false) {
  const projects = new Set(snapshot.projects.filter(p => scope ? p.name === scope : (p.archivedAt != null) === archived).map(p => p.name));
  const tasks = new Map(snapshot.tasks.filter(t => projects.has(t.project)).map(t => [t.id, t]));
  const items: Item[] = [];
  const waiting = new Set<string>();
  for (const r of snapshot.rows) {
    if (!r.project || !projects.has(r.project)) continue;
    const task = r.task ? tasks.get(r.task) : undefined;
    const handback = r.state === "done" && r.reportState === "done";
    const handoff = (r.state === "done" || r.state === "idle") && r.unreadHandoffs > 0 && !handback;
    const group = r.state === "needs-you" || r.state === "interrupted" ? "blocked" : r.state === "working" || r.state === "queued"
      ? "working" : r.state === "ready" || handoff || handback ? "ready" : r.state;
    const label = r.state === "needs-you" ? (r.reportState === "needs-you" ? "Question" : "Pi input") : r.state === "interrupted"
      ? "Interrupted" : r.state === "working" ? "Running" : r.state === "queued" ? "Queued" : handoff ? "Handoff" : handback ? "Handback" : "";
    if (!matches(query, r.title, r.project, r.note, r.reportNote, r.cwd, r.id, task?.label, task?.title, r.state, label)) continue;
    if (task && group === "blocked") waiting.add(task.id);
    const title = `${task ? `${task.label} ` : ""}${r.title}`;
    items.push(item(chatRef({ ...r, project: r.project }), title, group, label, r.updated,
      r.state === "interrupted" || r.state === "queued" ? 1 : 0));
  }
  for (const t of tasks.values()) {
    if (t.status === "blocked" && !waiting.has(t.id) && matches(query, t.label, t.title, t.project, t.blocker, t.nextAction)) {
      items.push(item(taskRef(t), `${t.label} ${t.title}`, "blocked", "Task blocker", t.updated, 2));
    }
  }
  return sortWorkers(items);
}

export function managedItems(view: ManagedAssignmentView, query: string) {
  const items = view.runs.filter(r => matches(query, r.title, r.state, r.brief, r.blocker?.note, r.id)).map((r, index) => {
    const group = ["needs-you", "stopping", "uncertain"].includes(r.state) ? "blocked" : ["started", "prepared", "reserved"].includes(r.state)
      ? "working" : r.report ? "ready" : "done";
    const label = r.state === "started" ? "Admitted" : r.state === "needs-you" ? "Question" : r.state;
    return item({ kind: "managed", id: r.id, project: view.launch }, r.title, group, label, index,
      r.state === "needs-you" || r.state === "started" ? 0 : 1);
  });
  return sortWorkers(items);
}

function sortWorkers(items: Item[]) {
  const order = (item: Item) => queues.findIndex(queue => queue.key === item.group);
  return items.sort((a, b) => order(a) - order(b) || (a.order! - b.order!) ||
    (a.group === "blocked" ? a.time! - b.time! : b.time! - a.time!) || a.key.localeCompare(b.key));
}

export function grouped(items: Item[], groups: readonly { key: string; label: string }[], folds: Set<string>, query: string) {
  return groups.flatMap(({ key, label }) => {
    const children = items.filter(i => i.group === key);
    if (query && !children.length) return [];
    const closed = !query && folds.has(key);
    return [groupHeader(key, label, children.length, closed), ...(closed ? [] : children)];
  });
}

export const groupHeader = (key: string, label: string, count: number, closed: boolean): Item => ({
  group: key, key: `group:${key}`, label: `${closed ? "+" : "−"} ${label} (${count})`,
});

/** Keep the selected row and attention rows before filling with nearby rows.
 * At 24×6 there is room for one blocker and one working row, not their headings. */
export function workerWindow(list: Item[], selected: number, height: number, anchor: string | undefined) {
  const window = new Set<number>();
  if (list[selected]) window.add(selected);
  for (const group of ["blocked", "working"]) {
    const row = list.findIndex(i => i.group === group && i.ref);
    if (row >= 0 && window.size < height && ![...window].some(i => list[i]?.group === group && list[i]?.ref)) window.add(row);
  }
  const start = Math.max(0, Math.min(selected, list.findIndex(i => i.key === anchor)));
  const page = Math.max(1, height - window.size);
  const first = Math.max(start, selected - page + 1);
  for (let i = first; i < list.length && window.size < height; i++) window.add(i);
  for (let i = first - 1; i >= 0 && window.size < height; i--) window.add(i);
  return { rows: [...window].sort((a, b) => a - b).map(i => list[i]!), anchor: list[first]?.key };
}

export function listWindow(list: Item[], selected: number, height: number, anchor: string | undefined) {
  const before = Math.max(0, list.findIndex(i => i.key === anchor));
  const start = Math.max(0, Math.min(selected, Math.max(before, selected - height + 1)));
  return { rows: list.slice(start, start + height), anchor: list[start]?.key };
}

export const fit = (value: string, width: number, pad = false) => truncateToWidth(value, Math.max(0, width), "…", pad);
export function fitHints(width: number, ...parts: (string | false | undefined)[]) {
  let line = "";
  for (const part of parts) {
    if (!part) continue;
    const next = line ? `${line} · ${part}` : part;
    if (visibleWidth(next) <= width) line = next;
    else if (!line) return fit(part, width);
  }
  return line;
}

export function renderRow(item: Item, selected: boolean, width: number, worker: boolean, showProject: boolean, focus: boolean) {
  const marker = selected ? focus ? "> " : "· " : "  ";
  const label = singleLine(item.label);
  if (!item.ref) return fit(marker + label, width);
  const meta = singleLine(item.detail ?? "");
  if (worker && meta && width < 36) {
    const number = label.match(/^[A-Z0-9]+-\d+\b/)?.[0];
    return fit(`${marker}${number ?? fit(label, Math.max(5, width - visibleWidth(meta) - 3))} ${meta}`, width);
  }
  const project = showProject && width >= 42 ? ` · ${item.ref.project}` : "";
  const prefix = worker && item.group === "blocked" ? "! " : worker && item.group === "working" ? "● " : "";
  if (!meta || width < (worker ? 36 : 65)) return fit(marker + prefix + label + project, width);
  const detail = fit(meta, Math.floor(width * 0.37));
  return `${fit(marker + prefix + label + project, width - visibleWidth(detail) - 2, true)}  ${detail}`;
}
