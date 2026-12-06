import type { JsonObject, ModelRef, EntryRecord, LiveState, SubmissionId, TaskId } from "@earendil-works/pi-durable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { POLICY, RESEARCH_POLICY, RESEARCH_VERSION } from "./durable-protocol.ts";

export type Workspace = { dev: string; ino: string };
export type WorkerMode = "read-only" | "normal";
export type Authorization = { mode: "reviewed" | "full"; tools: readonly string[]; instructions?: string };
export type ResearchInput = { id: string; text: string };
export type ResearchGrant = { readonly version: typeof RESEARCH_VERSION; readonly inputs: readonly ResearchInput[] };
export type ResearchTarget = { provider: string; id: string; api: string; baseUrl: string };
export type WorkerScope = {
  id: string; project: string; parent: string; task: string; mode: WorkerMode; cwd: string;
  workspace: Workspace; policy: typeof POLICY | typeof RESEARCH_POLICY;
  authorization?: Authorization; research?: ResearchGrant; target?: ResearchTarget;
};

export type Expected = { rev: number; run: string | null; question?: string; questionRevision?: number; decisionHash?: string | null };
export type DispatchData = { text: string; model: ModelRef; thinkingLevel?: ModelThinkingLevel; scopeHash?: string };
type CommandPayloads = {
  dispatch: DispatchData;
  send: { text: string };
  steer: { text: string };
  "follow-up": { text: string };
  answer: { answer: string };
  decide: { allow: boolean; review?: string };
  stop: Record<string, never>;
  recover: { action: "resume" | "discard"; effect?: string };
};
export type CommandKind = keyof CommandPayloads;
export type WorkerCommand<K extends CommandKind = CommandKind> = {
  [Kind in K]: { id: string; worker: string; kind: Kind; expected: Expected; data: CommandPayloads[Kind] }
}[K];

export type CommandReceipt = {
  id: string; worker: string; kind: CommandKind; hash: string;
  state: "applied" | "queued" | "expired" | "accepted"; run: string | null; text?: string;
};
export type Question = {
  id: string; revision: number; task: TaskId; run: string; kind: "question" | "permission"; name: string;
  args: JsonObject; argsHash: string; scopeHash: string; policy: typeof POLICY; deadline: number; createdAt?: number;
  decision: ({ command: string } & ({ answer: string; allow?: never } | { allow: boolean; answer?: never })) | null;
};
export type Effect = { task: TaskId; question: string; name: string; run: string };
export type Handback = {
  id: string; state: "ready" | "done" | "clear"; note: string; run: string;
  // Absent on older handbacks; those still appear on the board.
  submission?: SubmissionId; createdAt?: number;
};
export type WorkerView = {
  rev: number; run: string | null; question: Question | null; decisionHash: string | null; effect: Effect | null;
  followUps: number; paused: boolean; stopping: boolean; handbacks: Handback[];
  receipts: Array<Pick<CommandReceipt, "id" | "kind" | "state">>;
  partial: NonNullable<LiveState["generation"]>["message"] | null;
  tools: NonNullable<LiveState["tools"]>; failure: NonNullable<LiveState["runFailure"]>["reason"] | null;
};
export type HostInfo = { ready: true; permissionReview: number; packageVersion: string; pid: number; research?: number };
export type WorkerRequest =
  | { op: "ping" }
  | { op: "apply"; id: string }
  | { op: "receipt"; worker: string; id: string }
  | { op: "inspect"; worker: string }
  | { op: "history"; worker: string; after: number };

export type WorkerResponses = {
  ping: HostInfo; apply: CommandReceipt; receipt: CommandReceipt | null; inspect: WorkerView;
  history: readonly EntryRecord[];
};
export type ReviewIntent = {
  worker: string; expected: Expected & { question: string }; taskRevision: number; deadline: number; scopeHash: string;
};
export type ReviewRequest = ReviewIntent & { model: ModelRef; brief: string; scope: WorkerScope; name: string; args: JsonObject };
export type ReviewVerdict = { decision: "allow" | "deny" | "escalate"; reason: string };
