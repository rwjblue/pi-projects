import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openRegistry } from "@rwjblue/pi-projects-worker/registry";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function findProjectsBinary() {
  if (process.env.PROJECTS_BIN && existsSync(process.env.PROJECTS_BIN)) {
    return process.env.PROJECTS_BIN;
  }
  const exe = process.platform === "win32" ? "projects.exe" : "projects";
  for (const profile of ["debug", "release"]) {
    const candidate = join(repoRoot, "target", profile, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

test("Node and Rust projects binary share the exact PRD2 SQLite database and current.md digest", (t) => {
  const bin = findProjectsBinary();
  if (!bin) {
    t.skip("projects binary not built yet (run cargo build --bin projects)");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "pi-projects-rust-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, "state");
  const repoDir = join(root, "repo");
  mkdirSync(join(repoDir, ".jj", "repo"), { recursive: true });
  writeFileSync(join(repoDir, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");

  const dbFile = join(stateDir, "durable-board.sqlite");
  const owner = "owner-node-1";
  const coordId = "coord-node-1";
  const alivePids = new Set([process.pid]);

  // 1. Node creates the PRD2 database, project, settings, task, run, parked idea, and library doc
  const store = openRegistry({ file: dbFile, alive: (pid) => alivePids.has(pid) });
  try {
    store.claim({
      id: coordId,
      owner,
      pid: process.pid,
      cwd: repoDir,
      path: join(root, "coord.jsonl"),
      title: "Parity Coordinator",
    });
    store.attach("ft891-dsp", coordId, true);
    store.loop.setSettings(coordId, owner, { autonomy: "personal-autoland" });
    const t1 = store.work.saveTask(coordId, owner, {
      title: "Node seeded task",
      outcome: "Verify Node -> Rust -> Node round-trip",
      status: "in-flight",
      nextAction: "Run Rust CLI",
    });
    assert.equal(t1.label, "FD-1");

    store.loop.saveRun(coordId, owner, {
      runId: "run-node-1",
      task: "FD-1",
      lane: "fast",
      status: "completed",
      prUrl: "https://github.com/rwjblue/pi-projects/pull/101",
    });
    store.loop.park(coordId, owner, { title: "Node parked idea", note: "Keep across runtimes" });
    store.work.saveEntry(coordId, owner, {
      title: "Node Design Doc",
      kind: "design",
      task: "FD-1",
      body: "# Node Design\nShared via PRD2 SQLite.",
    });
  } finally {
    store.close();
  }

  // 2. Rust binary reads the exact same DB, verifies data, and writes new records
  const runRust = (args) =>
    JSON.parse(
      execFileSync(bin, ["--dir", stateDir, "--cwd", repoDir, "--json", ...args], {
        encoding: "utf8",
      }),
    );

  const profile = runRust(["profile", "show", "--project", "ft891-dsp"]);
  assert.equal(profile.autonomy.effective, "personal-autoland");
  assert.equal(profile.autonomy.clamped, false);

  const rustTasks = runRust(["task", "list", "--project", "ft891-dsp"]);
  assert.equal(rustTasks.length, 1);
  assert.equal(rustTasks[0].label, "FD-1");

  const t2 = runRust([
    "task",
    "add",
    "--project",
    "ft891-dsp",
    "--title",
    "Rust added task",
    "--outcome",
    "Visible to Node reader",
    "--status",
    "planned",
  ]);
  assert.equal(t2.label, "FD-2");

  const r2 = runRust([
    "run",
    "record",
    "--project",
    "ft891-dsp",
    "--run-id",
    "run-rust-2",
    "--task",
    "FD-1",
    "--lane",
    "heavy",
    "--status",
    "failed",
    "--note",
    "Simulated second attempt",
  ]);
  assert.equal(r2.run.task, "FD-1");
  assert.equal(r2.timeoutMs, 45 * 60_000);

  const brief = runRust([
    "run",
    "brief",
    "--project",
    "ft891-dsp",
    "--task",
    "FD-1",
    "--lane",
    "fast",
  ]);
  assert.equal(brief.attemptCount, 2);
  assert.equal(brief.timeoutMs, 15 * 60_000);
  assert.match(brief.churnWarning, /Churn alert: task FD-1 already has 2 recorded delegated runs/);

  runRust(["park", "add", "--project", "ft891-dsp", "Rust parked idea"]);
  const synced = runRust(["digest", "ft891-dsp"]);
  const md = readFileSync(synced.path, "utf8");
  assert.match(md, /FD-1 — Node seeded task/);
  assert.match(md, /FD-2 — Rust added task/);
  assert.match(md, /Node parked idea/);
  assert.match(md, /Rust parked idea/);

  // 3. Node reopens the exact same DB and reads back every Rust mutation
  const reopened = openRegistry({ file: dbFile, readOnly: true });
  try {
    const allTasks = reopened.work.tasks("ft891-dsp");
    assert.deepEqual(
      allTasks.map((t) => t.label).sort(),
      ["FD-1", "FD-2"],
    );
    assert.equal(reopened.loop.countRuns("ft891-dsp", "FD-1"), 2);
    const parked = reopened.loop.listParked("ft891-dsp").items;
    assert.equal(parked.length, 2);
    assert.ok(parked.some((p) => p.title === "Rust parked idea"));
    const docs = reopened.work.libraryIndex("ft891-dsp");
    assert.equal(docs.length, 1);
    assert.equal(docs[0].title, "Node Design Doc");
  } finally {
    reopened.close();
  }
});
