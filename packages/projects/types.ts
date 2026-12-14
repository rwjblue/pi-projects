export const taskStates = ["planned", "in-flight", "blocked", "done"] as const;
export type TaskStatus = typeof taskStates[number];

export const entryKinds = ["summary", "position", "design", "report"] as const;
export type EntryKind = typeof entryKinds[number];

export const artifactFormats = ["markdown", "text", "html"] as const;
export type ArtifactFormat = typeof artifactFormats[number];

export const autonomyProfiles = [
  "research-only",
  "work-pr",
  "personal-autoland",
  "personal-direct",
] as const;
export type AutonomyProfile = typeof autonomyProfiles[number];

export const lanePresets = ["fast", "heavy"] as const;
export type LanePreset = typeof lanePresets[number];

export const LANE_TIMEOUT_MS: Record<LanePreset, number> = {
  fast: 15 * 60_000,
  heavy: 45 * 60_000,
};

export const runStates = ["running", "waiting", "blocked", "completed", "failed", "stopped"] as const;
export type RunState = typeof runStates[number];

export const parkedStates = ["open", "promoted", "dismissed"] as const;
export type ParkedState = typeof parkedStates[number];

export const lockNamePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
export const handoffLimit = 1500;

export type State = "needs-you" | "interrupted" | "ready" | "working" | "queued" | "idle" | "done";
export type ReportState = "needs-you" | "ready" | "done";
export type Visibility = "active" | "archived" | "all";

export type Project = {
  name: string;
  coordinator: string;
  archivedAt: number | null;
};

export type Chat = {
  id: string;
  title: string;
  cwd: string;
  path: string | null;
  project: string | null;
  parent: string | null;
  task: string | null;
  mode: string | null;
  state: State;
  live: boolean;
  attached: boolean;
  block: string | null;
  note: string | null;
  updated: number;
  reportId: string | null;
  reportState: ReportState | null;
  reportNote: string | null;
  unreadHandoffs: number;
};

export type Task = {
  id: string;
  project: string;
  title: string;
  outcome: string;
  status: TaskStatus;
  owner: string;
  nextAction: string;
  verification: string | null;
  updated: number;
  label: string;
  rank: number;
  blocker: string | null;
};

export type TaskEvent = {
  sequence: number;
  at: number;
  actor: string | null;
  kind: string;
  note: string;
  chat: string | null;
  document: string | null;
  revision: number | null;
  receipt: string | null;
};

export type EntryInfo = {
  id: string;
  project: string;
  task: string | null;
  title: string;
  kind: EntryKind;
  status: "draft" | "accepted" | "superseded" | "published";
  source: string | null;
  updated: number;
  revision: number;
  format: ArtifactFormat;
  actor: string | null;
};

export type Entry = EntryInfo & {
  body: string;
  fallback: string | null;
};

export type Snapshot = {
  projects: Project[];
  rows: Chat[];
  tasks: Task[];
  library: EntryInfo[];
};

type Draft<T> = { [K in keyof T]?: T[K] | undefined };

export type TaskDraft = Draft<Omit<Task, "project" | "updated" | "label" | "rank">> & {
  expected?: number | undefined;
  placement?: "top" | "bottom";
};

export type EntryDraft = Draft<Pick<Entry, "id" | "title" | "kind" | "body" | "task" | "source" | "format" | "fallback">>;

export type EffectiveAutonomy = {
  requested: AutonomyProfile;
  ceiling: AutonomyProfile;
  effective: AutonomyProfile;
  clamped: boolean;
  source: string;
};

export type ProjectSettings = {
  project: string;
  autonomy: AutonomyProfile;
  repoCwd: string | null;
  updated: number;
};

export type ProjectRun = {
  runId: string;
  project: string;
  task: string | null;
  agent: string | null;
  lane: LanePreset;
  workspace: string | null;
  prUrl: string | null;
  status: RunState;
  note: string | null;
  updated: number;
};

export type RunCursor = {
  updated: number;
  runId: string;
};

export type RunPage = {
  items: ProjectRun[];
  nextBefore?: RunCursor | null | undefined;
};

export type ParkedIdea = {
  id: string;
  project: string;
  title: string;
  note: string | null;
  status: ParkedState;
  created: number;
  updated: number;
};

export type ParkedPage = {
  items: ParkedIdea[];
  nextPage?: number | null | undefined;
};

export type CurrentMarkdownSync = {
  path: string;
  content: string;
  updatedAt: number;
  saved: boolean;
};

export type DelegationBrief = {
  project: string;
  autonomy: EffectiveAutonomy;
  lane: LanePreset;
  timeoutMs: number;
  preamble: string;
  prConsumer: string;
  attemptCount?: number | undefined;
  churnWarning?: string | undefined;
};

export type Handoff = {
  id: string;
  sender: string;
  senderProject: string | null;
  senderTitle: string;
  recipient: string;
  recipientProject: string | null;
  recipientTitle: string;
  note: string;
  replyTo: string | null;
  sentAt: number;
  read: boolean;
};

export type HandoffPreview = {
  recipient: string;
  label: string;
  note: string;
};

export type HandoffPage = {
  rows: Handoff[];
  older: number | null;
};

export type HandoffRequest = {
  sender: string;
  owner: string;
  project?: string | undefined;
  replyTo?: string | undefined;
  note: string;
  key?: string | undefined;
};

export type ClaimCoordinatorResult = {
  created: boolean;
  previousCoordinator: string | null;
  previousUnreadProjectHandoffs: number;
};

export type ManagedAssignmentView = {
  dir: string;
  launch: string;
  cwd: string;
  expires: number;
  preset: string;
  runs: Array<{
    id: string;
    title: string;
    tools: string[];
    state: string;
    reason: string | null;
    operation: { id: string; kind: string } | null;
    blocker: { note?: string; kind?: string } | null;
    report: { state?: string; note?: string } | null;
    brief: string;
  }>;
};

export function line(text: string | null | undefined, max = 300): string {
  return (text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function projectSlug(value: string | undefined): string {
  const name = (value ?? "").trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new Error("Project names use lowercase letters, numbers, and hyphens (1-64 chars).");
  }
  return name;
}

export function isAutonomyProfile(value: unknown): value is AutonomyProfile {
  return typeof value === "string" && (autonomyProfiles as readonly string[]).includes(value);
}

export function parseAutonomyProfile(value: unknown): AutonomyProfile {
  if (!isAutonomyProfile(value)) {
    throw new Error(`Autonomy profile must be one of: ${autonomyProfiles.join(", ")}.`);
  }
  return value;
}

export function entryFilename(entry: Pick<EntryInfo, "title" | "format">): string {
  const stem = entry.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "document";
  return `${stem}.${entry.format === "markdown" ? "md" : entry.format === "html" ? "html" : "txt"}`;
}

export function documentReference(entry: Pick<EntryInfo, "project" | "id" | "revision">): string {
  return `/projects open ${entry.project} --document ${entry.id}@${entry.revision}`;
}

const staticTags = new Set(
  "html head title body main article section header footer figure figcaption div span p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre code b strong i em s del ins small sub sup kbd samp var mark abbr cite q table caption thead tbody tfoot tr th td br hr details summary time".split(" "),
);

export function checkStaticHtml(body: string): void {
  for (const match of body.matchAll(/<([^<>]*)>|</g)) {
    const tag = match[1]?.trim();
    if (tag && /^!doctype html$/i.test(tag)) continue;
    const name = tag?.match(/^\/?([a-z][a-z0-9]*)\s*\/?$/i)?.[1];
    if (!name || !staticTags.has(name.toLowerCase())) {
      throw new Error(
        "Use static HTML with text and standard formatting tags only (no attributes, scripts, forms, or external assets). Escape literal '<' as &lt;.",
      );
    }
  }
}
