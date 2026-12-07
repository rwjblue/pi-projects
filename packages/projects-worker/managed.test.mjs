import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createManagedLaunch, managedLedger, managedSocket, openManaged } from "./managed-authority.ts";
import { readManagedAssignment } from "./managed-inspect.ts";
import { startManagedHost } from "./managed-host.ts";
import { sendManaged } from "./managed-wire.ts";
import { runManagedTool } from "./managed-tools.ts";
import { pinnedModel, pinnedTransport } from "./managed-model.ts";
import { openRegistry } from "./registry.ts";
import { digest } from "./durable-protocol.ts";

const unix = { skip: process.platform === "win32", timeout: 15_000 };
const objective = "Check the scratch file and report exact evidence.";
const writer = { title: "Writer", brief: "Writer brief", tools: ["write"] };
const inspector = { title: "Inspector", brief: "Inspector brief", tools: ["read"] };

async function fixture(t, { preset = "local", clock = Date.now, onRequest } = {}) {
  const tmp = realpathSync(mkdtempSync("/tmp/pma-")), cwd = join(tmp, "checkout"), dir = join(tmp, "m");
  mkdirSync(cwd);
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const payload = JSON.parse(Buffer.concat(body));
      requests.push(payload);
      const reply = onRequest ? await onRequest(payload, res) : { content: "Settled." };
      if (!reply) return;
      res.end(JSON.stringify({ choices: [{ message: reply, finish_reason: reply.tool_calls ? "tool_calls" : "stop" }] }));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const store = createManagedLaunch({ dir, cwd, preset, objective, minutes: 1, now: clock,
    target: { url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: "local-test" } });
  const other = openManaged(dir, clock);
  const hosts = [], children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    }
    for (const host of hosts.reverse()) await host.close();
    other.close(); store.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  });
  return { dir, tmp, cwd, store, other, requests,
    send: (input, timeout) => sendManaged(managedSocket(dir), input, timeout),
    async host(options) { const host = await startManagedHost(dir, undefined, { now: clock, ...options }); hosts.push(host); return host; },
    spawnHost(hooks) {
      const source = `import { startManagedHost } from ${JSON.stringify(new URL("./managed-host.ts", import.meta.url).href)};
        await startManagedHost(${JSON.stringify(dir)}, undefined, ${hooks});`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      child.stdout.resume(); child.stderr.resume(); children.push(child);
      return child;
    } };
}
const one = (store, spec = writer) => store.reserve(randomUUID(), [spec])[0];
test("read-only inspection keeps the exact managed worker identity without preparing or starting it", unix, async t => {
  const { store, dir, requests } = await fixture(t);
  store.bindHost(randomUUID(), false);
  const run = one(store, inspector);
  const before = store.status();
  const saved = readManagedAssignment(dir);
  assert.equal(saved.launch, store.launch.id);
  assert.deepEqual(saved.runs, [{ ...before[0], brief: inspector.brief }]);
  assert.equal(saved.runs[0].id, run.id);
  assert.deepEqual(store.status(), before);
  assert.equal(existsSync(managedSocket(dir)), false);
  assert.equal(existsSync(join(dir, `${run.id}.sqlite`)), false);
  assert.deepEqual(requests, []);
});

const apply = w => ({ op: "apply", worker: w.id, intent: w.command.id });
const receipt = w => ({ id: w.command.id, run: w.command.id, worker: w.id, kind: "dispatch", state: "applied", hash: digest(w.command) });
const modelCall = (name, args) => ({ content: null, tool_calls: [{ id: `call-${randomUUID()}`, type: "function",
  function: { name, arguments: JSON.stringify(args) } }] });
async function eventually(check, why, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = await check(); if (value) return value; await delay(25); }
  assert.fail(why);
}

// Exercise the actual SQLite fence from independent connections. The model
// and runner callbacks below only occur after the exact host start.
test("managed batch is atomic, cannot widen a role, and one writer occupies the pinned checkout", unix, async t => {
  const { dir, cwd, store, other } = await fixture(t);
  assert.throws(() => openRegistry({ file: managedLedger(dir) }), /ordinary Projects cannot attach/i);
  assert.throws(() => openRegistry({ file: join(dir, "durable-board.sqlite") }), /ordinary Projects cannot attach/i);
  assert.throws(() => one(store), /no live/);
  store.bindHost(randomUUID(), false);
  assert.throws(() => store.reserve("batch", [inspector, { ...writer, tools: ["read", "invented"] }]), /ceiling/);
  assert.throws(() => store.reserve("batch", [writer, { ...writer, title: "Other writer" }]), /Only one managed writer/);
  assert.deepEqual(store.status(), []);
  const [w, r] = store.reserve("batch", [writer, inspector]);
  assert.equal(w.scope.cwd, cwd);
  assert.equal(w.scope.parent, store.launch.coordinator);
  assert.equal(w.scope.task, store.launch.task);
  assert.equal(w.scope.managed.objective, objective);
  assert.deepEqual(store.reserve("batch", [writer, inspector]).map(x => [x.id, x.created]), [[w.id, false], [r.id, false]]);
  assert.throws(() => store.reserve("batch", [writer]), /another assignment/);
  assert.throws(() => store.start(w.id, receipt(w)), /No new matching preparation/);
  assert.throws(() => other.begin(w.id, "effect", "write", "scratch"), /No open/);
  assert.throws(() => one(other), /Only one managed writer/);
  assert.equal(store.claimPreparation(w.id, w.command.id), true);
  assert.throws(() => store.start(w.id, { ...receipt(w), hash: digest("some other intent") }), /No new matching/);
  store.start(w.id, receipt(w));
  assert.throws(() => other.begin(w.id, "shell", "bash", "true"), /ceiling/);
  other.begin(w.id, "effect", "write", "scratch");
  store.cut(w.id, "Stop wins next admission");
  assert.throws(() => other.begin(w.id, "next", "model", "model"), /No open/);
  assert.equal(other.finish(w.id, false), false, "Pending effect keeps writer slot");
  assert.throws(() => one(other), /Only one managed writer/);
  assert.throws(() => other.discard(w.id, "wrong"), /exact uncertain/);
  other.discard(w.id, "effect");
  other.discard(w.id, "effect");
  assert.equal(one(store).created, true);
});

for (const close of ["stop", "revoke", "narrow", "expire", "checkout"] ) {
  test(`${close} winning after Durable preparation blocks first send and duplicate apply`, unix, async t => {
    let time = Date.now();
    const { cwd, store, other, requests, host, send } = await fixture(t, { clock: () => time });
    const preparing = Promise.withResolvers(), release = Promise.withResolvers();
    await host({ beforeStart() { preparing.resolve(); return release.promise; } });
    const w = one(store);
    await assert.rejects(send({ ...apply(w), intent: randomUUID() }), /does not match/);
    const result = assert.rejects(send(apply(w)), /No new matching|revoked|expired|checkout|does not exist|ceiling|ENOENT/i);
    try {
      await preparing.promise;
      assert.equal(store.status()[0].state, "prepared");
      if (close === "stop") await send({ op: "stop", worker: w.id });
      if (close === "revoke") other.revoke();
      if (close === "narrow") other.narrow(["read"]);
      if (close === "expire") time += 60_001;
      if (close === "checkout") { renameSync(cwd, cwd + "-elsewhere"); mkdirSync(cwd); }
    } finally { release.resolve(); }
    await result;
    await eventually(() => store.status()[0].state === "stopped", "Closed preparation was not settled");
    if (close !== "revoke" && close !== "expire" && close !== "checkout") assert.equal((await send(apply(w))).state, "stopped");
    assert.deepEqual(requests, []);
    assert.equal(store.status()[0].report, null);
  });
}

test("losing an apply response does not restart, and detach does not cancel an admitted run", unix, async t => {
  const preparing = Promise.withResolvers(), start = Promise.withResolvers(), first = Promise.withResolvers(), finish = Promise.withResolvers();
  const { store, send, host, requests } = await fixture(t, { onRequest: async (payload) => {
    if (payload.messages.at(-1).role === "user") {
      first.resolve(); await finish.promise;
      return modelCall("project_report", { state: "done", note: "Finished after detach." });
    }
    return { content: "Settled." };
  } });
  await host({ beforeStart() { preparing.resolve(); return start.promise; } });
  const w = one(store, inspector);
  try {
    const lost = assert.rejects(send(apply(w), 250), /didn't confirm delivery/);
    await preparing.promise;
    await lost;
    start.resolve(); await first.promise;
    assert.equal((await send(apply(w))).state, "started");
    store.detach();
    assert.throws(() => one(store, inspector), /no live managed coordinator/i);
    finish.resolve();
    await eventually(() => store.status()[0].report, "An already admitted worker could not finish while detached");
    assert.equal(requests.length, 2);
  } finally { start.resolve(); finish.resolve(); }
});

test("a needs-you answer is run-bound and does not renew a finite grant", unix, async t => {
  let time = Date.now();
  const { store, host, send, requests } = await fixture(t, { clock: () => time, onRequest: payload =>
    payload.messages.at(-1).role === "user" ? modelCall("project_report", { state: "needs-you", note: "Which scratch case?" }) : { content: "Answered." } });
  await host();
  const w = one(store, inspector);
  await send(apply(w));
  const blocker = await eventually(() => store.status()[0].blocker, "No projected parked blocker");
  assert.match(blocker.note, /Which scratch case/);
  await assert.rejects(send({ op: "answer", worker: w.id, question: randomUUID(), text: "The first." }), /No matching/);
  await send({ op: "answer", worker: w.id, question: blocker.question, text: "The first." });
  await eventually(() => store.status()[0].state === "completed", "Exact answer did not continue the original worker");
  assert.equal(requests.length, 2);
  const parked = one(store, inspector);
  await send(apply(parked));
  const late = await eventually(() => store.status({ id: parked.id })[0].blocker, "Second worker did not park");
  time = store.launch.expires;
  await assert.rejects(send({ op: "answer", worker: parked.id, question: late.question, text: "Too late." }), /expired|No live|No matching/);
  await eventually(() => store.status({ id: parked.id })[0].state === "stopped", "Expiry did not terminate the parked worker");
  assert.equal(requests.length, 3);
});

for (const boundary of ["after-tool", "final-answer"]) {
  test(`steering is exact-run only at ${boundary}`, unix, async t => {
    const sent = Promise.withResolvers(), release = Promise.withResolvers();
    const steer = "Use the exact check output.";
    const { cwd, store, host, send, requests } = await fixture(t, { onRequest: async payload => {
      if (payload.messages.length && payload.messages.at(-1).content === inspector.brief) {
        sent.resolve();
        await release.promise;
        return boundary === "after-tool" ? modelCall("read", { path: "scratch.txt" }) : { content: "Answered." };
      }
      assert.equal(payload.messages.at(-1).content, steer);
      assert.match(payload.messages.find(m => m.role === "tool")?.content ?? "", /scratch evidence/);
      return { content: "Checked." };
    } });
    writeFileSync(join(cwd, "scratch.txt"), "scratch evidence\n");
    await host();
    const w = one(store, inspector);
    const request = { op: "steer", worker: w.id, run: w.command.id, text: steer };
    let receipt;
    try {
      await send(apply(w));
      await sent.promise;
      await assert.rejects(send({ ...request, run: randomUUID() }), /No matching/);
      receipt = await send(request);
      assert.equal(receipt.state, "queued");
    } finally { release.resolve(); }
    await eventually(() => store.status()[0].state === "completed", "Worker did not settle");
    const view = await send({ op: "inspect", worker: w.id });
    assert.deepEqual(view.steering, [{ id: receipt.id, state: boundary === "after-tool" ? "applied" : "expired" }]);
    assert.equal(requests.length, boundary === "after-tool" ? 2 : 1, "Steering cannot become a new run");
    await assert.rejects(send(request), /No open|No matching/);
  });
}

test("a newly reserved run refuses a pre-existing Durable file instead of adopting it", unix, async t => {
  const { dir, store, host, send, requests } = await fixture(t);
  await host();
  const w = one(store);
  const file = join(dir, w.id + ".sqlite");
  writeFileSync(file, "retired context");
  await assert.rejects(send(apply(w)), /EEXIST/);
  await eventually(() => store.status()[0].state === "stopped", "Failed preparation was not closed");
  assert.equal(readFileSync(file, "utf8"), "retired context");
  assert.deepEqual(requests, []);
});

test("Stop winning between an admitted tool effect and its return prevents the next send", unix, async t => {
  const atEffect = Promise.withResolvers(), finishEffect = Promise.withResolvers();
  const { cwd, store, other, host, send, requests } = await fixture(t, { onRequest: () =>
    modelCall("write", { path: "once.txt", content: "already happened" }) });
  await host({ effectBoundary() { atEffect.resolve(); return finishEffect.promise; } });
  const w = one(store);
  try {
    await send(apply(w));
    await atEffect.promise;
    await send({ op: "stop", worker: w.id });
    assert.equal(store.status()[0].operation.kind, "write");
    assert.throws(() => one(other), /Only one managed writer/);
    assert.equal(readFileSync(join(cwd, "once.txt"), "utf8"), "already happened");
  } finally { finishEffect.resolve(); }
  await eventually(() => store.status()[0].state === "stopped", "Stop did not settle after the admitted effect returned");
  assert.equal(requests.length, 1);
  assert.equal(one(other).created, true);
});

for (const boundary of ["prepared", "write", "send", "network"]) {
  test(`host loss at ${boundary} never re-arms or replays; cleanup and exact discard remain local`, unix, async t => {
    const { cwd, tmp, store, host, send, requests, spawnHost } = await fixture(t, {
      onRequest: (payload, res) => {
        if (boundary === "network") { res.socket.destroy(); return; }
        if (boundary === "send") return; // Leave the request in flight when the worker process dies.
        return modelCall("write", { path: "written.txt", content: "one write\n" });
      },
    });
    const boundaryReached = join(tmp, "boundary");
    const blockingHook = `async () => { process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(boundaryReached)}, 'reached'); await new Promise(() => {}); }`;
    const child = spawnHost(boundary === "prepared" ? `{beforeStart: ${blockingHook}}` : boundary === "write" ? `{effectBoundary: ${blockingHook}}` : "{}");
    await eventually(() => send({ op: "ping" }).catch(() => null), "Managed child host did not start");
    const w = one(store);
    const reply = send(apply(w)).catch(() => null);
    await eventually(() => boundary === "network" ? store.status()[0].state === "uncertain" :
      boundary === "send" ? requests.length && store.status()[0].operation?.kind === "model" : existsSync(boundaryReached), "Crash boundary was not reached");
    const end = once(child, "exit"); child.kill("SIGKILL"); await end; await reply;
    const seen = requests.length;
    if (boundary === "write") {
      // Cleanup does not need to open prior worker history at all.
      const file = join(store.dir, w.id + ".sqlite");
      renameSync(file, file + ".saved");
      writeFileSync(file, "not a worker store");
    }
    await assert.rejects(host(), /Wrong host mode/);
    await host({ cleanup: true });
    const old = await send({ op: "inspect", worker: w.id });
    assert.equal(old.report, null);
    await assert.rejects(send(apply(w)), /only inspect and clean up/);
    await assert.rejects(send({ op: "send", worker: w.id, text: "again" }), /No live|No matching/);
    assert.throws(() => one(store), /no live managed coordinator/i);
    if (boundary === "prepared") {
      assert.equal(seen, 0);
      await eventually(() => store.status()[0].state === "stopped", "Prepared run was not stopped");
    } else {
      assert.equal(seen, 1);
      const marker = old.uncertainOperation;
      assert.equal(marker?.kind, ["send", "network"].includes(boundary) ? "model" : "write");
      await assert.rejects(send({ op: "discard", worker: w.id, marker: "wrong" }), /exact uncertain/);
      await send({ op: "discard", worker: w.id, marker: marker.id });
      await send({ op: "discard", worker: w.id, marker: marker.id });
      assert.equal(store.status()[0].state, "discarded");
    }
    assert.equal(requests.length, seen, "No send or tool reran during restart/inspection/discard");
    if (boundary === "write") assert.equal(readFileSync(join(cwd, "written.txt"), "utf8"), "one write\n");
  });
}

test("transport refuses a changed model destination before its effect fence", unix, async t => {
  const { store, requests } = await fixture(t);
  const target = store.launch.destination, stream = pinnedTransport(target, undefined), model = pinnedModel(target);
  const no = () => assert.fail("No handoff permitted for this destination");
  for (const override of [{ baseUrl: target.url.replace("127.0.0.1", "localhost") }, { id: "other-model" }, { provider: "other-provider" }]) {
    const response = await stream({ ...model, ...override }, { messages: [] }, undefined, { begin: no, returned: no, interrupted: no }).result();
    assert.equal(response.stopReason, "error");
    assert.match(response.errorMessage, /destination changed/);
  }
  assert.deepEqual(requests, []);
});

test("certified file executors bound edit's read phase and reject special files and state aliases", unix, async t => {
  const { cwd, dir, tmp } = await fixture(t);
  const run = (name, args) => runManagedTool(name, cwd, args, [dir, join(cwd, ".pi")]);
  const file = managedLedger(dir);
  const before = readFileSync(file);
  symlinkSync(dir, join(cwd, "state-dir"));
  symlinkSync(file, join(cwd, "db-symbolic"));
  linkSync(file, join(cwd, "db-hard"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "config"), "profile");
  assert.equal(spawnSync("/usr/bin/mkfifo", [join(cwd, "fifo")]).status, 0);
  symlinkSync("fifo", join(cwd, "fifo-link"));
  for (const path of ["fifo", "fifo-link"]) await assert.rejects(run("read", { path }), /regular|special/);
  for (const path of [file, "state-dir/managed.sqlite", "db-symbolic", "db-hard", "fifo", "fifo-link", ".pi/config"]) {
    await assert.rejects(run("edit", { path, oldText: "profile", newText: "NO" }), /mutation|regular|special|aliases/);
    await assert.rejects(run("write", { path, content: "NO" }), /mutation|regular|special|aliases/);
  }
  writeFileSync(join(cwd, "large"), "x".repeat(256 * 1024 + 1));
  for (const name of ["read", "edit"]) await assert.rejects(run(name, { path: "large", ...(name === "edit" ? { oldText: "x", newText: "y" } : {}) }), /bound/);
  writeFileSync(join(cwd, "binary"), Buffer.from([0, 255]));
  await assert.rejects(run("edit", { path: "binary", oldText: "x", newText: "y" }), /bounded text/);
  await run("write", { path: "code", content: "original\n" });
  await run("edit", { path: "code", oldText: "original", newText: "changed" });
  assert.equal(await run("read", { path: "code", offset: 1, limit: 1 }), "changed");
  writeFileSync(join(tmp, "elsewhere"), "Inspect is not a read sandbox");
  assert.match(await run("read", { path: join(tmp, "elsewhere") }), /not a read sandbox/);
  assert.deepEqual(readFileSync(file), before);
});
