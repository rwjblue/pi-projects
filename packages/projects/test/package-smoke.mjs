import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { withRpc } from "./rpc-fixture.mjs";
import { ensureProjectsBin } from "./projects-bin.mjs";

ensureProjectsBin();

assert.ok(process.argv[2], "Usage: node test/package-smoke.mjs <Pi CLI JS path> [package directory]");
const cli = resolve(process.argv[2]);
const source = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "pi projects package "));
const installedAgent = process.argv[4];
const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const [extension] = manifest.pi.extensions;
const boardEntry = join(source, manifest.bin["pi-projects"]);
const env = { ...process.env, PI_CODING_AGENT_DIR: installedAgent ?? join(scratch, "agent"), PI_PROJECTS_DIR: join(scratch, "state") };
for (const key of ["REX_BLOCK", "REX_SERVER", "PI_PROJECTS_LAUNCH", "PI_PROJECT_SLUG"]) delete env[key];
const rpc = ["--mode", "rpc", "--offline", "--no-mcp", "--no-approve", "--no-skills"];
const getCommands = JSON.stringify({ type: "get_commands" }) + "\n";
const prompt = (message, ...args) => withRpc(cli, args, { cwd: scratch, env }, async ({ send, events }) => {
  const response = await send({ type: "prompt", message });
  assert.equal(response.disposition, "handled");
  const errors = events.filter((event) => event.method === "notify" && event.notifyType === "error");
  assert.equal(errors.length, 0, errors.map((event) => event.message).join("\n"));
  return events.filter(event => event.method === "notify").map(event => event.message).join("\n");
});

function run(script, args, input) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: scratch, env, encoding: "utf8", input, timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout, /host-provided packages|extension load error/i);
  return result.stdout;
}

try {
  if (!installedAgent) run(cli, ["install", source]);
  // Rex opens saved chats with the explicit extension even when the package is installed.
  for (const extra of [[], ["--extension", join(source, extension)]]) {
    const output = run(cli, ["--no-session", ...rpc, ...extra], getCommands);
    const names = output.split(/\r?\n/).filter((line) => line.startsWith("{")).map(JSON.parse)
      .find((response) => response.command === "get_commands")?.data.commands.map((entry) => entry.name);
    assert.deepEqual(names?.filter((name) => /^projects?(?::|$)/.test(name)).sort(), ["projects"], output);
  }
  assert.deepEqual(JSON.parse(run(boardEntry, ["--json"])), []);
  assert.equal(existsSync(env.PI_PROJECTS_DIR), false, "Blank Pi and CLI inspection do not initialize a registry.");
  for (const removed of ["--web", "--watch"]) {
    const refused = spawnSync(process.execPath, [boardEntry, removed], { cwd: scratch, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(refused.status, 2);
    assert.match(refused.stdout, /Open \/projects in Pi/);
    assert.equal(existsSync(env.PI_PROJECTS_DIR), false);
  }
  const board = (...args) => run(boardEntry, args);
  await prompt("/projects create fresh", "--name", "Not saved");
  const [fresh] = JSON.parse(board("--json", "--project=fresh"));
  assert.equal(fresh.title, "fresh");
  assert.equal(fresh.project, "fresh");
  const entries = readFileSync(fresh.path, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(entries[0].id, fresh.id);
  assert.ok(!entries.some((entry) => entry.type === "message"), "Creation does not need a chat turn.");
  const clientModule = existsSync(join(source, "client.js")) ? join(source, "client.js") : join(source, "client.ts");
  const { openRegistry } = await import(pathToFileURL(clientModule));
  function archivedAt() {
    const store = openRegistry({ file: join(env.PI_PROJECTS_DIR, "durable-board.sqlite") });
    try { return store.project("fresh").archivedAt; }
    finally { store.close(); }
  }
  await prompt("/projects close", "--session", fresh.path);
  assert.equal(typeof archivedAt(), "number");
  await prompt("/projects reopen fresh");
  assert.equal(archivedAt(), null);
  await prompt("/projects new separate");
  const [separate] = JSON.parse(board("--json", "--project=separate"));
  assert.notEqual(separate.id, fresh.id);

  const projectDir = join(scratch, "another checkout");
  mkdirSync(projectDir);
  const transcript = join(scratch, "session.jsonl");
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  writeFileSync(transcript, [
    { type: "session", version: 3, id, timestamp, cwd: projectDir },
    { type: "session_info", id: "1234abcd", parentId: null, timestamp, name: "Portable chat" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const created = await prompt("/projects create release", "--session", transcript);
  assert.match(created, /Project release saved \(autonomy: work-pr\)\./);
  assert.doesNotMatch(created, /PR alerts:/, "RPC creation must not claim an active Alerts inbox");
  assert.match(board("digest", "release"), /Alerts inbox: `project:release`/, "the digest still names the intended project inbox");
  const rows = JSON.parse(board("--json", "--project=release"));
  assert.equal(rows.length, 1, "A project-scoped board excludes other chats.");
  assert.equal(rows[0].id, id, "The original chat was loaded, not forked.");
  assert.match(board("--project=release"), /^Pi Projects · release/);
  assert.match(board(), /^Pi Projects · All chats/);
  assert.ok(JSON.parse(board("--json")).every((row) => row.project !== null), "A blank launcher doesn't register itself.");
  assert.equal(rows[0].title, "Portable chat");
  assert.equal(rows[0].block, null);
  assert.equal(rows[0].attached, false);
  assert.equal(realpathSync(rows[0].cwd), realpathSync(projectDir));
  assert.equal(realpathSync(rows[0].path), realpathSync(transcript));
  const dbPath = join(env.PI_PROJECTS_DIR, "durable-board.sqlite");
  const oldId = randomUUID();
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.prepare(`INSERT INTO chats (id,title,cwd,project,parent,mode,request,note,updated)
      VALUES (?, 'Retired', ?, 'release', ?, 'read-only', 'old-grant', 'OLD REPORT', 1)`).run(oldId, scratch, id);
  } finally { legacy.close(); }
  await withRpc(cli, ["--session", transcript], { cwd: scratch, env }, async ({ send, events }) => {
    for (const action of ["worker Retired", `continue ${oldId}`, "deliver something"]) {
      events.length = 0;
      assert.equal((await send({ type: "prompt", message: `/projects ${action}` })).disposition, "handled");
      assert.ok(events.some(event => event.method === "notify" && event.notifyType === "error" && /pi-subagents/.test(event.message)),
        `Expected /projects ${action} to point to pi-subagents`);
    }
    events.length = 0;
    assert.equal((await send({ type: "prompt", message: "/projects park Check rollback plan" })).disposition, "handled");
    assert.ok(events.some(event => event.method === "notify" && event.notifyType === "info" && /Parked .*Check rollback plan/.test(event.message)),
      "Expected /projects park to save a parked idea");
  });
  assert.deepEqual(JSON.parse(board("--json", "--project=release")).map(row => row.id), [id]);
  assert.ok(!existsSync(join(env.PI_PROJECTS_DIR, "managed.sqlite")) && !existsSync(join(env.PI_PROJECTS_DIR, "managed.sock")),
    "Using ordinary Projects does not start or attach a managed launch.");

  const standalone = join(scratch, "standalone.jsonl");
  const standaloneId = randomUUID();
  writeFileSync(standalone, JSON.stringify({ type: "session", version: 3, id: standaloneId, timestamp, cwd: scratch }) + "\n");
  await prompt("/projects send release Standalone audit is ready.", "--session", standalone);
  const received = JSON.parse(board("--json"));
  assert.equal(received.find((row) => row.id === id).unreadHandoffs, 1);
  assert.equal(received.find((row) => row.id === standaloneId).project, null, "Raw CLI output still includes explicitly tracked standalone chats.");
  await prompt("/projects task Verify the preview rollout", "--session", transcript);
  const store = openRegistry({ file: join(env.PI_PROJECTS_DIR, "durable-board.sqlite") });
  try {
    assert.equal(store.project("fresh").archivedAt, null);
    assert.equal(store.project("fresh").coordinator, fresh.id);
    assert.deepEqual(store.list("fresh").map((row) => row.id), [fresh.id]);
    const tasks = store.work.tasks("release");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].outcome, "Verify the preview rollout");
    assert.equal(tasks[0].status, "planned");
  } finally { store.close(); }
  if (!installedAgent) run(cli, ["remove", source]);
  console.log("Installed the package; created, closed, and reopened an ordinary project; resumed a saved chat, delivered a handoff, and refused retired commands.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
