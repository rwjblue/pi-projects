import { closeSync, existsSync, openSync, readSync } from "node:fs";
import type { Chat } from "@rwjblue/pi-projects-worker/registry";

export function savedTranscript(path: string | null | undefined, exists = existsSync) {
  if (!path || !exists(path)) throw new Error("This chat has no saved transcript. Start a Pi conversation first.");
  return path;
}

// Pi can initialize an empty explicit --session path. Check the header without
// opening it in Pi, so recovery never treats another chat (or an empty file) as this one.
export function chatTranscript(chat: Pick<Chat, "path" | "id">) {
  const path = savedTranscript(chat.path);
  const fd = openSync(path, "r");
  let header: { type?: unknown; id?: unknown } | undefined;
  try {
    const buffer = Buffer.alloc(16 * 1024);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, size).split("\n", 1)[0];
    try { header = JSON.parse(firstLine!); } catch { /* Reject an invalid header below. */ }
  } finally { closeSync(fd); }
  if (header?.type !== "session" || header.id !== chat.id) {
    throw new Error("The saved transcript does not match this chat. Restore the original transcript before retrying.");
  }
  return path;
}

export function resumePath({ chat, idle, exists = existsSync }: { chat: Chat; idle: boolean; exists?: typeof existsSync }) {
  if (chat.attached) throw new Error("This chat is already open in another terminal.");
  if (chat.mode === "read-only") throw new Error("Open this read-only worker from Rex to retain its tool restrictions.");
  if (!idle) throw new Error("Wait for the current turn to finish before switching chats.");
  return savedTranscript(chat.path, exists);
}
