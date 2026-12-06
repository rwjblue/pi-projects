import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import type { Authorization, Expected, ResearchGrant, ResearchInput, ResearchTarget, WorkerRequest, WorkerResponses, WorkerView } from "./protocol-types.ts";

export type {
  Authorization, CommandKind, CommandReceipt, ResearchGrant, ResearchTarget, WorkerCommand,
  WorkerMode, WorkerRequest, WorkerView, Workspace,
} from "./protocol-types.ts";

export const POLICY = "projects-local-v1";
export const VERSION = 1;
export const REVIEW_VERSION = 1;
export const RESEARCH_VERSION = 1;
export const RESEARCH_POLICY = "projects-research-v1";

// The grant contains captured text, never a path the script can resolve. Bind
// the actual text, not a description of material that might change later.
export function researchGrant(inputs: unknown) {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 4) throw new Error("Choose one to four research inputs.");
  const ids = new Set<string>();
  const captured = (inputs as Partial<ResearchInput>[]).map(input => {
    if (!input || Object.keys(input).sort().join(",") !== "id,text" || typeof input.id !== "string" ||
        !/^[a-z][a-z0-9_-]{0,31}$/.test(input.id) || ids.has(input.id)) throw new Error("Name each research input with a distinct short ID, not a path.");
    ids.add(input.id);
    return Object.freeze({ id: input.id, text: text(input.text, 4096) });
  });
  if (Buffer.byteLength(canonical(captured)) > 12288) throw new Error("Research inputs exceed the total byte limit.");
  return Object.freeze({ version: RESEARCH_VERSION, inputs: Object.freeze(captured) });
}

export function validateResearch(grant: Partial<ResearchGrant> | null | undefined) {
  const normalized = researchGrant(grant?.inputs);
  if (canonical(normalized) !== canonical(grant)) throw new Error("Unknown or changed research grant.");
  return normalized;
}

// These are the model and base URL shown in the consent card. A provider
// still owns its requests; this does not pin a resolved IP or credential.
export function researchTarget({ provider, id, api, baseUrl }: ResearchTarget) {
  const url = new URL(text(baseUrl, 512));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Research needs a plain HTTP(S) model base URL without credentials, query, or fragment.");
  }
  return Object.freeze({ provider: text(provider, 128), id: text(id, 160), api: text(api, 128), baseUrl });
}

export const effectTools = Object.freeze(["bash", "edit", "write"]);
export function validateAuthorization(authorization: Authorization) {
  if (!authorization || !["reviewed", "full"].includes(authorization.mode) ||
    !Array.isArray(authorization.tools) || !authorization.tools.length ||
    new Set(authorization.tools).size !== authorization.tools.length ||
    !authorization.tools.every(name => effectTools.includes(name))) throw new Error("Invalid worker authorization.");
  if (authorization.mode === "reviewed") text(authorization.instructions, 1500);
  else if (authorization.instructions !== undefined) throw new Error("Full access does not use review instructions.");
  return authorization;
}
export const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
export const canonical = (value: unknown) => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]])) : v);
export const exactArguments = (value: unknown) => JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu, char =>
  [...char.matchAll(/[^]/g)].map(([unit]) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export function workspace(cwd: string) {
  const st = statSync(cwd, { bigint: true });
  if (!st.isDirectory() || realpathSync(cwd) !== cwd) throw new Error("Use a canonical existing worker checkout.");
  return { dev: String(st.dev), ino: String(st.ino) };
}
export function text(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.isWellFormed() || !value.trim() || value.length > limit || /[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t]/g, ""))) {
    throw new Error(`Use 1–${limit} characters of plain text.`);
  }
  return value;
}
export const socketPath = (file: string) => join(dirname(file), "worker-host.sock");
export function expect(view: Pick<WorkerView, "rev" | "run" | "question" | "decisionHash">): Expected {
  return { rev: view.rev, run: view.run, ...(view.question ? {
    question: view.question.id, questionRevision: view.question.revision, decisionHash: view.decisionHash,
  } : {}) };
}

// One request/reply per socket. A failure to receive the reply is not a
// failed admission. Callers retain the command ID and query its receipt.
export function workerRequest<Request extends WorkerRequest>(file: string, message: Request, timeout = 5000): Promise<WorkerResponses[Request["op"]]> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath(file));
    const chunks: Buffer[] = [];
    let length = 0;
    sock.on("connect", () => sock.write(JSON.stringify({ v: VERSION, ...message }) + "\n"));
    sock.on("error", reject);
    sock.on("close", () => reject(new Error("Worker host disconnected; delivery is unconfirmed.")));
    sock.setTimeout(timeout, () => sock.destroy(new Error("Worker host timed out; delivery is unconfirmed.")));
    sock.on("data", chunk => {
      length += chunk.length;
      if (length > 16 * 1024 * 1024) return sock.destroy(new Error("Worker reply exceeded the bound."));
      chunks.push(chunk);
      if (chunk.at(-1) !== 10) return;
      try {
        const response = JSON.parse(Buffer.concat(chunks).toString()) as
          { ok: true; value: WorkerResponses[Request["op"]] } | { ok: false; error: string };
        if (response.ok) resolve(response.value);
        else reject(new Error(response.error));
      } catch (err) { reject(err); }
      sock.destroy();
    });
  });
}
