import { randomUUID } from "node:crypto";
import type { ChatRow, RegistryServices } from "./registry.ts";

export const handoffSchema = `
  CREATE TABLE IF NOT EXISTS handoffs (
    id TEXT PRIMARY KEY, sender TEXT NOT NULL REFERENCES chats(id), sender_project TEXT, sender_title TEXT NOT NULL,
    recipient TEXT NOT NULL REFERENCES chats(id), recipient_project TEXT, recipient_title TEXT NOT NULL,
    note TEXT NOT NULL, reply_to TEXT REFERENCES handoffs(id), sent_at INTEGER NOT NULL, read_at INTEGER,
    request TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS handoff_inbox ON handoffs(recipient);
  CREATE INDEX IF NOT EXISTS handoff_sent ON handoffs(sender);
  CREATE INDEX IF NOT EXISTS handoff_unread ON handoffs(recipient) WHERE read_at IS NULL;
`;

export const handoffLimit = 1500;
export function handoffText(text: string | null | undefined) {
  const note = (text ?? "").replace(/\r\n?/g, "\n").split("\n")
    .map((part) => part.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n").trim();
  if (!note) throw new Error("Write a handoff message.");
  if (note.length > handoffLimit) throw new Error(`Keep the handoff to ${handoffLimit} characters.`);
  return note;
}

export type Handoff = {
  id: string; sender: string; senderProject: string | null; senderTitle: string;
  recipient: string; recipientProject: string | null; recipientTitle: string;
  note: string; replyTo: string | null; sentAt: number; read: boolean;
};
export type HandoffRequest = { sender: string; owner: string; project?: string; replyTo?: string; note: string; key?: string };
type HandoffRow = {
  id: string; sender: string; sender_project: string | null; sender_title: string;
  recipient: string; recipient_project: string | null; recipient_title: string;
  note: string; reply_to: string | null; sent_at: number; read_at: number | null;
};
function message(row: HandoffRow): Handoff {
  return {
    id: row.id, sender: row.sender, senderProject: row.sender_project, senderTitle: row.sender_title,
    recipient: row.recipient, recipientProject: row.recipient_project, recipientTitle: row.recipient_title,
    note: row.note, replyTo: row.reply_to, sentAt: row.sent_at, read: row.read_at !== null,
  };
}

export function createHandoffs({ statement, tx, row, project, now, launchPending }:
  Pick<RegistryServices, "statement" | "tx" | "row" | "project" | "now"> & { launchPending: (chat: ChatRow) => boolean }) {
  function owned(id: string, owner: string) {
    const chat = row(id);
    if (!chat || chat.owner !== owner) throw new Error("This attachment no longer owns the chat.");
    return chat;
  }

  function resolve(spec: HandoffRequest) {
    const sender = owned(spec.sender, spec.owner);
    if (Boolean(spec.project) === Boolean(spec.replyTo)) throw new Error("Choose either a project or an incoming handoff to reply to.");
    const note = handoffText(spec.note);
    let original: HandoffRow | undefined;
    let recipient;
    if (spec.replyTo) {
      const prefix = spec.replyTo.toLowerCase();
      if (!/^[a-f0-9-]{8,36}$/.test(prefix)) throw new Error("Use the handoff ID shown in the inbox.");
      const replies = statement<HandoffRow>("SELECT * FROM handoffs WHERE recipient=? AND substr(id, 1, ?) = ? LIMIT 2")
        .all(sender.id, prefix.length, prefix);
      if (replies.length !== 1) throw new Error("No single incoming handoff matches that ID.");
      original = replies[0];
      recipient = row(original!.sender);
    } else {
      const destination = project(spec.project!);
      if (!destination) throw new Error(`No project named ${spec.project}.`);
      recipient = row(destination.coordinator);
      if (recipient && recipient.heartbeat === null && launchPending(recipient)) {
        throw new Error("The destination coordinator has an unconfirmed launch. Retry after the coordinator opens.");
      }
    }
    if (!recipient) throw new Error("The destination chat is no longer registered.");
    if (recipient.project && project(recipient.project)?.archivedAt != null) {
      throw new Error("The destination project is archived.");
    }
    if (recipient.id === sender.id) throw new Error("You can't send a handoff to the same chat.");
    return { sender, recipient, replyTo: original?.id ?? null, note };
  }

  return {
    preview(spec: HandoffRequest) {
      const { recipient, note } = resolve(spec);
      return { recipient: recipient.id, label: recipient.project ? `${recipient.project} / ${recipient.title}` : recipient.title, note };
    },

    send(spec: HandoffRequest, expectedRecipient?: string): Handoff {
      return tx(() => {
        const { sender, recipient, replyTo, note } = resolve(spec);
        if (expectedRecipient && recipient.id !== expectedRecipient) throw new Error("The destination changed. Confirm a new handoff.");
        const request = spec.key ? JSON.stringify([sender.id, spec.key]) : null;
        const previous = request && statement<HandoffRow>("SELECT * FROM handoffs WHERE request=?").get(request);
        if (previous) {
          if (previous.recipient !== recipient.id || previous.reply_to !== replyTo || previous.note !== note) {
            throw new Error("This tool call already sent a different handoff.");
          }
          return message(previous);
        }

        const id = randomUUID();
        statement(`INSERT INTO handoffs
          (id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, request)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, sender.id, sender.project, sender.title, recipient.id, recipient.project, recipient.title, note, replyTo, now(), request);
        return message(statement<HandoffRow>("SELECT * FROM handoffs WHERE id=?").get(id)!);
      });
    },

    page(id: string, owner: string, sent = false, before: number | null = null) {
      owned(id, owner);
      const limit = 30;
      const column = sent ? "sender" : "recipient";
      const rows = before === null
        ? statement<HandoffRow & { rowid: number }>(`SELECT rowid, * FROM handoffs WHERE ${column}=? ORDER BY rowid DESC LIMIT ?`).all(id, limit + 1)
        : statement<HandoffRow & { rowid: number }>(`SELECT rowid, * FROM handoffs WHERE ${column}=? AND rowid<? ORDER BY rowid DESC LIMIT ?`).all(id, before, limit + 1);
      return { rows: rows.slice(0, limit).map(message), older: rows.length > limit ? rows[limit - 1]!.rowid : null };
    },

    pending(id: string, owner: string, receipts: string[]): Handoff[] {
      owned(id, owner);
      return statement<HandoffRow>(`SELECT * FROM handoffs WHERE recipient=? AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY rowid LIMIT 8`).all(id, JSON.stringify(receipts)).map(message);
    },

    markRead(id: string, owner: string, handoffId: string) {
      return statement(`UPDATE handoffs SET read_at=? WHERE id=? AND recipient=? AND read_at IS NULL
        AND EXISTS (SELECT 1 FROM chats WHERE id=? AND owner=?)`)
        .run(now(), handoffId, id, id, owner).changes === 1;
    },
  };
}
