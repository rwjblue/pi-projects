import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RegistryServices } from "./registry.ts";
import {
  isAutonomyProfile,
  lanePresets,
  parseAutonomyProfile,
  resolveEffectiveAutonomy,
  type AutonomyProfile,
  type EffectiveAutonomy,
  type LanePreset,
} from "./autonomy.ts";
import type { createWork, Task } from "./work.ts";

const activeRun = "status IN ('running','waiting','blocked')";
const settledRunWithPR = `pr_url IS NOT NULL AND NOT (${activeRun})`;

export const loopSchema = `
  CREATE TABLE IF NOT EXISTS project_settings (
    project TEXT PRIMARY KEY REFERENCES projects(name),
    autonomy TEXT NOT NULL DEFAULT 'work-pr',
    repo_cwd TEXT,
    updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_runs (
    run_id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects(name),
    task TEXT,
    agent TEXT,
    lane TEXT NOT NULL DEFAULT 'fast',
    workspace TEXT,
    pr_url TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    note TEXT,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_history_by_project ON project_runs(project, updated, run_id);
  CREATE INDEX IF NOT EXISTS active_runs_by_project ON project_runs(project, updated, run_id) WHERE ${activeRun};
  CREATE INDEX IF NOT EXISTS settled_run_prs_by_project ON project_runs(project, updated, run_id)
    WHERE ${settledRunWithPR};
  CREATE TABLE IF NOT EXISTS project_parked (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects(name),
    title TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parked_by_project ON project_parked(project, status, updated);
  CREATE TRIGGER IF NOT EXISTS project_runs_guard_task_done BEFORE UPDATE OF status ON project_tasks
    WHEN OLD.status <> 'done' AND NEW.status = 'done' AND EXISTS (
      SELECT 1 FROM project_runs WHERE project=OLD.project AND ${activeRun}
        AND task IN (OLD.id, (SELECT label FROM task_cards WHERE task=OLD.id))
    )
    BEGIN SELECT RAISE(ABORT, 'Settle the task''s delegated runs before closing it.'); END;
  CREATE TRIGGER IF NOT EXISTS project_runs_guard_archive BEFORE INSERT ON archived_projects
    WHEN EXISTS (SELECT 1 FROM project_runs WHERE project=NEW.project AND ${activeRun})
    BEGIN SELECT RAISE(ABORT, 'Settle the project''s delegated runs before closing it.'); END;
`;

export const runStates = ["running", "waiting", "blocked", "completed", "failed", "cancelled"] as const;
export type RunState = typeof runStates[number];

export const parkedStates = ["open", "promoted", "dismissed"] as const;
export type ParkedState = typeof parkedStates[number];

export interface ProjectSettings {
  project: string;
  autonomy: AutonomyProfile;
  repoCwd: string | null;
  updated: number | null;
}

export interface ProjectRun {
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
}

export interface ParkedIdea {
  id: string;
  project: string;
  title: string;
  note: string | null;
  status: ParkedState;
  created: number;
  updated: number;
}

type SettingsRow = { project: string; autonomy: string; repo_cwd: string | null; updated: number };
type RunRow = {
  run_id: string; project: string; task: string | null; agent: string | null; lane: string;
  workspace: string | null; pr_url: string | null; status: string; note: string | null; updated: number;
};
type ParkedRow = {
  id: string; project: string; title: string; note: string | null; status: string; created: number; updated: number;
};

function cleanLine(value: string | null | undefined, max: number): string {
  const normalized = (value ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const chars = [...normalized];
  if (chars.length <= max) return normalized;
  if (max <= 4) return chars.slice(0, max).join("");
  const slice = chars.slice(0, max - 1).join("");
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(max * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function tableExists(statement: RegistryServices["statement"], name: string): boolean {
  return Boolean(statement("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function currentMarkdownPath(registryDir: string, projectName: string): string {
  return join(registryDir, "projects", projectName, "current.md");
}

export function createLoopState({
  statement,
  tx,
  row,
  project,
  now,
  alive,
  registryDir,
  digestTasks,
  dataVersion,
  resolveTask,
  readOnly,
}: RegistryServices & {
  registryDir: string;
  digestTasks: ReturnType<typeof createWork>["digestTasks"];
  dataVersion: () => number;
  resolveTask: (ref: string, scope: string) => Task;
  readOnly: boolean;
}) {
  let lastDigest: { project: string; version: number; snapshot: { path?: string; content: string; updatedAt: number } } | undefined;

  function requireCoordinator(chat: string, attachment: string) {
    const self = row(chat);
    const record = self?.project && project(self.project);
    if (!self?.project || !record || self.owner !== attachment || !alive(self.pid!) || record.coordinator !== chat) {
      throw new Error("Only the project's attached coordinator can change its coordinator-loop records.");
    }
    if (record.archivedAt !== null) throw new Error("Reopen the archived project first.");
    return self as typeof self & { project: string };
  }

  function settings(projectName: string): ProjectSettings {
    if (!tableExists(statement, "project_settings")) {
      return { project: projectName, autonomy: "work-pr", repoCwd: null, updated: null };
    }
    const found = statement<SettingsRow>(
      "SELECT project, autonomy, repo_cwd, updated FROM project_settings WHERE project=?",
    ).get(projectName);
    if (!found) return { project: projectName, autonomy: "work-pr", repoCwd: null, updated: null };
    return {
      project: found.project,
      autonomy: isAutonomyProfile(found.autonomy) ? found.autonomy : "work-pr",
      repoCwd: found.repo_cwd,
      updated: found.updated,
    };
  }

  function effectiveAutonomy(projectName: string, actualCwd?: string, workerCwd?: string): EffectiveAutonomy {
    const s = settings(projectName);
    const cwd = actualCwd ?? s.repoCwd ?? process.cwd();
    return resolveEffectiveAutonomy(s.autonomy, cwd, ...(s.repoCwd ? [s.repoCwd] : []), ...(workerCwd ? [workerCwd] : []));
  }

  function listRuns(projectName: string, includeAll = false, taskRef?: string, before?: Pick<ProjectRun, "updated" | "runId">):
    { items: ProjectRun[]; nextBefore?: Pick<ProjectRun, "updated" | "runId"> } {
    if (!tableExists(statement, "project_runs")) return { items: [] };
    const task = taskRef ? resolveTask(taskRef, projectName) : undefined;
    const rows = statement<RunRow>(
      `SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated
       FROM project_runs WHERE project=? ${includeAll ? "" : `AND ${activeRun}`} ${task ? "AND task IN (?, ?)" : ""}
       ${before ? "AND (updated,run_id) < (?,?)" : ""} ORDER BY updated DESC,run_id DESC LIMIT 31`,
    ).all(projectName, ...(task ? [task.id, task.label] : []), ...(before ? [before.updated, before.runId] : []));
    const items = rows.slice(0, 30).map((r): ProjectRun => ({
      runId: r.run_id,
      project: r.project,
      task: r.task,
      agent: r.agent,
      lane: (lanePresets as readonly string[]).includes(r.lane) ? (r.lane as LanePreset) : "fast",
      workspace: r.workspace,
      prUrl: r.pr_url,
      status: (runStates as readonly string[]).includes(r.status) ? (r.status as RunState) : "running",
      note: r.note,
      updated: r.updated,
    }));
    const last = rows.length > 30 ? items.at(-1)! : undefined;
    return { items, ...(last ? { nextBefore: { updated: last.updated, runId: last.runId } } : {}) };
  }

  function countRuns(projectName: string, taskRef: string): number {
    if (!tableExists(statement, "project_runs")) return 0;
    const task = resolveTask(taskRef, projectName);
    const row = statement<{ count: number }>(
      "SELECT COUNT(*) AS count FROM project_runs WHERE project=? AND task IN (?, ?)",
    ).get(projectName, task.id, task.label);
    return row?.count ?? 0;
  }

  function listParked(projectName: string, includeAll = false, page = 1): { items: ParkedIdea[]; nextPage?: number } {
    const limit = 30, offset = (page - 1) * limit;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) throw new Error("Choose a valid parked inbox page number.");
    if (!tableExists(statement, "project_parked")) return { items: [] };
    const rows = statement<ParkedRow>(
      `SELECT id, project, title, note, status, created, updated
       FROM project_parked WHERE project=? ${includeAll ? "" : "AND status='open'"}
       ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?`,
    ).all(projectName, limit + 1, offset);
    const items = rows.slice(0, limit).map((r): ParkedIdea => ({
      id: r.id,
      project: r.project,
      title: r.title,
      note: r.note,
      status: (parkedStates as readonly string[]).includes(r.status) ? (r.status as ParkedState) : "open",
      created: r.created,
      updated: r.updated,
    }));
    return { items, ...(rows.length > limit ? { nextPage: page + 1 } : {}) };
  }

  function renderCurrentMarkdown(projectName: string, fallbackCwd?: string): string {
    const s = settings(projectName);
    const auth = effectiveAutonomy(projectName, fallbackCwd);
    const { active, planned, done } = digestTasks(projectName);
    const maxRuns = 8, maxParked = 6, maxSettledPRs = 4;
    const runs = listRuns(projectName).items;
    const parked = listParked(projectName).items;
    const settledPRs = tableExists(statement, "project_runs") ? statement<{ run_id: string; pr_url: string }>(
      `SELECT run_id, pr_url FROM project_runs WHERE project=? AND ${settledRunWithPR}
       ORDER BY updated DESC, run_id DESC LIMIT ?`,
    ).all(projectName, maxSettledPRs + 1) : [];

    const lines: string[] = [
      `# Project: ${projectName}`,
      `- Profile: \`${auth.effective}\`${auth.clamped ? ` (clamped from \`${auth.requested}\` by ceiling \`${auth.ceiling}\`)` : ` (ceiling: \`${auth.ceiling}\`)`}`,
      `- Project PR alerts inbox: \`project:${projectName}\``,
      ...(s.repoCwd ? [`- Additional repo ceiling: \`${cleanLine(s.repoCwd, 130)}\``] : []),
      `- Updated: ${new Date(now()).toISOString()}`,
    ];

    // Separate budgets keep a busy active lane from hiding the planned queue.
    function section(title: string, entries: string[], limit: number, more: boolean) {
      if (!entries.length) return;
      lines.push("", `## ${title}`);
      let remaining = limit - title.length - 5;
      const omission = (index: number) => more ? "- … more" : `- … ${entries.length - index} more`;
      for (const [index, entry] of entries.entries()) {
        const reserve = more || index < entries.length - 1 ? omission(index + 1).length + 1 : 0;
        if (entry.length + 1 + reserve > remaining) {
          lines.push(omission(index));
          return;
        }
        lines.push(entry);
        remaining -= entry.length + 1;
      }
      if (more) lines.push(omission(entries.length));
    }

    section("Active & Blocked Tasks", active.items.map(t => {
      const blocker = t.blocker ? ` [BLOCKED: ${cleanLine(t.blocker, 100)}]` : "";
      return `- ${t.label} (${t.status}) ${cleanLine(t.title, 90)} — next: ${cleanLine(t.nextAction, 110)}${blocker}`;
    }), 1180, active.more);
    section("Active Runs & PRs", runs.slice(0, maxRuns).map(r => {
      const parts = [r.runId, r.status, r.lane];
      if (r.task) parts.push(`task=${r.task}`);
      if (r.prUrl) parts.push(r.prUrl);
      if (r.note) parts.push(cleanLine(r.note, 90));
      return `- ${parts.join(" · ")}`;
    }), 750, runs.length > maxRuns);
    section("PRs from Settled Runs", settledPRs.slice(0, maxSettledPRs).map(r => `- ${r.run_id} · ${r.pr_url}`), 460, settledPRs.length > maxSettledPRs);
    section("Planned Queue", planned.items.map(t => `- ${t.label}: ${cleanLine(t.title, 100)}`), 940, planned.more);
    section("Parked Ideas (Inbox)", parked.slice(0, maxParked).map(p =>
      `- [${p.id.slice(0, 6)}] ${cleanLine(p.title, 100)}${p.note ? ` — ${cleanLine(p.note, 90)}` : ""}`), 400, parked.length > maxParked);
    section("Recently Completed", done.items.map(t => `- ${t.label}: ${cleanLine(t.title, 85)}`), 450, done.more);

    return lines.join("\n") + "\n";
  }

  function syncCurrentMarkdown(projectName: string, fallbackCwd?: string): { path: string; content: string; saved: boolean } {
    lastDigest = undefined;
    // Capture before rendering so a peer commit during the reads also makes
    // the replacement snapshot ineligible for compaction.
    const version = dataVersion();
    const path = currentMarkdownPath(registryDir, projectName);
    const content = renderCurrentMarkdown(projectName, fallbackCwd);
    if (readOnly) return { path, content, saved: false };
    const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    let saved = false;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
      saved = true;
    } catch {
      // Non-fatal: SQLite remains canonical.
      try { rmSync(tmp, { force: true }); } catch { /* Directory may not be writable. */ }
    }
    lastDigest = { project: projectName, version, snapshot: { ...(saved ? { path } : {}), content, updatedAt: now() } };
    return { path, content, saved };
  }

  return {
    settings,
    effectiveAutonomy,
    listRuns,
    countRuns,
    hasActiveRuns: (scope: string) => Boolean(statement(`SELECT 1 FROM project_runs WHERE project=? AND ${activeRun} LIMIT 1`).get(scope)),
    listParked,
    currentMarkdownPath: (projectName: string) => currentMarkdownPath(registryDir, projectName),
    renderCurrentMarkdown,
    syncCurrentMarkdown,
    currentMarkdownSnapshot(name: string) {
      if (lastDigest?.project !== name) return;
      // Never re-render or read the Markdown file from the compaction hook.
      if (lastDigest.version !== dataVersion()) {
        lastDigest = undefined;
        return;
      }
      return lastDigest.snapshot;
    },
    setSettings(chat: string, attachment: string, spec: { autonomy?: AutonomyProfile | undefined; repoCwd?: string | null | undefined }) {
      const self = tx(() => {
        const self = requireCoordinator(chat, attachment);
        const current = settings(self.project);
        const autonomy = spec.autonomy !== undefined ? parseAutonomyProfile(spec.autonomy) : current.autonomy;
        const repoCwd = spec.repoCwd !== undefined ? spec.repoCwd : current.repoCwd;
        statement(`INSERT INTO project_settings(project, autonomy, repo_cwd, updated)
          VALUES(?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET
            autonomy=excluded.autonomy, repo_cwd=excluded.repo_cwd, updated=excluded.updated`)
          .run(self.project, autonomy, repoCwd, now());
        return self;
      });
      syncCurrentMarkdown(self.project, self.cwd);
      return { settings: settings(self.project), autonomy: effectiveAutonomy(self.project, self.cwd) };
    },

    park(chat: string, attachment: string, spec: { title: string; note?: string | null | undefined }): ParkedIdea {
      const title = cleanLine(spec.title, 180);
      if (!title) throw new Error("Provide a short title for the parked idea.");
      const note = spec.note ? cleanLine(spec.note, 1000) : null;
      const id = randomUUID();
      const { self, ts } = tx(() => {
        const self = requireCoordinator(chat, attachment);
        const ts = now();
        statement("INSERT INTO project_parked(id, project, title, note, status, created, updated) VALUES(?,?,?,?,'open',?,?)")
          .run(id, self.project, title, note, ts, ts);
        return { self, ts };
      });
      syncCurrentMarkdown(self.project, self.cwd);
      return { id, project: self.project, title, note, status: "open", created: ts, updated: ts };
    },

    updateParked(
      chat: string,
      attachment: string,
      idPrefix: string,
      spec: { status?: ParkedState | undefined; title?: string | undefined; note?: string | null | undefined },
    ): ParkedIdea {
      const cleanPrefix = idPrefix.trim().toLowerCase();
      if (!/^[a-f0-9-]{4,36}$/.test(cleanPrefix)) throw new Error("Provide a valid parked idea ID prefix.");
      const { idea, cwd } = tx(() => {
        const self = requireCoordinator(chat, attachment);
        const matches = statement<ParkedRow>(
          "SELECT id, project, title, note, status, created, updated FROM project_parked WHERE project=? AND substr(id,1,?)=? LIMIT 2",
        ).all(self.project, cleanPrefix.length, cleanPrefix);
        if (matches.length !== 1) throw new Error("No single parked idea matches that ID in this project.");
        const target = matches[0]!;
        if (spec.status !== undefined && !parkedStates.includes(spec.status)) throw new Error("Invalid parked status.");
        const status = spec.status ?? (target.status as ParkedState);
        const title = spec.title !== undefined ? cleanLine(spec.title, 180) : target.title;
        if (!title) throw new Error("Parked title cannot be empty.");
        const note = spec.note !== undefined ? (spec.note ? cleanLine(spec.note, 1000) : null) : target.note;
        const ts = now();
        statement("UPDATE project_parked SET title=?, note=?, status=?, updated=? WHERE id=?")
          .run(title, note, status, ts, target.id);
        const idea = { id: target.id, project: self.project, title, note, status, created: target.created, updated: ts };
        return { idea, cwd: self.cwd };
      });
      syncCurrentMarkdown(idea.project, cwd);
      return idea;
    },

    saveRun(
      chat: string,
      attachment: string,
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
    ): ProjectRun {
      const { run, cwd } = tx(() => {
        const self = requireCoordinator(chat, attachment);
        const runId = cleanLine(spec.runId, 120);
        if (!runId) throw new Error("runId is required.");
        const existing = statement<RunRow>(
          "SELECT run_id, project, task, agent, lane, workspace, pr_url, status, note, updated FROM project_runs WHERE run_id=?",
        ).get(runId);
        if (existing && existing.project !== self.project) {
          throw new Error("That runId already belongs to another project.");
        }
        const lane: LanePreset = spec.lane ?? (existing?.lane as LanePreset | undefined) ?? "fast";
        if (!(lanePresets as readonly string[]).includes(lane)) throw new Error("lane must be 'fast' or 'heavy'.");
        const status: RunState = spec.status ?? (existing?.status as RunState | undefined) ?? "running";
        if (!(runStates as readonly string[]).includes(status)) throw new Error(`status must be one of: ${runStates.join(", ")}.`);
        let task = spec.task !== undefined ? (spec.task ? cleanLine(spec.task, 64) : null) : (existing?.task ?? null);
        if (task) {
          const matched = resolveTask(task, self.project);
          if (matched.status === "done" && ["running", "waiting", "blocked"].includes(status)) {
            throw new Error("Reopen the task before recording an active delegated run.");
          }
          task = matched.label;
        }
        const agent = spec.agent !== undefined ? (spec.agent ? cleanLine(spec.agent, 120) : null) : (existing?.agent ?? null);
        if (spec.workspace && /[\p{Cc}\p{Cf}]/u.test(spec.workspace)) throw new Error("Use a workspace path without control characters.");
        const workspace = spec.workspace === undefined ? (existing?.workspace ?? null)
          : spec.workspace ? resolve(self.cwd, spec.workspace) : null;
        const prUrl = spec.prUrl !== undefined ? (spec.prUrl ? cleanLine(spec.prUrl, 300) : null) : (existing?.pr_url ?? null);
        const note = spec.note !== undefined ? (spec.note ? cleanLine(spec.note, 500) : null) : (existing?.note ?? null);
        const ts = now();
        statement(`INSERT INTO project_runs(run_id, project, task, agent, lane, workspace, pr_url, status, note, updated)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET
            task=excluded.task, agent=excluded.agent, lane=excluded.lane, workspace=excluded.workspace,
            pr_url=excluded.pr_url, status=excluded.status, note=excluded.note, updated=excluded.updated`)
          .run(runId, self.project, task, agent, lane, workspace, prUrl, status, note, ts);
        const run = { runId, project: self.project, task, agent, lane, workspace, prUrl, status, note, updated: ts };
        return { run, cwd: self.cwd };
      });
      syncCurrentMarkdown(run.project, cwd);
      return run;
    },
  };
}
