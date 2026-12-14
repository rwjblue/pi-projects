import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withRpc } from "./rpc-fixture.mjs";
import { ensureProjectsBin } from "./projects-bin.mjs";

ensureProjectsBin();

assert.ok(process.argv[2], "Usage: node test/coordinator-resume-smoke.mjs <Pi CLI JS path> [package directory] [installed agent dir]");
const cli = resolve(process.argv[2]);
const source = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL("..", import.meta.url));
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi coordinator resume ")));
const installedAgent = process.argv[4];
const env = { ...process.env, PI_CODING_AGENT_DIR: installedAgent ?? join(cwd, "agent"), PI_PROJECTS_DIR: join(cwd, "state") };
for (const key of ["REX_BLOCK", "REX_SERVER", "PI_PROJECTS_LAUNCH", "PI_PROJECT_SLUG"]) delete env[key];
const clientModule = existsSync(join(source, "client.js")) ? join(source, "client.js") : join(source, "client.ts");
const { openRegistry } = await import(pathToFileURL(clientModule));
const store = openRegistry({ file: join(env.PI_PROJECTS_DIR, "durable-board.sqlite") });
const slug = "release";
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const path = join(cwd, "coordinator.jsonl");
const launcherPath = join(cwd, "launcher.jsonl");
const timestamp = new Date().toISOString();
const transcript = (chat) => JSON.stringify({ type: "session", version: 3, id: chat, timestamp, cwd }) + "\n";
const claim = (chat, file) => assert.ok(store.claim({ id: chat, path: file, owner: "fixture", cwd, title: chat, pid: process.pid }));
const rpc = (args, exercise) => withRpc(cli, args, { cwd, env }, exercise);

async function resume(args, verify) {
  await rpc(args, async ({ send, events }) => {
    const before = await send({ type: "get_state" });
    assert.notEqual(before.sessionId, id);
    const result = await send({ type: "prompt", message: `/projects coordinator ${slug}` });
    assert.equal(result.disposition, "handled");
    const after = await send({ type: "get_state" });
    await verify(before, after, events.filter((e) => e.method === "notify").map((e) => e.message).join("\n"));
  });
}
function refused(args, reason) {
  return resume(args, (before, after, notices) => {
    assert.equal(after.sessionId, before.sessionId, notices);
    assert.match(notices, reason);
  });
}

try {
  if (!installedAgent) execFileSync(process.execPath, [cli, "install", source], { cwd, env });
  writeFileSync(path, transcript(id));
  writeFileSync(launcherPath, transcript(other));
  claim(id, path);
  store.attach(slug, id, true);
  const task = store.work.saveTask(id, "fixture", { title: "Remembered task", outcome: "Verify the preview rollout" });
  const chat = "00000000-0000-4000-8000-000000000003";
  const chatPath = join(cwd, "joined-chat.jsonl");
  writeFileSync(chatPath, transcript(chat));
  claim(chat, chatPath);
  store.attach(slug, chat);
  store.report(chat, "fixture", "ready", "Preview checks passed");
  store.release(chat, "fixture");
  store.release(id, "fixture");

  function assertProject() {
    assert.equal(store.project(slug).coordinator, id);
    assert.deepEqual(store.work.tasks(slug), [task]);
    assert.deepEqual(store.list(slug).map((row) => row.id).sort(), [id, chat]);
    assert.equal(store.get(chat).reportNote, "Preview checks passed");
  }

  claim(other, launcherPath); // This Pi cannot own the launcher chat.
  const occupied = store.get(other);
  for (const args of [["--no-session"], [], ["--session", launcherPath]]) {
    await resume(args, (before, after, notices) => {
      if (args.includes("--no-session")) assert.ok(!before.sessionFile);
      if (args.length === 0) assert.ok(before.sessionFile && !existsSync(before.sessionFile), "blank saved launcher");
      assert.equal(after.sessionId, id, notices);
      assert.equal(realpathSync(after.sessionFile), realpathSync(path));
      assert.match(notices, /Resumed from Projects/);
      assert.equal(store.get(id).attached, true);
      assertProject();
    });
    assert.equal(store.get(id).attached, false, "the lease was released on exit");
  }
  assert.deepEqual(store.get(other), occupied, "recovery did not take over the source attachment");

  // A real second Pi is already attached, so loader recovery must not switch or launch.
  await rpc(["--session", path], async ({ send }) => {
    assert.equal((await send({ type: "get_state" })).sessionId, id);
    const live = store.get(id);
    assert.ok(live.attached);
    await refused(["--no-session"], /already open in another terminal/);
    assert.deepEqual(store.get(id), live);
  });

  assert.ok(store.beginOpen(id, "rex-pending"));
  await refused(["--no-session"], /launch pending/);
  assert.equal(store.beginOpen(id, "another"), false, "the original launch is still pending");
  store.cancelOpen(id, "rex-pending");

  const cancelExtension = join(cwd, "cancel-switch.ts");
  writeFileSync(cancelExtension, 'export default (pi) => pi.on("session_before_switch", () => ({ cancel: true }));\n');
  await resume(["--no-session", "--extension", cancelExtension], (before, after, notices) => {
    assert.equal(after.sessionId, before.sessionId, notices);
    assert.doesNotMatch(notices, /Resumed from Projects/);
  });
  assert.ok(store.beginOpen(id, "probe"), "a cancelled in-process switch does not strand its lease");
  store.cancelOpen(id, "probe");

  claim(id, path);
  store.closeProject(id, "fixture");
  store.release(id, "fixture");
  const archived = store.project(slug).archivedAt;
  await refused(["--no-session"], /archived.*\/projects reopen release/);
  assert.equal(store.project(slug).archivedAt, archived);
  await rpc([], async ({ send }) => {
    await send({ type: "prompt", message: `/projects reopen ${slug}` });
    assert.equal((await send({ type: "get_state" })).sessionId, id);
    assert.equal(store.project(slug).archivedAt, null);
    assertProject();
  });

  await rpc([], async ({ send, events }) => {
    const before = await send({ type: "get_state" });
    assert.equal((await send({ type: "prompt", message: "/projects attach never-saved" })).disposition, "handled");
    assert.ok(events.some(e => e.method === "notify" && /no saved transcript/.test(e.message)));
    assert.equal(store.get(before.sessionId), undefined);
    assert.equal(store.project("never-saved"), undefined);
  });

  rmSync(path);
  await refused(["--no-session"], /no saved transcript/i);
  assert.equal(existsSync(path), false);
  writeFileSync(path, transcript(other));
  await refused(["--no-session"], /does not match this chat/);
  assert.equal(readFileSync(path, "utf8"), transcript(other));
  assertProject();

  writeFileSync(path, transcript(id));
  store.handoffs.send({ sender: other, owner: "fixture", project: slug, note: "Keep this addressed handoff." });
  function delayedSwitch(name, cancel) {
    const extension = join(cwd, name);
    writeFileSync(extension, `import { mock } from "node:test";
export default pi => {
  const clock = Symbol.for("pi-projects.smoke.switch-clock");
  if (!globalThis[clock]) {
    globalThis[clock] = true;
    mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  }
  pi.on("session_before_switch", () => {
    // Simulate an operator spending more than 60 seconds in a confirmation.
    for (let step = 0; step < 8; step++) mock.timers.tick(10_000);
    return ${cancel ? "{ cancel: true }" : "undefined"};
  });
};\n`);
    return extension;
  }
  const delayAndCancel = delayedSwitch("delay-and-cancel-rotation.ts", true);
  const delayAndSwitch = delayedSwitch("delay-and-switch-rotation.ts", false);
  await rpc(["--session", path, "--extension", delayAndCancel], async ({ send, events }) => {
    assert.equal((await send({ type: "prompt", message: "/projects rotate" })).disposition, "handled");
    assert.equal((await send({ type: "get_state" })).sessionId, id);
    assert.ok(events.some(e => e.method === "notify" && /Rotation cancelled/.test(e.message)));
    assertProject();
  });
  await rpc(["--session", path, "--extension", delayAndSwitch], async ({ send, events }) => {
    assert.equal((await send({ type: "prompt", message: "/projects rotate" })).disposition, "handled");
    const after = await send({ type: "get_state" });
    assert.notEqual(after.sessionId, id);
    assert.equal(store.project(slug).coordinator, after.sessionId);
    assert.ok(events.some(e => e.method === "notify" && e.notifyType === "info" &&
      /Rotated release.*\/agent-pr-alerts inbox.*already-unread/.test(e.message)));
    assert.ok(!events.some(e => e.method === "notify" && e.notifyType === "error"));
    assert.equal(store.get(id).unreadHandoffs, 1);
    assert.equal(store.get(id).project, slug, "the old transcript and addressed handoffs remain on the board");
  });
  const rotated = store.project(slug).coordinator;
  await rpc(["--session", path], async ({ send }) => {
    assert.equal((await send({ type: "prompt", message: `/projects attach ${slug}` })).disposition, "handled");
    assert.equal(store.project(slug).coordinator, id);
    assert.equal(store.get(rotated).project, slug, "replacing a closed coordinator keeps its chat on the board");
  });
  console.log("Recovered the exact saved coordinator and task from blank and untracked launchers; protected live attachments, leases, archived/missing transcripts, and delayed rotation.");
} finally {
  store.close();
  rmSync(cwd, { recursive: true, force: true });
}
