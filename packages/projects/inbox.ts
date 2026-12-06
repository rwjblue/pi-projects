import type { Registry } from "@rwjblue/pi-projects-worker/registry";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handoffHeader } from "./inbox-view.ts";

export const inboxType = "pi-project-inbox";

export function humanInbox(store: Registry, id: string, owner: string, ctx: ExtensionContext) {
  const seen = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom_message" || entry.customType !== inboxType) continue;
    const handoffs = (entry.details as { handoffs?: unknown[] } | undefined)?.handoffs;
    if (Array.isArray(handoffs)) for (const receipt of handoffs) {
      if (typeof receipt === "string") seen.add(receipt);
    }
  }
  const handoffs = store.handoffs.pending(id, owner, [...seen])
    .map(({ id, senderTitle, senderProject, note, replyTo }) => ({ id, from: senderTitle, project: senderProject, note, replyTo }));
  if (handoffs.length) return { message: {
    customType: inboxType, content: handoffHeader + JSON.stringify(handoffs, null, 2),
    details: { handoffs: handoffs.map(h => h.id) }, display: true,
  } };
}
