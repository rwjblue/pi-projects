import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openChat } from "./rex.ts";

const chat = { id: "abc", title: "-a; echo hello", cwd: "/with spaces", mode: null, attached: false };
function savedChat(t) {
  const dir = mkdtempSync(join(tmpdir(), "project-rex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "chat.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session", id: chat.id }) + "\n");
  return { ...chat, path };
}
const env = { anchor: "block:origin", extension: "/pi/projects.ts", node: "/node", cli: "/pi", agentDir: "/agent" };

test("authenticated Rex route resumes a transcript without an injected shell command", async t => {
  const saved = savedChat(t);
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("window") && args.includes("new")) return { block_ids: ["block:created"] };
    return { session_id: "session:x" };
  };
  let polls = 0;
  const get = () => ++polls > 1 ? { ...chat, attached: true, block: "block:created" } : chat;
  await openChat({ ...env, exec, chat: saved, begin: () => true, get, wait: async () => {}, launch: "ticket", focus: false });
  const spawn = calls[2];
  assert.deepEqual(calls[1], ["block", "inspect", "-s", "block:origin", "--json", "--", "block:origin"]);
  assert.ok(spawn.includes("--focus=false"));
  assert.ok(spawn.includes("--shell=none"));
  assert.ok(spawn.includes("PI_PROJECTS_LAUNCH=abc:ticket"));
  assert.deepEqual(spawn.slice(-4), ["--extension", env.extension, "--session", saved.path]);
  assert.equal(polls, 2, "the pane alone is not confirmation");
});

test("a project coordinator is opened by its saved path, never as a blank replacement", async (t) => {
  const calls = [];
  const block = "block:coordinator";
  const exec = async (args) => {
    calls.push(args);
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    return { block_ids: [block] };
  };
  const coordinator = { ...chat, project: "release", parent: null, path: null };
  const launch = { ...env, exec, targetSession: "session:home", launch: "ticket", label: "Coordinator" };
  await assert.rejects(openChat({ ...launch, chat: coordinator, begin: () => assert.fail("No launch without a saved transcript") }), /no saved transcript/);
  const dir = mkdtempSync(join(tmpdir(), "project-rex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "coordinator.jsonl");
  writeFileSync(path, "");
  await assert.rejects(openChat({ ...launch, chat: { ...coordinator, path },
    begin: () => assert.fail("No launch for an empty transcript") }), /does not match/);
  writeFileSync(path, JSON.stringify({ type: "session", id: coordinator.id }) + "\n");
  await openChat({ ...launch, chat: { ...coordinator, path }, begin: () => true, get: () => ({ attached: true, block }) });
  assert.deepEqual(calls.at(-1).slice(-2), ["--session", path]);
  assert.ok(!calls.at(-1).includes("--session-id"));
  assert.ok(calls.at(-1).every(arg => !/^(PI_PROJECT_SLUG|PI_COMPACTION_HANDOFF_FILE)=/.test(arg)),
    "Rex leaves consumer and compaction context to the attached coordinator's session bridges");
});

test("an existing attachment is focused even if in another Rex session; an unknown live block is not restarted", async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args[0] === "session") return { label: "Other project" };
    return { session_id: args.at(-1) === "block:old" ? "session:other" : "session:x" };
  };
  const result = await openChat({ ...env, exec, chat: { ...chat, attached: true, block: "block:old" } });
  assert.deepEqual(calls[2], ["focus", "-s", "session:other", "--", "block:old"]);
  assert.match(result, /Other project.*Switch to that session/);
  await assert.rejects(openChat({ ...env, exec, chat: { ...chat, attached: true } }), /outside Rex/);
});

test("an ambiguous Rex call is reported and not retried", async t => {
  const saved = savedChat(t);
  let attempts = 0;
  const exec = async (args) => {
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("new")) { attempts++; throw new Error("timeout"); }
    return { session_id: "session:x" };
  };
  await assert.rejects(openChat({ ...env, exec, chat: saved, begin: () => true, launch: "ticket" }), /Check Rex/);
  assert.equal(attempts, 1);
  await assert.rejects(openChat({ ...env, exec, chat: saved, begin: () => false, launch: "ticket" }), /already/);
  assert.equal(attempts, 1);
});

test("creating a pane without a Pi registry claim is not a successful launch", async t => {
  let launches = 0;
  const exec = async (args) => {
    if (args.includes("whoami")) return { endpoint: "unix:///rex.sock" };
    if (args.includes("new")) { launches++; return { block_ids: ["block:created"] }; }
    return { session_id: "session:x" };
  };
  const open = { ...env, exec, chat: savedChat(t), get: () => chat, wait: async () => {}, launch: "ticket" };
  await assert.rejects(openChat({ ...open, begin: () => true }), /Pi hasn't attached/);
  await assert.rejects(openChat({ ...open, begin: () => false }), /launch is already pending/);
  assert.equal(launches, 1);
});

test("Rex cannot launch or focus a retired worker even if its old pane and transcript exist", async t => {
  const saved = savedChat(t);
  for (const mode of ["read-only", "normal"]) {
    for (const attached of [false, true]) {
      await assert.rejects(openChat({ ...env, chat: { ...saved, mode, attached, block: "block:old" },
        exec: () => assert.fail("Retired worker reached Rex"), begin: () => assert.fail("Retired worker reserved a launch") }),
      /Retired worker chats cannot be opened/);
    }
  }
});
