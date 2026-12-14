import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openRegistry } from "./client.ts";
import { ensureProjectsBin } from "./test/projects-bin.mjs";
import projects from "./projects.ts";

ensureProjectsBin();

test("an untracked chat can't first join as idle while Pi is streaming or has queued messages", async t => {
  const dir = mkdtempSync(join(tmpdir(), "projects-membership-"));
  const previous = process.env.PI_PROJECTS_DIR;
  const slug = process.env.PI_PROJECT_SLUG;
  process.env.PI_PROJECTS_DIR = dir;
  process.env.PI_PROJECT_SLUG = "release"; // An alert consumer does not opt into project ownership.
  const board = openRegistry();
  const id = randomUUID(), path = join(dir, "chat.jsonl");
  const hooks = new Map(), commands = new Map(), errors = [];
  let idle = true, pending = false;
  const ctx = { mode: "rpc", cwd: dir, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => id, getSessionFile: () => path, getSessionName: () => "Chat" },
    ui: { notify: (message, type) => { if (type === "error") errors.push(message); } } };
  projects({ on: (name, fn) => { hooks.set(name, fn); }, registerCommand: (name, command) => { commands.set(name, command); },
    registerTool() {}, registerMessageRenderer() {}, getActiveTools: () => [], setActiveTools() {} });
  t.after(() => {
    hooks.get("session_shutdown")();
    board.close();
    if (previous === undefined) delete process.env.PI_PROJECTS_DIR;
    else process.env.PI_PROJECTS_DIR = previous;
    if (slug !== undefined) process.env.PI_PROJECT_SLUG = slug;
    else delete process.env.PI_PROJECT_SLUG;
    rmSync(dir, { recursive: true, force: true });
  });
  board.createProject("release", { id: randomUUID(), cwd: dir, path: join(dir, "coordinator.jsonl"), title: "Coordinator" });
  writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir }) + "\n");
  hooks.get("session_start")({}, ctx);
  assert.equal(board.get(id), undefined);
  const command = args => commands.get("projects").handler(args, ctx);
  idle = false;
  await command("join release");
  assert.equal(board.get(id), undefined, "an untracked streaming chat cannot enter the Done eligibility checks as idle");
  idle = true; pending = true;
  await command("join release");
  assert.equal(board.get(id), undefined);
  assert.equal(errors.filter(error => /settle/.test(error)).length, 2);
  pending = false;
  await command("join release");
  assert.equal(board.get(id)?.project, "release");
  idle = false;
  await command("leave");
  assert.equal(board.get(id)?.project, "release");
});

function projectsBridgeFixture(t, { optIn, existingProvider, cancelSwitch = false, persistedConsumer, rexFailure,
  alertsEnv = "slug", untracked = false, mode = rexFailure ? "tui" : "rpc", watchTool = true, alertsStartsLater = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "projects-bridges-"));
  const oldEnv = new Map(["PI_PROJECTS_DIR", "PI_PROJECT_SLUG", "AGENT_PR_ALERTS_CONSUMER", "PI_PROJECTS_COMPACTION_SESSION_ID", "PI_PROJECTS_LAUNCH", "REX_BLOCK"]
    .map(key => [key, process.env[key]]));
  process.env.PI_PROJECTS_DIR = dir;
  if (alertsEnv === "slug" || alertsEnv === "explicit") process.env.PI_PROJECT_SLUG = "release";
  else delete process.env.PI_PROJECT_SLUG;
  if (alertsEnv === "consumer") process.env.AGENT_PR_ALERTS_CONSUMER = "project:release";
  else if (alertsEnv === "explicit") process.env.AGENT_PR_ALERTS_CONSUMER = "team-inbox";
  else delete process.env.AGENT_PR_ALERTS_CONSUMER;
  delete process.env.PI_PROJECTS_LAUNCH;
  if (rexFailure) process.env.REX_BLOCK = `block:${randomUUID()}`;
  else delete process.env.REX_BLOCK;
  const board = openRegistry();
  const id = randomUUID(), path = join(dir, "chat.jsonl");
  writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir }) + "\n");
  if (!untracked) board.createProject("release", { id, cwd: dir, path, title: "Coordinator" });
  const digestPath = board.loop.currentMarkdownPath("release");
  if (optIn) process.env.PI_PROJECTS_COMPACTION_SESSION_ID = optIn === "project" ? id : randomUUID();
  else delete process.env.PI_PROJECTS_COMPACTION_SESSION_ID;
  const handoffKey = Symbol.for("pi.bounded-compaction.handoff.v1"), alertsKey = Symbol.for("pi.agent-pr-alerts.consumer.v1");
  const bridgeKey = Symbol.for("pi.agent-pr-alerts.bridge.v1");
  const oldHandoffs = globalThis[handoffKey], oldAlerts = globalThis[alertsKey], oldBridge = globalThis[bridgeKey];
  const handoffs = globalThis[handoffKey] = new Map(existingProvider ? [[id, existingProvider]] : []);
  const alerts = globalThis[alertsKey] = new Map();
  let alertsBound = !alertsStartsLater, requiresReopen = false, liveConsumer;
  const activeInbox = session => {
    const fallback = process.env.AGENT_PR_ALERTS_CONSUMER ??
      (process.env.PI_PROJECT_SLUG ? `project:${process.env.PI_PROJECT_SLUG}` : `pi:${session}`);
    return (mode === "tui" && alertsBound && session === id ? persistedConsumer : undefined) ??
      alerts.get(session) ?? (alertsBound ? fallback : undefined);
  };
  globalThis[bridgeKey] = {
    setConsumer(session) {
      if (mode === "tui" && session === id && liveConsumer !== undefined && activeInbox(id) !== liveConsumer) {
        requiresReopen = true;
        liveConsumer = activeInbox(id);
      }
    },
    getConsumer: activeInbox,
  };
  let idle = true, pending = false, promptOpen = false;
  let attemptedLaunch;
  let activeTools = watchTool ? ["agent_pr_watch"] : [];
  const hooks = new Map(), commands = new Map(), errors = [], notices = [], rexCalls = [];
  const homeSession = `session:${randomUUID()}`, competitor = randomUUID();
  if (rexFailure && rexFailure !== "anchor") {
    const { key } = board.work.home("release");
    board.work.rememberHome("release", key, homeSession);
    board.claim({ id: competitor, owner: "competitor", pid: process.pid, cwd: dir, path: join(dir, "other.jsonl"), title: "Other chat" });
  }
  const ctx = { mode, cwd: dir, isIdle: () => idle, hasPendingMessages: () => pending,
    switchSession: async (targetPath, { withSession }) => {
      assert.equal(board.project("release").coordinator, id, "the outgoing session governs until the incoming session claims");
      if (cancelSwitch) return { cancelled: true };
      const next = board.list().find(chat => chat.path === targetPath);
      assert.ok(next);
      hooks.get("session_shutdown")();
      await withSession(startSession(next.id));
      return { cancelled: false };
    },
    shutdown() { assert.fail("The incoming Projects session should not be shut down"); },
    sessionManager: { getSessionId: () => id, getSessionFile: () => path, getSessionName: () => "Coordinator", getSessionDir: () => dir,
      getBranch: () => [],
      getEntries: () => persistedConsumer ? [{ type: "custom", customType: "agent-pr-alerts:consumer", data: { id, consumer: persistedConsumer } }] : [] },
    ui: { notify: (message, type) => { (type === "error" ? errors : notices).push(message); }, setStatus() {},
      async custom(factory) {
        promptOpen = true;
        try { return await new Promise(done => factory(undefined, undefined, undefined, done)); }
        finally { promptOpen = false; }
      } } };
  function startSession(next) {
    const incoming = { ...ctx, sessionManager: { ...ctx.sessionManager,
      getSessionId: () => next, getSessionFile: () => board.get(next).path,
      getEntries: next === id ? ctx.sessionManager.getEntries : () => [] } };
    hooks.get("session_start")({}, incoming);
    return incoming;
  }
  projects({ on: (name, fn) => hooks.set(name, fn), registerCommand: (name, command) => commands.set(name, command),
    registerTool() {}, registerMessageRenderer() {}, getActiveTools: () => activeTools, setActiveTools: tools => { activeTools = tools; },
    exec: async (_command, args) => {
      rexCalls.push(args);
      if (rexFailure !== "anchor" && args.includes("inspect")) return { code: 0, stdout: JSON.stringify({
        session_id: homeSession, block: { block_id: process.env.REX_BLOCK, host_id: "local", placement: "placed", window_id: `window:${randomUUID()}` },
      }) };
      if (rexFailure !== "anchor" && args.includes("whoami")) return { code: 0, stdout: JSON.stringify({
        host_id: "local", endpoint: "unix:///fixture"
      }) };
      if (rexFailure !== "anchor" && args.includes("ls")) {
        assert.ok(promptOpen, "Rex rotation holds Pi's idle-wake-suppressing prompt open");
        assert.equal(board.project("release").coordinator, id);
        assert.throws(() => board.claimCoordinator("release", competitor), /launch pending/);
        if (rexFailure === "window-new") return { code: 0, stdout: JSON.stringify({ sessions: [{ session_id: homeSession }] }) };
      }
      if (rexFailure === "window-new" && args.includes("window") && args.includes("new")) {
        const request = args.find(arg => arg.startsWith("PI_PROJECTS_LAUNCH=")).slice("PI_PROJECTS_LAUNCH=".length);
        attemptedLaunch = request.split(":");
        return { code: 1, stderr: "Window launch unconfirmed" };
      }
      return { code: 1, stderr: rexFailure === "anchor" ? "Rex anchor unavailable" : "Rex session list unavailable" };
    } });
  t.after(() => {
    hooks.get("session_shutdown")();
    board.close();
    for (const [key, value] of oldEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    if (oldHandoffs === undefined) delete globalThis[handoffKey]; else globalThis[handoffKey] = oldHandoffs;
    if (oldAlerts === undefined) delete globalThis[alertsKey]; else globalThis[alertsKey] = oldAlerts;
    if (oldBridge === undefined) delete globalThis[bridgeKey]; else globalThis[bridgeKey] = oldBridge;
    rmSync(dir, { recursive: true, force: true });
  });
  hooks.get("session_start")({}, ctx);
  assert.equal(alerts.get(id), untracked ? undefined : "project:release");
  alertsBound = true;
  liveConsumer = activeInbox(id);
  return { id, board, handoffs, alerts, errors, notices, digestPath, rexCalls, shutdown: hooks.get("session_shutdown"), command: value => commands.get("projects").handler(value, ctx),
    activeInbox,
    alertsAvailable: () => !requiresReopen && !promptOpen,
    setSavedAlertsConsumer(consumer) { persistedConsumer = consumer; },
    setActivity(nextIdle, nextPending) { idle = nextIdle; pending = nextPending; },
    coordinatorPrompt() {
      const event = { messageType: "user", systemPromptOptions: { sections: {} } };
      hooks.get("before_agent_start")(event, ctx);
      return event.systemPromptOptions.sections["pi-project"];
    },
    activeTools: () => activeTools,
    startSession,
    claimAttemptedLaunch() {
      const [next, launch] = attemptedLaunch;
      const chat = board.get(next);
      assert.ok(board.claim({ ...chat, launch, pid: process.pid, owner: "child" }));
      return next;
    } };

}

test("/projects attach reports the previous Alerts inbox before changing its consumer", async t => {
  const { id, board, alerts, notices, errors, command } = projectsBridgeFixture(t, { untracked: true, alertsEnv: "none" });
  await command("attach release");
  assert.deepEqual(errors, []);
  assert.equal(board.project("release").coordinator, id);
  assert.equal(alerts.get(id), "project:release");
  assert.ok(notices.some(message => message.includes(`switched from pi:${id} to project:release`) && message.includes("none are moved automatically") && message.includes("reopen the session")));
});

test("a restored coordinator warns when Projects changes the Alerts inbox, in either startup order", async t => {
  for (const alertsStartsLater of [false, true]) await t.test(alertsStartsLater ? "Projects first" : "Alerts first", t => {
    const { id, notices, alerts } = projectsBridgeFixture(t, { mode: "tui", alertsEnv: "none", alertsStartsLater });
    assert.equal(alerts.get(id), "project:release");
    assert.match(notices.join("\n"), new RegExp(`switched from pi:${id} to project:release.*none are moved automatically`));
  });
  await t.test("a saved override remains selected", t => {
    const { notices } = projectsBridgeFixture(t, { mode: "tui", alertsEnv: "none", alertsStartsLater: true, persistedConsumer: "team-inbox" });
    assert.doesNotMatch(notices.join("\n"), /PR alerts switched/);
  });
});

test("attaching with a saved Alerts inbox explains recovery after consumer default", async t => {
  const { command, notices, errors } = projectsBridgeFixture(t, { mode: "tui", untracked: true, persistedConsumer: "team-inbox" });
  await command("attach release");
  assert.deepEqual(errors, []);
  assert.match(notices.join("\n"), /consumer default.*Alerts pauses agent tools or wakes.*reopen the session/);
});

test("creating a project in a saved chat does not report an overridden Alerts inbox as active", async t => {
  const { command, notices, errors } = projectsBridgeFixture(t, { mode: "tui", untracked: true, persistedConsumer: "team-inbox" });
  await command("create release");
  assert.deepEqual(errors, []);
  assert.match(notices.join("\n"), /Project release saved/);
  assert.doesNotMatch(notices.join("\n"), /PR alerts: project:release/);
  assert.match(notices.join("\n"), /consumer default.*Alerts pauses agent tools or wakes.*reopen the session/);
});

test("/projects profile reads while busy but changes only after the session settles", async t => {
  const { command, board, setActivity, notices, errors } = projectsBridgeFixture(t);
  setActivity(false, false);
  await command("profile");
  assert.match(notices.at(-1), /autonomy profile: work-pr/);
  await command("profile research-only");
  setActivity(true, true);
  await command("profile research-only");
  assert.deepEqual(errors, Array(2).fill("Error: Wait for this chat to settle before changing its autonomy profile."));
  assert.equal(board.loop.settings("release").autonomy, "work-pr");
  setActivity(true, false);
  await command("profile research-only");
  assert.equal(board.loop.settings("release").autonomy, "research-only");
});

test("ordinary compaction keeps the transcript with either an empty or populated project board", async t => {
  const { id, handoffs, errors, board, command } = projectsBridgeFixture(t);
  assert.equal(handoffs.get(id), undefined);
  await command("task Preserve my constraints");
  assert.equal(board.work.tasks("release").length, 1);
  assert.deepEqual(errors, []);
  assert.equal(handoffs.get(id), undefined);
});

test("opted-in coordinator compaction refreshes its own digest and unbinds on rotation", async t => {
  const { id, handoffs, alerts, errors, board, digestPath, command } = projectsBridgeFixture(t, { optIn: "project" });
  const provider = handoffs.get(id);
  const initial = provider();
  assert.equal(initial.path, digestPath);
  writeFileSync(digestPath, "compaction must not render or rewrite this file");
  assert.deepEqual(provider(), initial);
  assert.equal(readFileSync(digestPath, "utf8"), "compaction must not render or rewrite this file");
  await command("task Retain this task");
  assert.match(provider().content, /Retain this task/);
  assert.match(readFileSync(digestPath, "utf8"), /Retain this task/);
  await command("rotate");
  const next = board.project("release").coordinator;
  assert.notEqual(next, id);
  assert.deepEqual(errors, []);
  assert.equal(provider(), undefined);
  assert.equal(handoffs.get(id), undefined);
  assert.equal(alerts.get(id), undefined, "the old chat's default is removed on session shutdown");
  assert.equal(handoffs.get(next), undefined, "an in-process switch cannot reuse the old session's compaction opt-in");
  assert.equal(alerts.get(next), "project:release");
});

test("Projects does not claim another session's compaction opt-in or remove another provider", async t => {
  await t.test("different opt-in session ID", t => {
    const { id, handoffs } = projectsBridgeFixture(t, { optIn: "other" });
    assert.equal(handoffs.get(id), undefined);
  });
  await t.test("pre-existing provider for the coordinator", t => {
    const other = () => ({ content: "Another provider" });
    const { id, handoffs, shutdown } = projectsBridgeFixture(t, { optIn: "project", existingProvider: other });
    assert.equal(handoffs.get(id), other);
    shutdown();
    assert.equal(handoffs.get(id), other);
  });
});

test("compaction falls back after a peer registry commit without reading or rewriting current.md", async t => {
  const { id, board, handoffs, digestPath, command, errors } = projectsBridgeFixture(t, { optIn: "project" });
  const provider = handoffs.get(id);
  await command("task Original task");
  assert.match(provider().content, /Original task/);
  const peer = new DatabaseSync(board.file);
  try {
    peer.prepare("UPDATE project_tasks SET title=? WHERE project=?").run("Peer update", "release");
  } finally { peer.close(); }
  const priorFile = readFileSync(digestPath, "utf8");
  assert.match(priorFile, /Original task/);
  assert.equal(provider(), undefined);
  assert.equal(readFileSync(digestPath, "utf8"), priorFile);
  await command("digest");
  assert.deepEqual(errors, []);
  assert.match(provider().content, /Peer update/);
});

test("cancelled rotation retains the coordinator's compaction and alert bindings", async t => {
  const { id, board, handoffs, alerts, errors, command, alertsAvailable } = projectsBridgeFixture(t,
    { mode: "tui", optIn: "project", cancelSwitch: true });
  const provider = handoffs.get(id);
  await command("rotate");
  assert.deepEqual(errors, []);
  assert.equal(board.project("release").coordinator, id);
  assert.equal(handoffs.get(id), provider);
  assert.equal(provider(), undefined, "the switch lease uses a peer connection; preserve the transcript");
  await command("digest");
  assert.ok(provider());
  assert.equal(alerts.get(id), "project:release");
  assert.equal(alertsAvailable(), true, "rollback did not switch the live inbox and trigger reopen recovery");
});

test("Projects shutdown clears the Alerts default without changing the outgoing live inbox", t => {
  const { id, alerts, alertsAvailable, shutdown } = projectsBridgeFixture(t, { mode: "tui", alertsEnv: "none" });
  assert.equal(alerts.get(id), "project:release");
  shutdown();
  assert.equal(alerts.get(id), undefined);
  assert.equal(alertsAvailable(), true, "Alerts may still be bound until its own shutdown hook runs");
});

test("the coordinator checks the active Alerts inbox before advising a watch", t => {
  const fixture = projectsBridgeFixture(t, { mode: "tui", persistedConsumer: "team-inbox" });
  assert.equal(fixture.alerts.get(fixture.id), "project:release", "the bridge default differs from the effective inbox");
  const overridden = fixture.coordinatorPrompt();
  assert.match(overridden, /using `team-inbox`, not the project's inbox `project:release`/);
  assert.match(overridden, /Do not register project watches.*`\/agent-pr-alerts consumer default`/);
  assert.doesNotMatch(overridden, /Call `agent_pr_watch`/);
  fixture.setSavedAlertsConsumer(undefined);
  const matching = fixture.coordinatorPrompt();
  assert.match(matching, /selected `project:release`.*cannot verify.*tools or wakes/);
  assert.doesNotMatch(matching, /agent_pr_watch/);
  assert.match(matching, /`\/agent-pr-alerts inbox`.*Only rely on Alerts tools after a read-only agent inbox call succeeds/);
  assert.match(matching, /Follow the Alerts recovery notice; reopen the session if required.*A fresh turn or a matching name alone does not confirm recovery/);
});

test("a matching consumer and active watch tool do not prove Alerts recovered after attachment", async t => {
  const fixture = projectsBridgeFixture(t, { mode: "tui", untracked: true, alertsEnv: "none" });
  await fixture.command("attach release");
  assert.deepEqual(fixture.errors, []);
  assert.equal(fixture.activeInbox(fixture.id), "project:release");
  assert.equal(fixture.alertsAvailable(), false);
  const prompt = fixture.coordinatorPrompt();
  assert.doesNotMatch(prompt, /agent_pr_watch/);
  assert.match(prompt, /\/agent-pr-alerts inbox.*reopen the session/);
});

test("the coordinator does not recommend an unavailable Alerts watch tool", async t => {
  for (const options of [{ mode: "rpc" }, { mode: "tui", watchTool: false }]) await t.test(options.mode, t => {
    const { coordinatorPrompt } = projectsBridgeFixture(t, options);
    const prompt = coordinatorPrompt();
    assert.doesNotMatch(prompt, /agent_pr_watch/);
    assert.match(prompt, options.mode === "rpc" ? /active Agent PR Alerts consumer is not verified/ : /cannot verify.*tools or wakes/);
  });
});

test("rotation refuses to strand saved PR alerts without a live Alerts binding", async t => {
  for (const consumer of ["project:release", "team-inbox"]) await t.test(consumer, async t => {
    const { id, board, errors, activeInbox, command } = projectsBridgeFixture(t, { mode: "rpc", persistedConsumer: consumer });
    assert.equal(activeInbox(id), "project:release", "without a live binding, the bridge reports the default");
    await command("rotate");
    assert.match(errors.join("\n"), /consumer default/);
    if (consumer === "team-inbox") assert.match(errors.join("\n"), /Reconcile your watches and unread deliveries/);
    assert.equal(board.project("release").coordinator, id);
  });
});

test("Rex failures before child launch retain the attached coordinator", async t => {
  for (const rexFailure of ["anchor", "before-launch"]) await t.test(rexFailure, async t => {
    const { id, board, handoffs, alerts, rexCalls, errors, command, alertsAvailable } = projectsBridgeFixture(t, { optIn: "project", rexFailure });
    await command("rotate");
    assert.match(errors.join("\n"), rexFailure === "anchor" ? /Rex anchor unavailable/ : /Rex session list unavailable/);
    assert.ok(rexCalls[0].includes("inspect"));
    assert.ok(rexCalls.at(-1).includes(rexFailure === "anchor" ? "inspect" : "ls"));
    assert.deepEqual(board.list("release").map(chat => chat.id), [id]);
    assert.equal(board.project("release").coordinator, id);
    assert.ok(handoffs.get(id)?.());
    assert.equal(alerts.get(id), "project:release");
    assert.equal(alertsAvailable(), true);
  });
});

test("an unconfirmed Rex launch retains old bindings until a delayed child claims", async t => {
  const fixture = projectsBridgeFixture(t, { optIn: "project", rexFailure: "window-new" });
  const { id, board, handoffs, alerts, errors, command, alertsAvailable, coordinatorPrompt, claimAttemptedLaunch, activeTools } = fixture;
  await command("rotate");
  assert.match(errors.at(-1), /Could not verify launch.*Window launch unconfirmed/);
  assert.equal(board.project("release").coordinator, id);
  assert.ok(handoffs.get(id)?.());
  assert.equal(alerts.get(id), "project:release");
  assert.equal(alertsAvailable(), true);
  assert.ok(activeTools().includes("project_delegation"));
  await command("rotate");
  assert.match(errors.at(-1), /rotation.*launch pending/);
  const next = claimAttemptedLaunch();
  assert.equal(board.project("release").coordinator, next);
  assert.equal(handoffs.get(id)?.(), undefined, "a stale compaction callback verifies current authority");
  assert.equal(coordinatorPrompt(), undefined, "the outgoing chat no longer gets the coordinator playbook");
  assert.equal(handoffs.has(id), false);
  assert.equal(alerts.get(id), `pi:${id}`);
  assert.equal(activeTools().includes("project_delegation"), false);
});

test("/projects rotation and attachment warn that unread project handoffs stay in the previous chat", async t => {
  for (const action of ["rotate", "attach"]) await t.test(action, async t => {
    const { id, board, notices, errors, command } = projectsBridgeFixture(t, { mode: "tui", untracked: action === "attach" });
    const previous = action === "rotate" ? id : randomUUID();
    if (action === "attach") {
      board.createProject("release", { id: previous, cwd: dirname(board.file), path: `${board.file}.former`, title: "Former coordinator" });
    }
    const sender = randomUUID();
    const old = board.get(previous);
    board.claim({ id: sender, owner: sender, pid: process.pid, cwd: old.cwd, path: `${old.path}.sender`, title: "Sender" });
    board.handoffs.send({ sender, owner: sender, project: "release", note: "Pending decision" });
    await command(action === "rotate" ? "rotate" : "attach release");
    assert.deepEqual(errors, []);
    assert.match(notices.join("\n"), /1 unread project handoff remains in the previous coordinator.*\/projects inbox/);
    assert.doesNotMatch(notices.join("\n"), /You can close this tab/);
    assert.equal(board.get(previous).unreadHandoffs, 1);
    assert.equal(board.get(board.project("release").coordinator).unreadHandoffs, 0);
  });
});

test("a reopened former coordinator suppresses either inherited project alert fallback", async t => {
  for (const alertsEnv of ["slug", "consumer"]) await t.test(alertsEnv, async t => {
    const { id, board, alerts, activeInbox, errors, command, shutdown, startSession, setSavedAlertsConsumer } = projectsBridgeFixture(t, { alertsEnv, mode: "tui" });
    await command("rotate");
    assert.deepEqual(errors, []);
    assert.notEqual(board.project("release").coordinator, id);
    shutdown();
    startSession(id);
    assert.equal(alerts.get(id), `pi:${id}`);
    await command("leave");
    assert.equal(board.get(id).project, null);
    assert.equal(alerts.get(id), `pi:${id}`, "leaving does not re-enable the former project's inherited inbox");
    shutdown();
    startSession(id);
    assert.equal(activeInbox(id), `pi:${id}`, "a detached former coordinator still suppresses the old project fallback");
    const other = randomUUID();
    board.createProject("other", { id: other, cwd: board.get(id).cwd, path: `${board.get(id).path}.other`, title: "Other" });
    await command("join other");
    assert.deepEqual(errors, []);
    assert.equal(board.get(id).project, "other");
    assert.equal(activeInbox(id), `pi:${id}`, "joining another project cannot re-enable a project fallback from prior membership");
    shutdown();
    setSavedAlertsConsumer("team-inbox");
    startSession(id);
    assert.equal(activeInbox(id), "team-inbox", "the old default is suppressed without overriding a saved inbox");
  });
});

test("joined chats keep an explicit Alerts inbox even with a matching project slug", async t => {
  const { id, board, activeInbox, errors, command, shutdown, startSession } = projectsBridgeFixture(t, { mode: "tui", alertsEnv: "explicit" });
  await command("rotate");
  assert.deepEqual(errors, []);
  assert.notEqual(board.project("release").coordinator, id);
  shutdown();
  startSession(id);
  assert.equal(activeInbox(id), "team-inbox");
});

test("/projects park shows a continuation for older ideas", async t => {
  const { id, board, errors, notices, command } = projectsBridgeFixture(t);
  // Park through the extension so the fixture uses the live coordinator's attachment token.
  for (let i = 0; i < 31; i++) await command(`park Idea ${i}`);
  assert.deepEqual(errors, []);
  await command("park");
  assert.match(notices.at(-1), /More: \/projects park --page 2/);
  await command("park --page 2");
  assert.equal(notices.at(-1).split("\n").length, 1);
  assert.match(notices.at(-1), /Idea /);
  assert.equal(board.project("release").coordinator, id);
});
