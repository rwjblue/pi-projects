import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage as say, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openWorker } from "./worker.ts";
import { expect, POLICY, workspace } from "./durable-protocol.ts";

const call = (name, args) => say(fauxToolCall(name, args), { stopReason: "toolUse" });
async function fixture(t, mode, responses) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "projects-worker-")));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const scope = { cwd, mode, policy: POLICY, workspace: workspace(cwd), id: randomUUID() };
  const worker = await openWorker(join(cwd, "host.sqlite"), scope, { models, onReport: console.error });
  t.after(async () => {
    await worker.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const command = async (kind, data = {}, expected) => ({ id: randomUUID(), worker: scope.id, kind,
    expected: expected ?? expect(await worker.inspect()), data });
  const dispatch = async () => worker.submit(await command("dispatch", { text: "Fixture brief", model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" }));
  async function until(check) {
    for (let i = 0; i < 150; i++) {
      await worker.tick();
      const view = await worker.inspect();
      if (await check(view)) return view;
      await delay(10);
    }
    assert.fail(JSON.stringify(await worker.inspect()));
  }
  return { cwd, faux, worker, command, dispatch, until };
}

test("a steer expires at a final answer; stale Stop cannot touch an explicit follow-up", async t => {
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  const { worker, command, dispatch, until, faux } = await fixture(t, "read-only", [
    () => first.promise, () => next.promise,
  ]);
  try {
    await dispatch();
    const initial = await until(s => s.run && faux.state.callCount === 1);
    const steer = await command("steer", { text: "This should never be sent" });
    assert.equal((await worker.submit(steer)).state, "queued");
    await worker.submit(await command("follow-up", { text: "Explicit follow-up" }));
    first.resolve(say("First settled"));
    const successor = await until(s => s.run && s.run !== initial.run && faux.state.callCount === 2);
    assert.equal((await worker.receipt(steer.id)).state, "expired");
    await assert.rejects(worker.submit(await command("stop", {}, expect(initial))), /changed/);
    assert.equal((await worker.inspect()).run, successor.run);
    assert.doesNotMatch(JSON.stringify(await worker.history()), /This should never be sent/);
  } finally { first.resolve(say("Done")); next.resolve(say("Done")); }
});

test("a report is wake-eligible only after its exact submission completes, and only while current", { timeout: 5000 }, async t => {
  const blocked = Promise.withResolvers();
  const report = (state, note) => call("project_report", { state, note });
  const { worker, command, dispatch, until } = await fixture(t, "read-only", [
    report("ready", "Written before Stop"), (_ctx, { signal }) => {
      if (signal.aborted) return say("Cancelled");
      signal.addEventListener("abort", () => blocked.resolve(say("Cancelled")), { once: true });
      return blocked.promise;
    },
    report("done", "Successful handback"), say("Settled"),
    say("Newer run with no report"),
    report("clear", "Cleared"), say("Settled"),
  ]);
  try {
    await dispatch();
    const active = await until(s => s.handbacks.length === 1 && s.run);
    assert.equal(await worker.settledHandback(active), undefined);
    await worker.submit(await command("stop"));
    assert.equal(await worker.settledHandback(await until(s => !s.run)), undefined);
    blocked.resolve(say("Cancelled"));
    await worker.submit(await command("send", { text: "Try again" }));
    const done = await until(s => s.handbacks.length === 2 && !s.run);
    assert.equal((await worker.settledHandback(done)).note, "Successful handback");
    await worker.submit(await command("send", { text: "Supersede" }));
    assert.equal(await worker.settledHandback(await until(s => !s.run)), undefined);
    await worker.submit(await command("send", { text: "Clear" }));
    assert.equal(await worker.settledHandback(await until(s => s.handbacks.length === 3 && !s.run)), undefined);
  } finally { blocked.resolve(say("Cancelled")); }
});

test("parked question, exact writability approval and denial, steer at tool boundary", async t => {
  let toolContext;
  const { worker, command, dispatch, until, cwd } = await fixture(t, "normal", [
    call("project_report", { state: "needs-you", note: "Which word?" }),
    call("write", { path: "allowed.txt", content: "approved" }),
    call("write", { path: "denied.txt", content: "bad" }),
    (ctx) => { toolContext = ctx; return call("project_report", { state: "ready", note: "Checked scratch files." }); },
    say("Complete"),
  ]);
  await dispatch();
  const q = await until(s => s.question?.kind === "question");
  const a = await command("answer", { answer: "Green" }, expect(q));
  const b = await command("answer", { answer: "Blue" }, expect(q));
  const race = await Promise.allSettled([worker.submit(a), worker.submit(b)]);
  assert.deepEqual(race.map(r => r.status), ["fulfilled", "rejected"]);
  assert.deepEqual(await worker.submit(a), race[0].value);
  let gate = await until(s => s.question?.kind === "permission");
  const steer = await command("steer", { text: "Steer within this run" });
  await worker.submit(steer);
  await assert.rejects(worker.submit(await command("decide", { allow: true }, expect(gate))), /changed/);
  gate = await worker.inspect();
  assert.deepEqual(gate.question.args, { path: "allowed.txt", content: "approved" });
  await worker.submit(await command("decide", { allow: true }));
  await until(s => s.question?.args.path === "denied.txt");
  await worker.submit(await command("decide", { allow: false }));
  const done = await until(s => !s.run && s.handbacks.length === 1);
  assert.equal(done.handbacks[0].note, "Checked scratch files.");
  assert.deepEqual(await worker.settledHandback(done), done.handbacks[0]);
  assert.equal((await worker.receipt(steer.id)).state, "applied");
  assert.equal(await readFile(join(cwd, "allowed.txt"), "utf8"), "approved");
  await assert.rejects(readFile(join(cwd, "denied.txt")), /ENOENT/);
  assert.match(JSON.stringify(toolContext), /Green/);
  assert.match(JSON.stringify(toolContext), /Steer within this run/);
  assert.doesNotMatch(JSON.stringify(toolContext), /Blue/);
});
