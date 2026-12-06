import type { Chat } from "@rwjblue/pi-projects-worker/registry";

export function pendingReports(rows: readonly Chat[], coordinator: string, receipts: readonly string[]) {
  const seen = new Set(receipts);
  return rows
    .filter((r) => r.parent === coordinator && r.reportId && r.reportState && !seen.has(r.reportId))
    .slice(0, 8)
    .map((r) => ({ chat: r.id, title: r.title, state: r.reportState!, note: r.reportNote, report: r.reportId! }));
}
