import type { Chat, InboxUpdate, Registry } from "@rwjblue/pi-projects-worker/registry";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handoffHeader, reportHeader } from "./inbox-view.ts";

export const inboxType = "pi-project-inbox";
const limit = 8;

export function branchReceipts(ctx: ExtensionContext) {
  const reports = new Set<string>(), handoffs = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom_message" || entry.customType !== inboxType) continue;
    const details = entry.details as { reports?: string[]; handoffs?: string[] } | undefined;
    if (Array.isArray(details?.reports)) for (const id of details.reports) {
      if (typeof id === "string") reports.add(id);
    }
    if (Array.isArray(details?.handoffs)) for (const id of details.handoffs) {
      if (typeof id === "string") handoffs.add(id);
    }
  }
  return { reports: [...reports], handoffs: [...handoffs] };
}

type Report = Pick<InboxUpdate, "report" | "chat" | "title" | "state"> & { note: string | null };
type Addressed = { id: string; from: string; project: string | null; note: string; replyTo: string | null };

export function inboxMessage(reports: readonly Report[], handoffs: readonly Addressed[] = []) {
  if (!reports.length && !handoffs.length) return;
  return { message: {
    customType: inboxType,
    content: [
      ...(reports.length ? [reportHeader + JSON.stringify(reports, null, 2)] : []),
      ...(handoffs.length ? [handoffHeader + JSON.stringify(handoffs, null, 2)] : []),
    ].join("\n\n"),
    details: { reports: reports.map(r => r.report), handoffs: handoffs.map(h => h.id) },
    display: handoffs.length > 0,
  } };
}

export function humanInbox(store: Registry, id: string, owner: string, ctx: ExtensionContext, project?: string) {
  const seen = branchReceipts(ctx);
  const reports: Report[] = [];
  if (project) {
    reports.push(...(store.inbox?.read(id, owner, seen.reports) ?? []));
    const delivered = new Set([...seen.reports, ...reports.map(r => r.report)]);
    if (reports.length < limit) reports.push(...store.durable.reports(id, [...delivered], limit - reports.length)
      .filter(r => !delivered.has(r.report)).slice(0, limit - reports.length));
    if (reports.length < limit) reports.push(...pendingReports(store.list(project).filter(r => !r.durable), id, [...delivered])
      .slice(0, limit - reports.length));
  }
  const handoffs = store.handoffs.pending(id, owner, seen.handoffs)
    .map(({ id, senderTitle, senderProject, note, replyTo }) => ({ id, from: senderTitle, project: senderProject, note, replyTo }));
  return inboxMessage(reports, handoffs);
}

export function pendingReports(rows: readonly Chat[], coordinator: string, receipts: readonly string[]) {
  const seen = new Set(receipts);
  return rows
    .filter((r) => r.parent === coordinator && r.reportId && r.reportState && !seen.has(r.reportId))
    .slice(0, limit)
    .map((r) => ({ chat: r.id, title: r.title, state: r.reportState!, note: r.reportNote, report: r.reportId! }));
}
