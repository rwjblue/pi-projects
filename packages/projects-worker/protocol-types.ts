import type { JsonObject, ModelRef, SubmissionId, TaskId } from "@earendil-works/pi-durable";
import type { MANAGED_POLICY, ManagedGrant } from "./managed-authority.ts";

export type Workspace = { dev: string; ino: string };
export type WorkerScope = {
  id: string; project: string; parent: string; task: string; cwd: string; workspace: Workspace;
  policy: typeof MANAGED_POLICY; managed: ManagedGrant;
};

export type Expected = { rev: number; run: string | null; question?: string; questionRevision?: number; decisionHash?: string | null };
type Payloads = {
  dispatch: { text: string; model: ModelRef; scopeHash: string };
  steer: { text: string };
  answer: { answer: string };
};
export type WorkerCommand<K extends keyof Payloads = keyof Payloads> = {
  [Kind in K]: { id: string; worker: string; kind: Kind; expected: Expected; data: Payloads[Kind] }
}[K];
export type CommandReceipt = {
  id: string; worker: string; kind: WorkerCommand["kind"]; hash: string;
  state: "applied" | "queued" | "expired"; run: string | null; text?: string;
};
export type Question = {
  id: string; revision: number; task: TaskId; run: string; kind: "question";
  args: JsonObject; deadline: number; decision: { command: string; answer: string } | null;
};
export type Handback = {
  id: string; state: "ready" | "done" | "clear"; note: string; run: string;
  submission: SubmissionId; createdAt: number;
};
export type WorkerView = {
  rev: number; run: string | null; question: Question | null; decisionHash: string | null;
  paused: boolean; steering: Pick<CommandReceipt, "id" | "state">[]; failure: string | null;
};
