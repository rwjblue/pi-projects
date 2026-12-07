export const stateLabels = {
  "needs-you": "Needs you", interrupted: "Interrupted", ready: "Ready to read",
  working: "Working", queued: "Queued", idle: "Quiet", done: "Done",
};

export type BoardState = keyof typeof stateLabels;
type Groupable = { state: string; title: string; project: string | null; note: string | null; cwd: string; unreadHandoffs?: number };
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

/** Keep the selected chat if it moves; otherwise use the nearest visible slot. */
export function boardSelection(rows: readonly { id: string }[], selected: string | undefined, previousIndex: number) {
  return rows.some((row) => row.id === selected) ? selected
    : rows[Math.min(Math.max(0, previousIndex), rows.length - 1)]?.id;
}
