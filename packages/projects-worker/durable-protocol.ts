import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { Expected, WorkerView } from "./protocol-types.ts";

export const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const canonical = (value: unknown) => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]])) : v);
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export function workspace(cwd: string) {
  const st = statSync(cwd, { bigint: true });
  if (!st.isDirectory() || realpathSync.native(cwd) !== cwd) throw new Error("Use a canonical existing worker checkout.");
  return { dev: String(st.dev), ino: String(st.ino) };
}
export function text(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.isWellFormed() || !value.trim() || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t]/g, ""))) {
    throw new Error(`Use 1–${limit} characters of plain text.`);
  }
  return value;
}
export function expect(view: Pick<WorkerView, "rev" | "run" | "question" | "decisionHash">): Expected {
  return { rev: view.rev, run: view.run, ...(view.question ? {
    question: view.question.id, questionRevision: view.question.revision, decisionHash: view.decisionHash,
  } : {}) };
}
