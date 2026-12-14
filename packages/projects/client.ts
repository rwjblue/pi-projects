import { execFile, execFileSync, type ExecFileException } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, win32 } from "node:path";
import {
  line,
  type AutonomyProfile,
  type Chat,
  type ClaimCoordinatorResult,
  type CurrentMarkdownSync,
  type DelegationBrief,
  type EffectiveAutonomy,
  type Entry,
  type EntryDraft,
  type EntryInfo,
  type Handoff,
  type HandoffPage,
  type HandoffPreview,
  type HandoffRequest,
  type LanePreset,
  type ParkedIdea,
  type ParkedPage,
  type ParkedState,
  type Project,
  type ProjectRun,
  type ProjectSettings,
  type ReportState,
  type RunCursor,
  type RunPage,
  type RunState,
  type Snapshot,
  type State,
  type Task,
  type TaskDraft,
  type TaskEvent,
  type Visibility,
} from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export function cliBinary(): string {
  const bin = process.env.PROJECTS_BIN;
  if (!bin) return "projects";
  if (!isAbsolute(bin)) throw new Error("PROJECTS_BIN must be an absolute path");
  return bin;
}

export function defaultFile(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const pathImpl = platform === "win32" ? win32 : posix;
  const override = env.PI_PROJECTS_DIR || env.PROJECTS_DIR;
  if (override) {
    if (!pathImpl.isAbsolute(override)) {
      throw new Error("PI_PROJECTS_DIR must be an absolute path.");
    }
    return pathImpl.join(override, "durable-board.sqlite");
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA && pathImpl.isAbsolute(env.LOCALAPPDATA)
      ? env.LOCALAPPDATA
      : pathImpl.join(home, "AppData", "Local");
    return pathImpl.join(base, "pi-projects-durable", "durable-board.sqlite");
  }
  const base = platform === "linux" && env.XDG_STATE_HOME && pathImpl.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : pathImpl.join(home, ".local", "state");
  return pathImpl.join(base, "pi-projects-durable", "durable-board.sqlite");
}

function formatCliError(error: unknown, stderr?: string): Error {
  const err = error as ExecFileException | null;
  if (err?.code === "ENOENT") {
    return new Error("Install projects or set PROJECTS_BIN.", { cause: error });
  }
  const errStderr: unknown = (error as { stderr?: unknown } | null)?.stderr;
  const rawStderr = typeof stderr === "string"
    ? stderr
    : typeof errStderr === "string"
      ? errStderr
      : Buffer.isBuffer(errStderr)
        ? errStderr.toString("utf8")
        : "";
  const firstLine = rawStderr.trim().replace(/^Error:\s*/i, "");
  const message = line(firstLine || err?.message || String(error), 500);
  return new Error(message || "projects CLI command failed.", { cause: error });
}

export function projectsExec<T = unknown>(
  args: string[],
  options: {
    file?: string | undefined;
    cwd?: string | undefined;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
    input?: string | undefined;
  } = {},
): Promise<T> {
  const argv = [
    ...(options.file ? ["--db", options.file] : []),
    ...(options.cwd ? ["--cwd", options.cwd] : []),
    ...args,
  ];
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const child = execFile(
      cliBinary(),
      argv,
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (options.signal?.aborted) {
          reject(options.signal.reason);
          return;
        }
        if (error) {
          reject(formatCliError(error, stderr));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          reject(new Error("projects did not return valid JSON."));
        }
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });
}

export function projectsExecSync<T = unknown>(
  args: string[],
  options: {
    file?: string | undefined;
    cwd?: string | undefined;
    timeoutMs?: number | undefined;
    input?: string | undefined;
  } = {},
): T {
  const argv = [
    ...(options.file ? ["--db", options.file] : []),
    ...(options.cwd ? ["--cwd", options.cwd] : []),
    ...args,
  ];
  try {
    const stdout = execFileSync(cliBinary(), argv, {
      encoding: "utf8",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      input: options.input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      return JSON.parse(stdout) as T;
    } catch {
      throw new Error("projects did not return valid JSON.");
    }
  } catch (error) {
    throw formatCliError(error);
  }
}

/**
 * Compute a sub-millisecond fingerprint of the SQLite database + WAL + SHM files
 * without spawning a subprocess or importing `node:sqlite`. Detects any peer
 * transaction (including same-millisecond commits) via SQLite's file change counter
 * (bytes 24..28), WAL size + tail checksum, and SHM WAL-index header (bytes 0..48).
 */
export function dbFingerprint(file: string): string {
  const statAndSlice = (path: string, offset: number, len: number, fromEnd = false): string => {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return "-";
    }
    try {
      const st = fstatSync(fd, { bigint: true });
      const size = Number(st.size);
      const pos = fromEnd ? Math.max(0, size - len) : offset;
      const toRead = Math.min(len, Math.max(0, size - pos));
      if (toRead === 0) return `${st.size}:${st.mtimeNs}:`;
      const buf = Buffer.allocUnsafe(toRead);
      const n = readSync(fd, buf, 0, toRead, pos);
      return `${st.size}:${st.mtimeNs}:${buf.subarray(0, n).toString("hex")}`;
    } finally {
      closeSync(fd);
    }
  };
  return [
    statAndSlice(file, 24, 4),
    statAndSlice(`${file}-wal`, 0, 32, true),
  ].join("|");
}

export function upgradeRegistry(backup: string, file = defaultFile()): void {
  projectsExecSync(["--json", "upgrade", "--offline", "--backup", backup], { file });
}

export interface OpenRegistryOptions {
  file?: string | undefined;
  existing?: boolean | undefined;
  readOnly?: boolean | undefined;
}

export interface Registry {
  readonly file: string;
  close(): void;
  get(id: string): Chat | undefined;
  list(project?: string): Chat[];
  owns(id: string, owner: string): boolean;
  isRetiredChat(id: string): boolean;
  hasLeftProject(id: string, project: string): boolean;
  project(name: string): Project | undefined;
  claim(spec: {
    id: string;
    owner: string;
    path: string;
    cwd: string;
    pid: number;
    title: string;
    block?: string | null | undefined;
    launch?: string | null | undefined;
  }): boolean;
  heartbeat(id: string, owner: string): void;
  release(id: string, owner: string): void;
  rename(id: string, owner: string, title: string): void;
  activity(id: string, owner: string, state: State): void;
  prompt(id: string, owner: string, note: string | null): void;
  report(id: string, owner: string, state: ReportState | null, note?: string): string | null;
  seen(id: string, updated: number, receipt?: string | null, project?: string): boolean;
  beginOpen(id: string, ticket: string, coordinator?: { project: string; rotation?: boolean }): boolean;
  cancelOpen(id: string, ticket: string): void;
  createProject(name: string, chat: { id: string; path: string; cwd: string; title: string }): void;
  attach(name: string, id: string, create?: boolean): void;
  detach(id: string): void;
  claimCoordinator(name: string, id: string): ClaimCoordinatorResult;
  closeProject(id: string, owner: string): string;
  reopenProject(name: string): boolean;
  stageCoordinatorRotation(
    project: string,
    previousId: string,
    owner: string,
    next: { id: string; path: string; cwd: string; title: string },
  ): string;
  stagedCoordinatorRotation(id: string, ticket: string): { project: string; previousId: string } | undefined;
  renewCoordinatorLaunch(project: string, id: string, ticket: string): boolean;
  cancelCoordinatorRotation(id: string, ticket: string): boolean | undefined;
  unreadProjectHandoffs(id: string, project: string): number;
  playbook(project: string, cwd: string, alertsConsumer?: string): {
    project: string;
    autonomy: EffectiveAutonomy;
    currentPath: string;
    playbook: string;
  };
  readonly work: {
    projects(): Project[];
    snapshot(project?: string, visibility?: Visibility): Snapshot;
    tasks(project?: string): Task[];
    task(id: string, project: string): Task;
    saveTask(chat: string, owner: string, spec: TaskDraft): Task;
    reorderTask(chat: string, owner: string, id: string, expected: number, rank: number, direction: -1 | 1): boolean;
    linkChat(chat: string, owner: string, taskId: string, targetChat: string, expected: number): void;
    history(id: string, project: string): TaskEvent[];
    libraryIndex(project?: string): EntryInfo[];
    entry(id: string, project: string, revision?: number): Entry;
    revisions(id: string, project: string): EntryInfo[];
    saveEntry(chat: string, owner: string, spec: EntryDraft): Entry;
    entryStatus(
      chat: string,
      owner: string,
      id: string,
      status: "accepted" | "superseded",
      revision: number,
      replaces?: { id: string; revision: number },
    ): Entry;
    home(project: string): { key: string; session: string | null };
    knownHome(project: string): string | null;
    rememberHome(project: string, key: string, session: string): void;
    forgetHome(project: string, key: string, session: string): void;
    takeLayout(chat: string, pid: number): string;
    releaseLayout(chat: string, key: string): void;
  };
  readonly loop: {
    settings(project: string): ProjectSettings;
    setSettings(
      chat: string,
      owner: string,
      spec: { autonomy?: AutonomyProfile | undefined; repoCwd?: string | null | undefined },
    ): { settings: ProjectSettings; autonomy: EffectiveAutonomy };
    effectiveAutonomy(project: string, cwd: string, extraCwd?: string): EffectiveAutonomy;
    prepareBrief(
      project: string,
      cwd: string,
      options?: {
        lane?: LanePreset | undefined;
        workspace?: string | null | undefined;
        task?: string | null | undefined;
        lockName?: string | null | undefined;
      },
    ): DelegationBrief;
    saveRun(
      chat: string,
      owner: string,
      spec: {
        runId: string;
        task?: string | null | undefined;
        agent?: string | null | undefined;
        lane?: LanePreset | undefined;
        workspace?: string | null | undefined;
        prUrl?: string | null | undefined;
        status?: RunState | undefined;
        note?: string | null | undefined;
      },
    ): ProjectRun;
    listRuns(project: string, includeAll?: boolean, task?: string, before?: RunCursor): RunPage;
    countRuns(project: string, task: string): number;
    park(chat: string, owner: string, spec: { title: string; note?: string | null | undefined }): ParkedIdea;
    listParked(project: string, includeAll?: boolean, page?: number): ParkedPage;
    updateParked(
      chat: string,
      owner: string,
      id: string,
      spec: { status?: ParkedState | undefined; title?: string | undefined; note?: string | null | undefined },
    ): ParkedIdea;
    currentMarkdownPath(project: string): string;
    syncCurrentMarkdown(project: string, cwd: string): CurrentMarkdownSync;
    renderCurrentMarkdown(project: string, cwd?: string): string;
    currentMarkdownSnapshot(project: string): { path: string; content: string; updatedAt: number } | undefined;
  };
  readonly handoffs: {
    preview(spec: HandoffRequest): HandoffPreview;
    send(spec: HandoffRequest, expectedRecipient?: string): Handoff;
    pending(id: string, owner: string, seen: string[]): Handoff[];
    page(id: string, owner: string, sent: boolean, before?: number | null): HandoffPage;
    markRead(id: string, owner: string, handoffId: string): boolean;
  };
}

function createRegistryClient(file: string, readOnly: boolean): Registry {
  let closed = false;
  let lastDigest:
    | {
        project: string;
        stamp: string;
        snapshot: { path: string; content: string; updatedAt: number };
      }
    | undefined;
  let cachedPlaybook:
    | {
        key: string;
        stamp: string;
        value: { project: string; autonomy: EffectiveAutonomy; currentPath: string; playbook: string };
      }
    | undefined;

  const ensureOpen = () => {
    if (closed) throw new Error("Registry handle is closed.");
  };

  const op = <T>(name: string, params: Record<string, unknown> = {}, cwd?: string): T => {
    ensureOpen();
    const wasFresh = Boolean(lastDigest && lastDigest.stamp === dbFingerprint(file));
    const res = projectsExecSync<T>(["pi-op"], {
      file,
      cwd,
      input: JSON.stringify({ op: name, readOnly, ...params }),
    });
    if (wasFresh && lastDigest) {
      lastDigest.stamp = dbFingerprint(file);
    }
    return res;
  };

  const refreshDigestCache = (project: string, synced: CurrentMarkdownSync) => {
    lastDigest = {
      project,
      stamp: dbFingerprint(file),
      snapshot: { path: synced.path, content: synced.content, updatedAt: synced.updatedAt },
    };
  };

  const refreshDigestAfterMutation = (chatId: string) => {
    if (!lastDigest) return;
    const chat = op<Chat | null>("get", { id: chatId });
    if (chat?.project === lastDigest.project) {
      const synced = op<CurrentMarkdownSync>("syncCurrentMarkdown", { project: chat.project, cwd: chat.cwd });
      refreshDigestCache(chat.project, synced);
    }
  };

  const registry: Registry = {
    file,
    close() {
      closed = true;
      lastDigest = undefined;
      cachedPlaybook = undefined;
    },
    get(id) {
      return op<Chat | null>("get", { id }) ?? undefined;
    },
    list(project) {
      return op<Chat[]>("list", project !== undefined ? { project } : {});
    },
    owns(id, owner) {
      return op<boolean>("owns", { id, owner });
    },
    isRetiredChat(id) {
      return op<boolean>("isRetiredChat", { id });
    },
    hasLeftProject(id, project) {
      return op<boolean>("hasLeftProject", { id, project });
    },
    project(name) {
      return op<Project | null>("project", { name }) ?? undefined;
    },
    claim(spec) {
      return op<boolean>("claim", spec);
    },
    heartbeat(id, owner) {
      op("heartbeat", { id, owner });
    },
    release(id, owner) {
      op("release", { id, owner });
    },
    rename(id, owner, title) {
      op("rename", { id, owner, title });
    },
    activity(id, owner, state) {
      op("activity", { id, owner, state });
    },
    prompt(id, owner, note) {
      op("prompt", { id, owner, note });
    },
    report(id, owner, state, note) {
      return op<string | null>("report", { id, owner, state, ...(note !== undefined ? { note } : {}) });
    },
    seen(id, updated, receipt, project) {
      return op<boolean>("seen", {
        id,
        updated,
        ...(receipt !== undefined ? { receipt } : {}),
        ...(project !== undefined ? { project } : {}),
      });
    },
    beginOpen(id, ticket, coordinator) {
      return op<boolean>("beginOpen", { id, ticket, ...(coordinator !== undefined ? { coordinator } : {}) });
    },
    cancelOpen(id, ticket) {
      op("cancelOpen", { id, ticket });
    },
    createProject(name, chat) {
      op("createProject", { name, chat });
    },
    attach(name, id, create = false) {
      op("attach", { name, id, create });
    },
    detach(id) {
      op("detach", { id });
    },
    claimCoordinator(name, id) {
      return op<ClaimCoordinatorResult>("claimCoordinator", { name, id });
    },
    closeProject(id, owner) {
      return op<string>("closeProject", { id, owner });
    },
    reopenProject(name) {
      return op<boolean>("reopenProject", { name });
    },
    stageCoordinatorRotation(project, previousId, owner, next) {
      return op<string>("stageCoordinatorRotation", { project, previousId, owner, next });
    },
    stagedCoordinatorRotation(id, ticket) {
      return op<{ project: string; previousId: string } | null>("stagedCoordinatorRotation", { id, ticket }) ?? undefined;
    },
    renewCoordinatorLaunch(project, id, ticket) {
      return op<boolean>("renewCoordinatorLaunch", { project, id, ticket });
    },
    cancelCoordinatorRotation(id, ticket) {
      return op<boolean | null>("cancelCoordinatorRotation", { id, ticket }) ?? undefined;
    },
    unreadProjectHandoffs(id, project) {
      return op<number>("unreadProjectHandoffs", { id, project });
    },
    playbook(project, cwd, alertsConsumer) {
      ensureOpen();
      const key = `${project}\0${cwd}\0${alertsConsumer ?? ""}`;
      const stamp = dbFingerprint(file);
      if (cachedPlaybook && cachedPlaybook.key === key && cachedPlaybook.stamp === stamp) {
        return cachedPlaybook.value;
      }
      const value = projectsExecSync<{
        project: string;
        autonomy: EffectiveAutonomy;
        currentPath: string;
        playbook: string;
      }>(
        [
          "--json",
          "playbook",
          "--project",
          project,
          ...(alertsConsumer ? ["--alerts-consumer", alertsConsumer] : []),
        ],
        { file, cwd },
      );
      cachedPlaybook = { key, stamp, value };
      return value;
    },
    work: {
      projects() {
        return op<Project[]>("projects");
      },
      snapshot(project, visibility = "all") {
        ensureOpen();
        return projectsExecSync<Snapshot>(
          [
            "--json",
            "snapshot",
            "--visibility",
            visibility,
            ...(project ? ["--project", project] : []),
          ],
          { file },
        );
      },
      tasks(project) {
        return op<Task[]>("tasks", project !== undefined ? { project } : {});
      },
      task(id, project) {
        return op<Task>("task", { id, project });
      },
      saveTask(chat, owner, spec) {
        const saved = op<Task>("saveTask", { chat, owner, spec });
        refreshDigestAfterMutation(chat);
        return saved;
      },
      reorderTask(chat, owner, id, expected, rank, direction) {
        const moved = op<boolean>("reorderTask", { chat, owner, id, expected, rank, direction });
        refreshDigestAfterMutation(chat);
        return moved;
      },
      linkChat(chat, owner, taskId, targetChat, expected) {
        op("linkChat", { chat, owner, taskId, targetChat, expected });
      },
      history(id, project) {
        return op<TaskEvent[]>("history", { id, project });
      },
      libraryIndex(project) {
        return op<EntryInfo[]>("libraryIndex", project !== undefined ? { project } : {});
      },
      entry(id, project, revision) {
        return op<Entry>("entry", { id, project, ...(revision !== undefined ? { revision } : {}) });
      },
      revisions(id, project) {
        return op<EntryInfo[]>("revisions", { id, project });
      },
      saveEntry(chat, owner, spec) {
        return op<Entry>("saveEntry", { chat, owner, spec });
      },
      entryStatus(chat, owner, id, status, revision, replaces) {
        return op<Entry>("entryStatus", {
          chat,
          owner,
          id,
          status,
          revision,
          ...(replaces !== undefined ? { replaces } : {}),
        });
      },
      home(project) {
        return op<{ key: string; session: string | null }>("home", { project });
      },
      knownHome(project) {
        return op<string | null>("knownHome", { project });
      },
      rememberHome(project, key, session) {
        op("rememberHome", { project, key, session });
      },
      forgetHome(project, key, session) {
        op("forgetHome", { project, key, session });
      },
      takeLayout(chat, pid) {
        return op<string>("takeLayout", { chat, pid });
      },
      releaseLayout(chat, key) {
        op("releaseLayout", { chat, key });
      },
    },
    loop: {
      settings(project) {
        return op<ProjectSettings>("settings", { project });
      },
      setSettings(chat, owner, spec) {
        const res = op<{ settings: ProjectSettings; autonomy: EffectiveAutonomy }>("setSettings", {
          chat,
          owner,
          ...(spec.autonomy !== undefined ? { autonomy: spec.autonomy } : {}),
          ...(spec.repoCwd !== undefined ? { repoCwd: spec.repoCwd } : {}),
        });
        refreshDigestAfterMutation(chat);
        return res;
      },
      effectiveAutonomy(project, cwd, extraCwd) {
        return op<EffectiveAutonomy>(
          "effectiveAutonomy",
          { project, cwd, ...(extraCwd ? { extraCwds: [extraCwd] } : {}) },
          cwd,
        );
      },
      prepareBrief(project, cwd, options = {}) {
        return op<DelegationBrief>(
          "prepareBrief",
          {
            project,
            cwd,
            ...(options.lane ? { lane: options.lane } : {}),
            ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
            ...(options.task !== undefined ? { task: options.task } : {}),
            ...(options.lockName !== undefined ? { lockName: options.lockName } : {}),
          },
          cwd,
        );
      },
      saveRun(chat, owner, spec) {
        const saved = op<ProjectRun>("saveRun", { chat, owner, spec });
        refreshDigestAfterMutation(chat);
        return saved;
      },
      listRuns(project, includeAll = false, task, before) {
        return op<RunPage>("listRuns", {
          project,
          includeAll,
          ...(task !== undefined ? { task } : {}),
          ...(before !== undefined ? { before } : {}),
        });
      },
      countRuns(project, task) {
        return op<number>("countRuns", { project, task });
      },
      park(chat, owner, spec) {
        const saved = op<ParkedIdea>("park", {
          chat,
          owner,
          title: spec.title,
          ...(spec.note !== undefined ? { note: spec.note } : {}),
        });
        refreshDigestAfterMutation(chat);
        return saved;
      },
      listParked(project, includeAll = false, page = 1) {
        return op<ParkedPage>("listParked", { project, includeAll, page });
      },
      updateParked(chat, owner, id, spec) {
        const saved = op<ParkedIdea>("updateParked", {
          chat,
          owner,
          id,
          ...(spec.status !== undefined ? { status: spec.status } : {}),
          ...(spec.title !== undefined ? { title: spec.title } : {}),
          ...(spec.note !== undefined ? { note: spec.note } : {}),
        });
        refreshDigestAfterMutation(chat);
        return saved;
      },
      currentMarkdownPath(project) {
        return join(dirname(file), "projects", project, "current.md");
      },
      syncCurrentMarkdown(project, cwd) {
        const synced = op<CurrentMarkdownSync>("syncCurrentMarkdown", { project, cwd }, cwd);
        refreshDigestCache(project, synced);
        return synced;
      },
      renderCurrentMarkdown(project, cwd) {
        return op<string>("renderCurrentMarkdown", { project, ...(cwd ? { cwd } : {}) }, cwd);
      },
      currentMarkdownSnapshot(project) {
        ensureOpen();
        if (lastDigest?.project !== project) return undefined;
        // Zero subprocess, <1ms check: verify no peer committed to SQLite since our digest.
        if (lastDigest.stamp !== dbFingerprint(file)) {
          lastDigest = undefined;
          return undefined;
        }
        return lastDigest.snapshot;
      },
    },
    handoffs: {
      preview(spec) {
        return op<HandoffPreview>("handoffPreview", spec);
      },
      send(spec, expectedRecipient) {
        return op<Handoff>("handoffSend", {
          ...spec,
          ...(expectedRecipient !== undefined ? { expectedRecipient } : {}),
        });
      },
      pending(id, owner, seen) {
        return op<Handoff[]>("handoffPending", { id, owner, seen });
      },
      page(id, owner, sent, before) {
        return op<HandoffPage>("handoffPage", {
          id,
          owner,
          sent,
          ...(before != null ? { before } : {}),
        });
      },
      markRead(id, owner, handoffId) {
        return op<boolean>("handoffMarkRead", { id, owner, handoffId });
      },
    },
  };

  return registry;
}

export function openRegistry(options: OpenRegistryOptions = {}): Registry {
  const file = options.file ?? defaultFile();
  const readOnly = Boolean(options.readOnly);
  const existing = Boolean(options.existing);
  const init = projectsExecSync<{ file: string }>(["pi-op"], {
    file,
    input: JSON.stringify({ op: "openInit", readOnly, existing }),
  });
  return createRegistryClient(init.file, readOnly);
}

export function readRegistry(file = defaultFile()): Registry | undefined {
  if (!existsSync(file)) return undefined;
  const check = projectsExecSync<{ exists: boolean; file: string }>(["pi-op"], {
    file,
    input: JSON.stringify({ op: "openIfExists" }),
  });
  if (!check.exists) return undefined;
  return createRegistryClient(check.file, true);
}

export function projectSnapshot(store: Registry, project?: string, visibility: Visibility = "all"): Snapshot {
  return store.work.snapshot(project, visibility);
}
