import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRegistry } from "./client.ts";
import { registerCoordinator } from "./coordinator.ts";
import { LANE_TIMEOUT_MS } from "./types.ts";
import { ensureProjectsBin } from "./test/projects-bin.mjs";

ensureProjectsBin();

function makeTempDir(prefix = "pi-projects-loop-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function coordinatorFixture(t) {
  const dir = makeTempDir();
  const personal = join(dir, "personal");
  const work = join(dir, "work  checkout");
  for (const repo of [personal, work]) mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(personal, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");
  writeFileSync(join(work, "AGENTS.local.md"), "pi-autonomy-ceiling: research-only\n");
  const store = openRegistry({ file: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function register(id, cwd, project) {
    assert.equal(store.claim({ id, owner: id, pid: process.pid, cwd, path: join(dir, `${id}.jsonl`), title: id }), true);
    if (project) store.attach(project, id, true);
  }
  register("coord", personal, "release");
  return { store, register, personal, work, dir };
}

test("registry loop tracks settings, runs, parked ideas, current.md, and coordinator rotation", () => {
  const dir = makeTempDir();
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".jj", "repo"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");

  const store = openRegistry({ file: join(dir, "durable-board.sqlite") });
  try {
    const t1 = join(dir, "c1.jsonl");
    const t2 = join(dir, "c2.jsonl");
    writeFileSync(t1, "");
    writeFileSync(t2, "");

    assert.equal(store.claim({ id: "c1", owner: "o1", pid: process.pid, cwd: repo, path: t1, title: "Coord 1" }), true);
    store.attach("ft891-dsp", "c1", true);

    assert.equal(store.loop.effectiveAutonomy("ft891-dsp", repo).effective, "work-pr");

    const updated = store.loop.setSettings("c1", "o1", { autonomy: "personal-autoland", repoCwd: repo });
    assert.equal(updated.autonomy.effective, "personal-autoland");

    const task = store.work.saveTask("c1", "o1", {
      title: "Batch #67 istp-vectors",
      outcome: "Land CPU-verified istp-vectors PR",
      owner: "worker-67",
      nextAction: "Wait for CI + Codex",
      status: "in-flight",
    });
    const run = store.loop.saveRun("c1", "o1", {
      runId: "d46bc2c0-f468-4a66-abf4-c6d3a719f139",
      task: task.id,
      agent: "dsp-worker",
      lane: "heavy",
      workspace: "/tmp/ws-67",
      prUrl: "https://github.com/rwjblue/ft-891-firmware-study/pull/399",
      status: "running",
      note: "Ghidra core group passed cleanly across every verification trial in this batch",
    });
    assert.equal(run.lane, "heavy");
    assert.equal(run.task, task.label, "task UUID should normalize to short board label");

    const parked = store.loop.park("c1", "o1", {
      title: "Check 60m SWR scan later",
      note: "Mentioned during voice dump",
    });
    assert.equal(parked.status, "open");

    const mdPath = store.loop.currentMarkdownPath("ft891-dsp");
    assert.equal(existsSync(mdPath), true);
    const md = readFileSync(mdPath, "utf8");
    assert.match(md, /# Project: ft891-dsp/);
    assert.match(md, /Autonomy: `personal-autoland`/);
    assert.match(md, /Alerts inbox: `project:ft891-dsp`/);
    assert.match(md, /Batch #67 istp-vectors/);
    assert.match(md, /- \[running\] · heavy · d46bc2c0-f468-4a66-abf4-c6d3a719f139 · task=FD-1/);
    assert.match(md, /Check 60m SWR scan later/);

    const next = { id: "c2", cwd: repo, path: t2, title: "Coord 2" };
    assert.throws(() => store.stageCoordinatorRotation("ft891-dsp", "c1", "o1", next), /Settle the project's delegated runs before rotating/);
    store.loop.saveRun("c1", "o1", { runId: run.runId, status: "completed" });
    const launch = store.stageCoordinatorRotation("ft891-dsp", "c1", "o1", next);
    assert.equal(store.project("ft891-dsp").coordinator, "c1");
    assert.equal(store.claim({ ...next, owner: "o2", pid: process.pid, launch }), true);
    assert.match(store.loop.renderCurrentMarkdown("ft891-dsp"), /## PRs from Settled Runs\n[^\n]+https:\/\/github\.com\/rwjblue\/ft-891-firmware-study\/pull\/399/);
    assert.equal(store.project("ft891-dsp")?.coordinator, "c2");
    assert.equal(store.get("c1")?.project, "ft891-dsp", "old chats remain reachable");
    assert.equal(store.get("c2")?.project, "ft891-dsp");

    assert.equal(store.work.tasks("ft891-dsp").length, 1);
    assert.equal(store.loop.listRuns("ft891-dsp", true).items.length, 1);
    assert.equal(store.loop.listParked("ft891-dsp").items.length, 1);
    assert.equal(store.loop.settings("ft891-dsp").autonomy, "personal-autoland");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project_profile requires explicit confirmation and project_delegation checks the actual checkout", async t => {
  const { store, personal, work, register } = coordinatorFixture(t);
  let human = false, approved = false, id = "coord", approvals = 0;
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id, owner: id }), { human: () => human });
  const ctx = {
    cwd: personal,
    mode: "tui",
    ui: {
      confirm(title, message) {
        approvals++;
        assert.match(title, /release/);
        assert.match(message, /Profile: personal-autoland/);
        assert.ok(message.includes(personal));
        return approved;
      },
    },
  };
  const call = async (tool, args) => JSON.parse((await tools.get(tool).execute("call", args, undefined, undefined, ctx)).content[0].text);
  const change = { autonomy: "personal-autoland", repoCwd: personal };
  await assert.rejects(call("project_profile", change), /interactive user-directed turn/);
  assert.equal(approvals, 0);
  human = true;
  assert.deepEqual(await call("project_profile", change), { cancelled: true });
  assert.equal(store.loop.settings("release").autonomy, "work-pr");
  approved = true;
  assert.equal((await call("project_profile", change)).autonomy.effective, "personal-autoland");
  assert.equal(approvals, 2);
  assert.equal((await call("project_delegation", { workspace: work })).autonomy.effective, "research-only");
  const recorded = await call("project_delegation", { runId: "work-run", workspace: work });
  assert.equal(recorded.run.workspace, work);
  assert.equal(recorded.autonomy.effective, "research-only");
  ctx.cwd = work;
  assert.equal((await call("project_delegation", {})).autonomy.effective, "research-only", "a stale registry cwd must not authorize writes");

  register("new-coord", work);
  store.release(id, id);
  store.claimCoordinator("release", "new-coord");
  id = "new-coord";
  assert.equal(store.loop.settings("release").repoCwd, personal);
  const actual = await call("project_delegation", { workspace: personal });
  assert.equal(actual.autonomy.effective, "research-only", "the configured repo and worker workspace cannot bypass the actual coordinator checkout");
  assert.match(actual.preamble, /Effective autonomy profile: `research-only`/);
});

test("project_delegation preserves the stored lane and run IDs cannot overwrite another project's run", async t => {
  const { store, register, personal } = coordinatorFixture(t);
  register("other", personal, "another");
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const record = async args => JSON.parse((await tools.get("project_delegation").execute("call", args, undefined, undefined, { cwd: personal })).content[0].text);
  await record({ runId: "run-1", lane: "heavy" });
  const patched = await record({ runId: "run-1", status: "waiting" });
  assert.equal(patched.run.lane, "heavy");
  assert.equal(patched.timeoutMs, LANE_TIMEOUT_MS.heavy);
  assert.match(patched.preamble, /45m timeout/);
  assert.throws(() => store.loop.saveRun("other", "other", { runId: "run-1", lane: "fast" }), /belongs to another project/);
  assert.deepEqual(store.loop.listRuns("release").items, [patched.run]);
});

test("project_delegation brief reports attemptCount and churnWarning once a task reaches 2 runs", async t => {
  const { store, personal } = coordinatorFixture(t);
  const task = store.work.saveTask("coord", "coord", { title: "Ship PR cleanly", outcome: "Green CI and merged" });
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const delegate = async args => JSON.parse((await tools.get("project_delegation").execute("call", args, undefined, undefined, { cwd: personal })).content[0].text);

  const first = await delegate({ action: "brief", task: task.label });
  assert.equal(first.attemptCount, 0);
  assert.equal(first.churnWarning, undefined);

  await delegate({ action: "record", runId: "run-a", task: task.label, status: "completed" });
  const second = await delegate({ action: "brief", task: task.label });
  assert.equal(second.attemptCount, 1);
  assert.equal(second.churnWarning, undefined);

  await delegate({ action: "record", runId: "run-b", task: task.label, status: "failed" });
  const third = await delegate({ action: "brief", task: task.label });
  assert.equal(third.attemptCount, 2);
  assert.match(third.churnWarning, /Churn alert:.*already has 2 recorded delegated runs/);
});

test("active delegated runs block completion and tasks can close after they settle", t => {
  const { store } = coordinatorFixture(t);
  const task = store.work.saveTask("coord", "coord", { title: "Ship patch", outcome: "Land patch" });
  store.loop.saveRun("coord", "coord", { runId: "active-run", task: task.label, status: "running" });
  assert.throws(
    () => store.work.saveTask("coord", "coord", { id: task.id, status: "done", verification: "tests pass" }),
    /Settle the task's delegated runs before closing it\./i,
  );
  store.loop.saveRun("coord", "coord", { runId: "active-run", status: "completed" });
  const closed = store.work.saveTask("coord", "coord", { id: task.id, status: "done", verification: "tests pass" });
  assert.equal(closed.status, "done");
});

test("project_park pages to older open ideas without duplicating the first page", async t => {
  const { store, personal } = coordinatorFixture(t);
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const park = async args => JSON.parse((await tools.get("project_park").execute("call", args, undefined, undefined, { cwd: personal })).content[0].text);
  for (let i = 1; i <= 35; i++) await park({ action: "add", title: `Idea ${i}` });
  const page1 = await park({ action: "list" });
  assert.equal(page1.parked.length, 30);
  assert.equal(page1.nextPage, 2);
  const page2 = await park({ action: "list", page: page1.nextPage });
  assert.equal(page2.parked.length, 5);
  assert.equal(page2.nextPage, null);
  const ids = new Set([...page1.parked, ...page2.parked].map(p => p.id));
  assert.equal(ids.size, 35);
});

test("digest exports rendered content without claiming an unwritable destination was saved", t => {
  const { store, personal, dir } = coordinatorFixture(t);
  const target = store.loop.currentMarkdownPath("release");
  mkdirSync(target, { recursive: true });
  const synced = store.loop.syncCurrentMarkdown("release", personal);
  assert.equal(synced.saved, false);
  assert.match(synced.content, /# Project: release/);
  rmSync(target, { recursive: true, force: true });
  assert.ok(existsSync(dir));
});
