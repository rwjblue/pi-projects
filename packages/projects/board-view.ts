export const stateLabels = {
  "needs-you": "Needs you", interrupted: "Interrupted", ready: "Ready to read",
  working: "Working", queued: "Queued", idle: "Quiet", done: "Done",
};

export type BoardState = keyof typeof stateLabels;
type Groupable = { state: string; title: string; project: string | null; note: string | null; cwd: string; unreadHandoffs?: number };
export type BoardChat = Groupable & {
  id: string; state: BoardState; parent: string | null; attached: boolean; updated: number;
  mode: "normal" | "read-only" | null; task: string | null; reportId: string | null;
  reportState: "ready" | "done" | "needs-you" | null; reportNote: string | null; unreadHandoffs: number;
};
export type BoardTask = {
  id: string; project: string; title: string; status: "planned" | "in-flight" | "blocked" | "done";
  outcome: string; owner: string; nextAction: string; verification: string | null; updated: number;
};
export type BoardEntry = {
  id: string; project: string; task: string | null; title: string; kind: "summary" | "position" | "design";
  status: "draft" | "accepted" | "superseded"; body: string; source: string | null; updated: number;
};
export type BoardProject = { name: string; coordinator: string; archivedAt: number | null };
export type DashboardSnapshot = {
  project?: string | undefined; rows: BoardChat[]; tasks: BoardTask[]; library: BoardEntry[]; projects: BoardProject[];
};

export const sections = [
  { key: "attention", label: "Needs you", badge: "?", states: ["needs-you"] },
  { key: "interrupted", label: "Interrupted", badge: "!", states: ["interrupted"] },
  { key: "ready", label: "Ready to read", badge: "R", states: ["ready"] },
  { key: "active", label: "In flight", badge: "W", states: ["working", "queued"] },
  { key: "done", label: "Done", badge: "✓", states: ["done"] },
  { key: "quiet", label: "Quiet", badge: "·", states: ["idle"] },
];

/** Preserve ordering within a section. undefined = all; null = unfiled. */
export function groupBoard<T extends Groupable>(rows: readonly T[], { project, query = "" }:
  { project?: string | null | undefined; query?: string } = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const groups = sections.map((section) => ({ ...section, total: 0, rows: [] as T[] }));
  for (const row of rows) {
    if (project !== undefined && row.project !== project) continue;
    // Bring unread messages out of collapsed sections without hiding active work or questions.
    const state = row.unreadHandoffs && (row.state === "idle" || row.state === "done") ? "ready" : row.state;
    const group = groups.find((section) => section.states.includes(state));
    if (!group) continue;
    group.total++;
    if (terms.length) {
      const haystack = [row.title, row.project, row.note, row.cwd].join(" ").toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }
    group.rows.push(row);
  }
  return groups;
}

export function blockedTaskIds(rows: readonly Pick<BoardChat, "task" | "reportState">[]): Set<string> {
  return new Set(rows.flatMap(row => row.task && row.reportState === "needs-you" ? [row.task] : []));
}

/** Glanceable output for a read-only split. Keep the dashboard as the place to act. */
export function sidebarLines(rows: readonly BoardChat[], tasks: readonly BoardTask[], project: string | undefined, height: number) {
  const groups = groupBoard(rows);
  const linkedBlockers = blockedTaskIds(rows);
  const blocked = tasks.filter((task) => task.status === "blocked" || (task.status !== "done" && linkedBlockers.has(task.id)));
  const active = tasks.filter((task) => task.status === "in-flight" && !linkedBlockers.has(task.id));
  const extras = [blocked, [], [], active];
  const handoffs = rows.reduce((sum, row) => sum + row.unreadHandoffs, 0);
  const counts = groups.slice(0, 4).map((group, i) => `${group.badge}${group.total + extras[i]!.length}`);
  if (handoffs) counts.push(`H${handoffs}`);
  const title = `Pi Projects · ${project ?? "All projects"}`;
  const hot = groups.slice(0, 4).flatMap((group, i) => [
    ...group.rows.map((row) => `${group.badge} ${row.title}${row.unreadHandoffs ? ` H${row.unreadHandoffs}` : ""}${!project && row.project ? ` · ${row.project}` : ""}`),
    ...extras[i]!.map((task) => `${group.badge} ${task.title}${!project ? ` · ${task.project}` : ""} · task`),
  ]);
  const main = [title, counts.join("  "), ...(hot.length ? hot : ["No work needs attention."])];
  const limit = Math.max(1, height);
  return limit < 4 ? main.slice(0, limit) : [...main.slice(0, limit - 1), "/projects · b blockers · r results"];
}

/** Keep the selected chat if it moves; otherwise use the nearest visible slot. */
export function boardSelection(rows: readonly { id: string }[], selected: string | undefined, previousIndex: number) {
  return rows.some((row) => row.id === selected) ? selected
    : rows[Math.min(Math.max(0, previousIndex), rows.length - 1)]?.id;
}
