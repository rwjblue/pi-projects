import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openRegistry } from "./registry.ts";
import { workspace } from "./durable-protocol.ts";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "projects-inbox-")));
  const file = join(dir, "board.sqlite");
  const marker = join(dir, "coordinator-inbox.changed");
  let clock = 1000, hostAlive = true;
  const now = () => clock;
  const host = 987654;
  const alive = pid => pid === process.pid || (pid === host && hostAlive);
  const db = openRegistry({ file, now, alive });
  const peer = openRegistry({ file, now, alive });
  t.after(() => { db.close(); peer.close(); rmSync(dir, { recursive: true, force: true }); });
  const attach = (id, owner = id) => db.claim({ id, owner, pid: process.pid, cwd: dir, path: join(dir, id + ".jsonl"), title: id });
  attach("root");
  db.attach("release", "root", true);
  attach("other");
  db.attach("other", "other", true);
  const task = db.work.saveTask("root", "root", { title: "Preview", outcome: "A verified rollout" });
  const worker = (title, durable = false) => {
    const spec = { parent: "root", key: title, title, mode: "normal", task: task.id };
    if (durable) return db.reserveWorkers({ ...spec, model: { provider: "fixture", modelId: "mock" },
      workspace: workspace(dir) }, [{ title, brief: "Verify the preview" }], "root")[0].id;
    const { id } = db.reserve(spec);
    assert.equal(attach(id), true);
    return id;
  };
  const final = (id, note) => {
    db.activity(id, id, "working");
    const report = db.report(id, id, "ready", note);
    db.settleNative(id, id, report, randomUUID());
    return report;
  };
  return { db, peer, marker, task, attach, worker, final, now, host,
    advance: ms => { clock += ms; }, hostDied: () => { hostAlive = false; } };
}

test("native results are committed before one empty hint, even with no coordinator", async t => {
  const { db, peer, marker, attach, worker } = fixture(t);
  const id = worker("Native");
  db.release("root", "root");
  db.activity(id, id, "working");
  const report = db.report(id, id, "ready", "Final evidence");
  assert.equal(peer.inbox.hasPending("root"), false);
  const hint = Promise.withResolvers();
  const unlisten = peer.inbox.listen(() => hint.resolve(peer.inbox.hasPending("root")));
  const timeout = setTimeout(() => hint.reject(new Error("Missing hint")), 4000);
  try {
    // macOS installs the directory watch asynchronously. The receiver scans
    // on attach for publications during that window; exercise the live path here.
    await delay(100);
    db.settleNative(id, id, report, "final-branch-leaf");
    assert.equal(await hint.promise, true);
    assert.equal(readFileSync(marker, "utf8"), "");
  } finally { clearTimeout(timeout); unlisten(); }
  assert.equal(peer.inbox.claim("root", "root", "offline", []), false);
  assert.equal(attach("root", "new"), true);
  assert.deepEqual(peer.inbox.read("root", "new", []).map(r => r.report), [report]);
  assert.equal(peer.inbox.claim("root", "stale", "invalid", []), false);
  assert.equal(peer.inbox.claim("other", "other", "wrong-project", []), false);
  assert.equal(peer.inbox.claim("root", "new", "already-in-branch", [report]), false);
  assert.equal(peer.inbox.claim("root", "new", "attempt", []), true);
  assert.equal(db.inbox.claim("root", "new", "duplicate", []), false);
  assert.deepEqual(peer.inbox.delivery("root", "new", "attempt", []).map(r => r.report), [report]);
  assert.deepEqual(peer.inbox.delivery("root", "new", "attempt", [report]), []);
  db.release("root", "new");
  assert.equal(attach("root", "replacement"), true);
  assert.deepEqual(peer.inbox.delivery("root", "replacement", "attempt", []), []);
  assert.equal(peer.inbox.claim("root", "replacement", "no-replay", []), false);
  assert.deepEqual(peer.inbox.read("root", "replacement", []).map(r => r.report), [report], "abandoned attempt stays on the human path");
  db.report(id, id, "done", "Manual superseding annotation");
  assert.deepEqual(peer.inbox.read("root", "replacement", []), []);
  assert.equal(db.get(id).reportNote, "Manual superseding annotation");
});

test("a lost hint, board acknowledgement, archive and reopen don't rewrite attempt history", t => {
  const { db, marker, worker, final } = fixture(t);
  mkdirSync(marker); // Atomic replacement fails, but cannot roll back a committed result.
  const id = worker("Native");
  const report = final(id, "Deliver on attachment");
  const { updated } = db.get(id);
  assert.equal(db.seen(id, updated, report), true);
  db.release(id, id);
  assert.equal(db.closeProject("root", "root"), "release");
  assert.equal(db.inbox.claim("root", "root", "archived", []), false);
  assert.deepEqual(db.inbox.read("root", "root", []), []);
  db.reopenProject("release");
  assert.equal(db.inbox.claim("root", "root", "reopened", []), true);
  assert.deepEqual(db.inbox.delivery("root", "root", "reopened", []).map(r => r.report), [report]);
});

test("a projection that can't publish its event rolls back the board and signals nothing", t => {
  const { db, marker, worker, now, host } = fixture(t);
  const id = worker("Durable", true);
  const sql = new DatabaseSync(db.file);
  try {
    sql.exec("CREATE TRIGGER fault BEFORE INSERT ON coordinator_inbox BEGIN SELECT RAISE(ABORT, 'projection failure'); END");
    const handback = { id: randomUUID(), state: "done", note: "Committed in the worker", run: randomUUID(), submission: 1, createdAt: now() };
    const project = () => db.durable.project(id, { rev: 1, handbacks: [handback] }, host, handback);
    assert.throws(project, /projection failure/);
    assert.equal(db.get(id).reportId, null);
    assert.equal(db.inbox.hasPending("root"), false);
    assert.throws(() => readFileSync(marker), { code: "ENOENT" });
    sql.exec("DROP TRIGGER fault");
    project();
    assert.equal(db.get(id).reportId, handback.id);
    assert.equal(db.inbox.hasPending("root"), true);
  } finally { sql.close(); }
});

test("batches are oldest first, at most eight, and byte bounded", t => {
  const { db, worker, final, advance } = fixture(t);
  const ids = Array.from({ length: 10 }, (_, i) => {
    advance(1);
    return final(worker("worker " + i), "a short result");
  });
  assert.equal(db.inbox.claim("root", "root", "first", []), true);
  assert.deepEqual(db.inbox.delivery("root", "root", "first", []).map(r => r.report), ids.slice(0, 8));
  assert.equal(db.inbox.claim("root", "root", "second", []), true);
  assert.deepEqual(db.inbox.delivery("root", "root", "second", []).map(r => r.report), ids.slice(8));
  const large = Array.from({ length: 4 }, (_, i) => final(worker("large " + i), "🌊".repeat(1500)));
  assert.equal(db.inbox.claim("root", "root", "limited", []), true);
  assert.deepEqual(db.inbox.delivery("root", "root", "limited", []).map(r => r.report), large.slice(0, 2));
});

test("Durable projection deduplicates exact sources and suppresses legacy, superseded and expired updates", t => {
  const { db, marker, worker, now, host, advance, hostDied } = fixture(t);
  const id = worker("Durable", true);
  const run = randomUUID();
  const handback = { id: randomUUID(), state: "done", note: "Final", run, submission: 1, createdAt: now() };
  const view = { rev: 1, run: null, question: null, handbacks: [], failure: null };
  const project = (v, settled) => db.durable.project(id, { ...view, ...v }, host, settled);
  const read = () => db.inbox.read("root", "root", []);
  project({ handbacks: [{ id: randomUUID(), state: "ready", note: "Legacy" }] });
  assert.deepEqual(read(), []);
  project({ handbacks: [handback], run });
  assert.deepEqual(read(), [], "saving a tool result is not settling the submission");
  project({}, handback);
  assert.deepEqual(read().map(r => r.report), [handback.id]);
  writeFileSync(marker, "not replaced");
  project({}, handback);
  assert.equal(readFileSync(marker, "utf8"), "not replaced");
  assert.equal(db.inbox.claim("root", "root", "exact", []), true);
  const newRun = randomUUID(), q = { id: randomUUID(), task: 7, run: newRun, kind: "permission", name: "write",
    args: { path: "private.txt", content: "Exact secret arguments" }, createdAt: now(), deadline: now() + 50 };
  project({ question: q, run: newRun });
  assert.deepEqual(db.inbox.delivery("root", "root", "exact", []), [], "claim cannot disclose the superseded result");
  assert.deepEqual(read().map(({ kind, report, note }) => ({ kind, report, note })), [
    { kind: "approval", report: q.id, note: "Approval required: write" },
  ]);
  assert.doesNotMatch(JSON.stringify(read()), /private.txt|secret arguments/);
  assert.equal(db.inbox.claim("root", "root", "approval", []), true);
  advance(50);
  assert.deepEqual(db.inbox.delivery("root", "root", "approval", []), [], "expiry is checked again even before the pump notices");
  const next = { ...q, id: randomUUID(), deadline: now() + 50 };
  project({ question: next, run: newRun });
  assert.equal(read().length, 1);
  hostDied();
  assert.deepEqual(read(), [], "no wake for a blocker projected by a dead host");
  project({ run: newRun });
  assert.equal(db.inbox.hasPending("root"), false, "resolution invalidates the event without deleting its fence");
});
