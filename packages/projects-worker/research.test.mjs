import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage as say, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { digest, expect, researchGrant, researchTarget, validateResearch, workerRequest, workspace } from "./durable-protocol.mjs";
import { openRegistry } from "./registry.mjs";
import { startHost } from "./host.mjs";

const model = { provider: "faux", modelId: "faux-1" };
const grant = researchGrant([{ id: "notes", text: "CAPTURED: fixture text only." }]);
const call = (name, args) => say(fauxToolCall(name, args), { stopReason: "toolUse" });
const code = source => call("codemode", { code: source });
const hostTest = (name, run) => test(name, { skip: process.platform === "win32", timeout: 15_000 }, run);
const results = ctx => ctx.messages.filter(m => m.role === "toolResult");

async function fixture(t, responses, options) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pdr-")));
  const file = join(cwd, "s", "board.sqlite");
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = openRegistry({ file, now });
  const parent = randomUUID(), owner = "owner";
  let host;
  t.after(async () => {
    await host?.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, "notes"), "NOT CAPTURED: private path fixture.");
  symlinkSync("notes", join(cwd, "link"));
  store.claim({ id: parent, owner, cwd, path: join(cwd, "parent.jsonl"), pid: process.pid, title: "Parent" });
  store.attach("research", parent, true);
  const task = store.work.saveTask(parent, owner, { title: "Research", status: "in-flight", outcome: "Fixture" });
  const requests = [];
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const target = researchTarget(models.getModel(model.provider, model.modelId));
  const [{ id: worker }] = store.reserveWorkers({ parent, key: "dispatch", task: task.id, mode: "read-only", model,
    thinkingLevel: "off", workspace: workspace(cwd), cwd, research: grant, target, taskRevision: task.updated },
  [{ title: "Worker", brief: "Read the captured notes." }], owner);
  const binding = store.durable.binding(worker);
  faux.setResponses(responses.map(response => ctx => { requests.push(ctx); return typeof response === "function" ? response(ctx) : response; }));
  const start = async (researchFixture = true) => { host = await startHost(file, { models, researchFixture, now, onError: () => {}, ...options }); };
  await start();
  const req = (op, data = {}) => workerRequest(file, { op, worker, ...data });
  const inspect = () => req("inspect");
  const dispatch = () => req("apply", { id: binding.dispatch });
  const update = () => store.work.saveTask(parent, owner, { id: task.id, nextAction: "Updated revision." });
  const save = (kind, view, data) => {
    const id = randomUUID();
    store.durable.save({ id, worker, kind, expected: expect(view), data }, { parent, owner });
    return req("apply", { id });
  };
  const settled = async () => {
    for (let i = 0; i < 650; i++) {
      const view = await inspect();
      if (!view.run) return view;
      await delay(15);
    }
    assert.fail(JSON.stringify(await inspect()));
  };
  return { requests, dispatch, settled, update, inspect, save, req, binding, store, worker, models, file,
    advance: ms => { offset += ms; },
    stopHost: async () => { await host.close(); host = undefined; }, start };
}

test("research grants are immutable, literal, bounded and versioned", () => {
  for (const input of [{ id: "../file", text: "text" }, { id: "valid", path: "some-file" }, { id: "valid", text: "\x1b" }]) {
    assert.throws(() => researchGrant([input]));
  }
  assert.throws(() => researchGrant([grant.inputs[0], grant.inputs[0]]), /distinct/);
  assert.throws(() => researchGrant(Array.from({ length: 4 }, (_, i) => ({ id: "id" + i, text: "é".repeat(3000) }))), /byte limit/);
  assert.throws(() => validateResearch({ ...grant, version: 0 }), /Unknown/);
  assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.inputs) && Object.isFrozen(grant.inputs[0]));
});

hostTest("the normal host neither advertises nor opens research, including saved dispatches", async t => {
  const fx = await fixture(t, []);
  await fx.stopHost();
  await fx.start(false);
  const capabilities = await fx.req("ping");
  assert.equal(capabilities.ready, true);
  assert.equal(Object.hasOwn(capabilities, "research"), false);
  await assert.rejects(fx.dispatch(), /research workers are disabled/i);
  await assert.rejects(fx.inspect(), /research workers are disabled/i);
  assert.deepEqual(fx.requests, []);
});

hostTest("only codemode can read approved text; only the model can report", async t => {
  const fx = await fixture(t, [
    call("research_text", { id: "notes" }),
    call("read", { path: "notes" }),
    code(`
      text(ALL_TOOLS.map(x => x.name));
      text([typeof fetch, typeof process, typeof require, typeof models].join(','));
      for (const name of ['project_report','bash','read','write','edit','codemode','mcp__docs']) {
        try { await tools[name]({}); text('unexpected:' + name); } catch { text('denied:' + name); }
      }
      for (const id of ['../notes', 'link', '.']) {
        try { await tools.research_text({id}); } catch { text('path denied:' + id); }
      }
      text(await tools.research_text({id:'notes'}));
    `),
    call("project_report", { state: "ready", note: "Checked captured text." }), say("Done"),
  ]);
  assert.equal((await fx.dispatch()).state, "applied");
  const view = await fx.settled();
  assert.equal(view.failure, null);
  assert.equal(view.handbacks[0]?.note, "Checked captured text.");
  const [direct, read, script] = results(fx.requests.at(-1));
  assert.equal(direct.isError, true);
  assert.equal(read.isError, true);
  assert.equal(script.isError, false, JSON.stringify(script));
  const result = JSON.stringify(script.content);
  assert.match(result, /CAPTURED: fixture text only/);
  assert.match(result, /undefined,undefined,undefined,undefined/);
  for (const name of ["project_report", "bash", "read", "write", "edit", "codemode", "mcp__docs"]) assert.ok(result.includes(`denied:${name}`));
  for (const part of ["../notes", "link", "."]) assert.ok(result.includes(`path denied:${part}`));
  assert.doesNotMatch(result, /unexpected:/);
  assert.doesNotMatch(JSON.stringify(fx.requests), /NOT CAPTURED/);
});

hostTest("host caps script time, nested calls, and returned data; no output files or saved script store", async t => {
  const fx = await fixture(t, [
    code(`store('test','PRIVATE_STORE'); text('x'.repeat(40000)); return 'RETURN_MARKER'.repeat(10000);`),
    code(`text(load('test') ?? 'EMPTY_STORE'); for (let i=0;i<40;i++) await tools.research_text({id:'notes'});`),
    code(`// @options: {"timeout_ms":300000}\nwhile (true) {}`),
    code(`while (true) {}`),
    say("Done"),
  ]);
  await fx.dispatch();
  const view = await fx.settled();
  assert.equal(view.failure, null);
  const out = results(fx.requests.at(-1));
  const [size, calls, override, time] = out;
  assert.equal(size.isError, false, JSON.stringify(size));
  assert.ok(Buffer.byteLength(JSON.stringify(size.content)) < 9000);
  assert.doesNotMatch(JSON.stringify(size), /PRIVATE_STORE|RETURN_MARKER|fullOutputPath/);
  assert.equal(calls.isError, true);
  assert.match(JSON.stringify(calls.content), /EMPTY_STORE/);
  assert.match(JSON.stringify(calls.content), /call budget/);
  assert.equal(override.isError, true);
  assert.match(JSON.stringify(override.content), /must be the first line/);
  assert.equal(time.isError, true);
  assert.match(JSON.stringify(time.content), /timed out/i);
});

hostTest("revoked task cannot read during a run or send another model request", async t => {
  const turn = Promise.withResolvers();
  const fx = await fixture(t, [() => turn.promise, say("Done")]);
  try {
    await fx.dispatch();
    fx.update();
    turn.resolve(code(`text(await tools.research_text({id:'notes'}));`));
    const view = await fx.settled();
    assert.equal(view.failure, "faulted");
    assert.equal(fx.requests.length, 1, "no second model request after revocation");
    const history = JSON.stringify(await fx.req("history", { after: 0 }));
    assert.match(history, /research assignment changed/);
    assert.doesNotMatch(history, /CAPTURED/);
    assert.throws(() => fx.save("send", view, { text: "Try again." }), /assignment changed/);
  } finally { turn.resolve(say("Stopped")); }
});

hostTest("dispatch expiry and model drift fail before the first provider request", async t => {
  const expired = await fixture(t, []);
  expired.advance(16 * 60_000);
  await assert.rejects(expired.dispatch(), /approval expired/);
  assert.deepEqual(expired.requests, []);
  const drifted = await fixture(t, []);
  drifted.models.setProvider(fauxProvider().provider);
  await assert.rejects(drifted.dispatch(), /model destination/);
  assert.deepEqual(drifted.requests, []);
});

hostTest("research questions survive a detached host; stale task recovery is refused but Stop works", async t => {
  const fx = await fixture(t, [call("project_report", { state: "needs-you", note: "Which approved output?" })]);
  await fx.dispatch();
  let view;
  for (let i = 0; i < 120 && !(view = await fx.inspect()).question; i++) await delay(15);
  assert.ok(view.question);
  await fx.stopHost();
  await fx.start();
  const parked = await fx.inspect();
  assert.equal(parked.paused, true);
  assert.equal(parked.question.id, view.question.id);
  await fx.req("history", { after: 0 });
  assert.equal(fx.requests.length, 1);
  fx.update();
  assert.throws(() => fx.save("recover", parked, { action: "resume" }), /assignment changed/);
  assert.equal((await fx.save("stop", parked, {})).state, "applied");
  assert.equal((await fx.inspect()).run, null);
  assert.equal(fx.requests.length, 1);
});

hostTest("no model request before the exact board receipt; lookup and attach reads do not retry", async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const fx = await fixture(t, [say("Unexpected model request")], {
    admissionBoundary: async () => {
      entered.resolve();
      await release.promise;
      throw new Error("Simulated loss before the board receipt");
    },
  });
  const command = fx.store.durable.intent(fx.binding.dispatch).command;
  assert.equal(command.data.scopeHash, digest(fx.binding.scope));
  const lost = assert.rejects(fx.dispatch(), /Simulated loss/);
  try {
    await entered.promise;
    assert.ok((await fx.inspect()).run);
    assert.deepEqual(fx.requests, []);
  } finally { release.resolve(); }
  await lost;
  assert.equal((await fx.settled()).failure, "faulted");
  await fx.stopHost();
  await fx.start();
  assert.equal((await fx.req("receipt", { id: fx.binding.dispatch })).state, "applied");
  assert.equal((await fx.inspect()).run, null);
  await fx.req("history", { after: 0 });
  assert.deepEqual(fx.requests, []);
});
