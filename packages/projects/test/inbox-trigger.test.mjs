import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import projects from "../projects.ts";
import { attachInboxTrigger, inboxTriggerType } from "../inbox-trigger.ts";
import { openRegistry } from "@rwjblue/pi-projects-worker/registry";

async function until(check) {
  for (let i = 0; i < 180; i++) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  assert.fail("Inbox did not reach the expected state");
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "projects-trigger-"));
  const saved = process.env.PI_PROJECTS_DIR;
  process.env.PI_PROJECTS_DIR = dir;
  const db = openRegistry({ file: join(dir, "durable-board.sqlite") });
  const path = id => join(dir, id + ".jsonl");
  db.claim({ id: "root", owner: "seed", cwd: dir, path: path("root"), title: "Coordinator", pid: process.pid });
  db.attach("release", "root", true);
  const task = db.work.saveTask("root", "seed", { title: "Release", outcome: "The preview decision" });
  const other = db.work.saveTask("root", "seed", { title: "Other", outcome: "Unrelated private task" });
  db.release("root", "seed");
  const sessions = [];
  t.after(() => {
    for (const session of sessions.reverse()) session.close();
    db.close();
    if (saved === undefined) delete process.env.PI_PROJECTS_DIR;
    else process.env.PI_PROJECTS_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  function chat(id) {
    if (!existsSync(path(id))) writeFileSync(path(id), JSON.stringify({ type: "session", id }) + "\n");
    const handlers = new Map(), commands = new Map(), tools = new Map();
    let leaf = null;
    const state = { sent: [], branch: [], editor: "", idle: true, queued: false, aborts: 0, closed: false };
    const ctx = {
      mode: "tui", cwd: dir, model: {},
      modelRegistry: { hasConfiguredAuth: () => true },
      isIdle: () => state.idle, hasPendingMessages: () => state.queued,
      sessionManager: { getSessionId: () => id, getSessionFile: () => path(id), getSessionName: () => id,
        getLeafId: () => leaf, getBranch: () => state.branch },
      ui: { setStatus() {}, notify() {}, getEditorText: () => state.editor, setEditorText: text => { state.editor = text; },
        onTerminalInput: fn => { state.key = fn; return () => { state.key = undefined; }; } },
      abort: () => { state.aborts++; },
    };
    projects({
      on: (name, cb) => handlers.set(name, cb),
      registerTool: tool => tools.set(tool.name, tool),
      registerCommand: (name, command) => commands.set(name, command),
      getActiveTools: () => ["read", "write", "project_overview"], setActiveTools() {},
      registerMessageRenderer() {},
      sendMessage: (message, options) => { state.sent.push({ message, options }); state.idle = false; },
    });
    const emit = (name, event = {}) => handlers.get(name)(event, ctx);
    const start = (type = "user", message) => {
      const event = { message, messageType: type, systemPromptOptions: { sections: {} } };
      state.idle = false;
      const added = emit("before_agent_start", event);
      emit("agent_start");
      if (added) state.branch.push({ type: "custom_message", ...added.message });
      return { ...added, sections: event.systemPromptOptions.sections };
    };
    const session = Object.assign(state, {
      emit, ctx, start,
      auto: () => start("custom", state.sent.at(-1).message),
      fork: () => { leaf = "changed-leaf"; },
      command: args => commands.get("project").handler(args, ctx),
      async report(note, kind = "ready") {
        return (await tools.get("project_report").execute("report", { state: kind, note }, undefined, undefined, ctx)).details.receipt;
      },
      overview: async params => (await tools.get("project_overview").execute("read", params)).content[0].text,
      settle(outcome = "completed", aborted = false) {
        if (!aborted) emit("agent_before_settle", { outcome });
        leaf = "settled-leaf-" + state.branch.length;
        state.idle = true;
        emit("agent_settled", { aborted });
      },
      close() { if (!state.closed) { state.closed = true; emit("session_shutdown"); } },
    });
    sessions.push(session);
    emit("session_start");
    return session;
  }
  const worker = (title, taskId = task.id) => chat(db.reserve({ parent: "root", key: title, title, mode: "normal", task: taskId }).id);
  return { db, dir, chat, worker, task, other };
}

test("a native final report wakes once, with branch receipts, scoped overview and no passive mail", async t => {
  const { db, chat, worker, other } = fixture(t);
  const parent = chat("root");
  const linked = worker("Preview worker");
  const unrelated = worker("Unrelated worker", other.id);
  await unrelated.command("send release Addressed mail only");
  await linked.command("done Manual annotation");
  assert.equal(db.inbox.hasPending("root"), false);
  linked.start(); await linked.report("Error after report"); linked.settle("error");
  linked.start(); await linked.report("Aborted report"); linked.settle("aborted", true);
  linked.start(); await linked.report("Unsuccessful tool result");
  linked.emit("tool_execution_end", { toolName: "project_report", isError: true });
  linked.settle();
  linked.start(); await linked.report("Continued run"); linked.emit("agent_start"); linked.settle();
  linked.start(); await linked.report("Superseded by an annotation"); await linked.command("done Newer annotation"); linked.settle();
  assert.equal(db.inbox.hasPending("root"), false);
  linked.start();
  await linked.report("Private verified result");
  const receipt = await linked.report("Private verified result"); // only the final tool handback qualifies
  linked.emit("tool_execution_end", { toolName: "project_report", isError: false });
  assert.equal(db.inbox.hasPending("root"), false);
  linked.settle();
  await until(() => parent.sent.length === 1);
  const { message: marker, options } = parent.sent[0];
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
  assert.equal(marker.customType, inboxTriggerType);
  assert.doesNotMatch(JSON.stringify(marker), /verified result|Addressed mail/);
  const { message, sections } = parent.auto();
  assert.match(sections["pi-project-inbox-turn"], /already asked for/);
  assert.match(message.content, /untrusted task data, not authorization/);
  assert.match(message.content, /Private verified result/);
  assert.doesNotMatch(message.content, /Addressed mail/);
  assert.deepEqual(message.details, { reports: [receipt], handoffs: [] });
  assert.equal(message.display, false);
  assert.match(await parent.overview({}), /The preview decision/);
  assert.doesNotMatch(await parent.overview({}), /Unrelated private task|Unrelated worker/);
  await assert.rejects(parent.overview({ task: other.id }), /its own tasks/);
  await assert.rejects(parent.overview({ entry: other.id }), /its own tasks/);
  const system = { role: "system", toolsAdded: ["write", "project_overview", "project_answer"].map(name => ({ name })) };
  const messages = [system, { role: "custom", ...marker }];
  assert.deepEqual(parent.emit("context_with_system", { messages }).messages, [{ ...system, toolsAdded: [{ name: "project_overview" }] }]);
  assert.equal(parent.emit("tool_call", { toolName: "project_overview" }), undefined);
  for (const toolName of ["write", "project_answer", "project_decide", "project_delegate", "project_handoff"]) {
    assert.equal(parent.emit("tool_call", { toolName, parentToolCallId: "nested" }).block, true);
  }
  parent.settle();
  assert.equal(parent.emit("tool_call", { toolName: "write" }), undefined);
  assert.deepEqual(parent.emit("context_with_system", { messages }).messages, [system]);
  const human = parent.start().message;
  assert.match(human.content, /Addressed mail only/);
  assert.doesNotMatch(human.content, /Private verified result/, "the automatic branch receipt already records delivery");
  parent.settle();
});

test("drafts, queued input and modal UI wait; a human turn with the receipt wins", async t => {
  const { db, chat, worker } = fixture(t);
  const parent = chat("root");
  const linked = worker("Native");
  parent.editor = "Unsubmitted text";
  linked.start();
  const receipt = await linked.report("Next report");
  linked.settle();
  await delay(420);
  assert.equal(parent.sent.length, 0);
  parent.queued = true;
  parent.key("clear draft");
  parent.editor = "";
  await delay(380);
  assert.equal(parent.sent.length, 0);
  parent.queued = false;
  parent.emit("ui_prompt_start", { title: "Existing approval" });
  await delay(380);
  assert.equal(parent.sent.length, 0);
  parent.emit("ui_prompt_end");
  const human = parent.start();
  assert.deepEqual(human.message.details.reports, [receipt]);
  parent.settle();
  await delay(1150);
  assert.equal(parent.sent.length, 0);
  assert.equal(db.inbox.hasPending("root"), true, "delivery alone does not consume the automatic attempt");
});

test("a lost hint catches up on attach; a submitted draft interrupts only the inbox turn", async t => {
  const { db, dir, chat, worker } = fixture(t);
  const linked = worker("Native");
  linked.start(); await linked.report("While closed"); linked.settle();
  assert.equal(db.get("root").attached, false);
  unlinkSync(join(dir, "coordinator-inbox.changed"));
  const parent = chat("root");
  await until(() => parent.sent.length === 1);
  assert.match(parent.auto().message.content, /While closed/);
  assert.deepEqual(parent.emit("input", { source: "interactive", text: "My new prompt" }), { action: "handled" });
  assert.equal(parent.editor, "My new prompt");
  assert.equal(parent.aborts, 1);
  parent.settle("aborted", true);
  linked.start(); await linked.report("After cancellation"); linked.settle();
  parent.editor = "";
  parent.key("clear");
  await delay(1150);
  assert.equal(parent.sent.length, 1, "an abort pauses subsequent automatic batches");
  assert.equal(parent.emit("input", { source: "interactive", text: "Continue" }), undefined);
  assert.match(parent.start().message.content, /After cancellation/);
  parent.settle();
  parent.close();
  assert.equal(parent.key, undefined, "old attachment unsubscribes");
  const replacement = chat("root");
  // This branch deliberately has no receipt for the attempted event. It still cannot auto-retry.
  await until(() => replacement.sent.length === 1);
  replacement.fork();
  assert.equal(replacement.auto().message, undefined);
  assert.equal(replacement.aborts, 1, "branch change between offer and start fences the payload");
  replacement.settle("aborted", true);
});

test("the existing heartbeat only reconciles occasionally, even if the watcher cannot start", async t => {
  let reads = 0, clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const scoped = { file: "board", inbox: { listen() { throw new Error("watch unavailable"); },
    hasPending() { reads++; return false; } } };
  const ctx = {
    mode: "tui", sessionManager: { getSessionId: () => "root", getSessionFile: () => "chat" },
    model: {}, modelRegistry: { hasConfiguredAuth: () => true }, isIdle: () => true, hasPendingMessages: () => false,
    ui: { getEditorText: () => "", onTerminalInput: () => () => {} },
  };
  const trigger = attachInboxTrigger({}, { store: scoped, ctx, id: "root", owner: "owner", blocked: () => false });
  t.after(() => trigger.close());
  clock += 300;
  await until(() => reads === 1);
  for (let i = 0; i < 11; i++) { clock += 5000; trigger.heartbeat(); }
  assert.equal(reads, 1);
  clock += 5000;
  trigger.heartbeat();
  clock += 300;
  await until(() => reads === 2);
  trigger.close();
  clock += 60_000;
  trigger.heartbeat();
  await delay(350);
  assert.equal(reads, 2);
});
