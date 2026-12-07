import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openRegistry, upgradeRegistry } from "./registry.ts";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-project-handoffs-"));
  const file = join(dir, "board.sqlite");
  const store = openRegistry({ file });
  const peer = openRegistry({ file });
  t.after(() => { peer.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = (id, owner = id) =>
    store.claim({ id, owner, cwd: "/checkout", path: `/test/${id}.jsonl`, title: id, pid: process.pid });
  for (const id of ["release", "build", "standalone"]) session(id);
  store.attach("release", "release", true);
  store.attach("build-tools", "build", true);
  return { store, peer, session, file };
}

test("independent projects can exchange a message and reply without joining each other", (t) => {
  const { store, peer, session } = fixture(t);
  peer.release("build", "build");
  const question = store.handoffs.send({ sender: "release", owner: "release", project: "build-tools", note: "Can you verify the build?" });
  assert.equal(peer.get("build").unreadHandoffs, 1);
  assert.equal(peer.get("build").attached, false, "delivery does not need an attached recipient");
  assert.equal(peer.get("build").state, "idle", "a message is not a task or a project status change");
  session("build", "reopened");
  assert.deepEqual(peer.handoffs.page("build", "reopened").rows.map(({ id }) => id), [question.id]);
  assert.throws(() => peer.handoffs.page("build", "build"), /attachment/);
  assert.throws(() => store.handoffs.pending("build", "build", []), /attachment/);
  const reply = peer.handoffs.send({ sender: "build", owner: "reopened", replyTo: question.id.slice(0, 8), note: "Verified." });
  assert.equal(reply.replyTo, question.id);
  assert.equal(reply.recipient, "release");
  assert.equal(store.handoffs.page("release", "release").rows[0].note, "Verified.");
  assert.equal(store.handoffs.page("release", "release", true).rows[0].id, question.id);
  assert.equal(store.get("build").project, "build-tools");
  assert.equal(store.get("release").project, "release");
});

test("a coordinator can reply to a standalone chat without moving it into the project", (t) => {
  const { store } = fixture(t);
  const report = store.handoffs.send({ sender: "standalone", owner: "standalone", project: "release", note: "One finding.\nNo blockers." });
  assert.equal(report.senderProject, null);
  assert.equal(report.note, "One finding.\nNo blockers.");
  assert.throws(() => store.handoffs.send({ sender: "build", owner: "build", replyTo: report.id, note: "Not mine." }), /incoming handoff/);
  assert.equal(store.handoffs.markRead("build", "build", report.id), false);
  const answer = store.handoffs.send({ sender: "release", owner: "release", replyTo: report.id, note: "Thanks." });
  assert.equal(answer.recipient, "standalone");
  assert.equal(store.get("standalone").project, null);
  assert.equal(store.handoffs.page("standalone", "standalone").rows[0].id, answer.id);
});

test("reading a handoff does not remove next-turn delivery; transcript receipts dedupe it", (t) => {
  const { store } = fixture(t);
  const spec = { sender: "build", owner: "build", project: "release", note: "Verified.", key: "call-1" };
  const sent = store.handoffs.send(spec);
  assert.equal(store.handoffs.send(spec).id, sent.id, "the same tool call cannot duplicate a message");
  assert.throws(() => store.handoffs.send({ ...spec, note: "Different text." }), /different/);
  assert.equal(store.handoffs.markRead("release", "release", sent.id), true);
  assert.equal(store.get("release").unreadHandoffs, 0);
  assert.deepEqual(store.handoffs.pending("release", "release", []).map(({ id }) => id), [sent.id]);
  assert.deepEqual(store.handoffs.pending("release", "release", [sent.id]), []);
  assert.throws(() => store.handoffs.send({ ...spec, project: "missing" }), /No project/);
  assert.throws(() => store.handoffs.send({ ...spec, owner: "stale" }), /attachment/);
  assert.throws(() => store.handoffs.send({ ...spec, project: "build-tools" }), /same chat/);
});

test("turn context is bounded oldest first; inbox pages newest first", (t) => {
  const { store } = fixture(t);
  const ids = Array.from({ length: 35 }, (_, n) =>
    store.handoffs.send({ sender: "build", owner: "build", project: "release", note: `Sample ${n}` }).id);
  const delivered = (receipts) => store.handoffs.pending("release", "release", receipts).map(({ id }) => id);
  assert.deepEqual(delivered([]), ids.slice(0, 8));
  assert.deepEqual(delivered(ids.slice(0, 8)), ids.slice(8, 16));
  const first = store.handoffs.page("release", "release");
  assert.deepEqual(first.rows.map(({ id }) => id), ids.slice(-30).reverse());
  store.handoffs.send({ sender: "standalone", owner: "standalone", project: "release", note: "New arrival" });
  const older = store.handoffs.page("release", "release", false, first.older);
  assert.deepEqual(older.rows.map(({ id }) => id), ids.slice(0, -30).reverse());
  assert.equal(older.older, null);
});

test("sender attachment and confirmed recipient are checked again at send time", (t) => {
  const { store } = fixture(t);
  const spec = { sender: "build", owner: "build", project: "release", note: "Verified." };
  assert.equal(store.handoffs.preview(spec).recipient, "release");
  assert.throws(() => store.handoffs.send(spec, "wrong-recipient"), /destination changed/);
  store.release("build", "build");
  assert.throws(() => store.handoffs.send(spec, "release"), /attachment/);
  assert.equal(store.get("release").unreadHandoffs, 0);
});

test("upgrading a PRD1 board that predates handoffs preserves membership", t => {
  const dir = mkdtempSync(join(tmpdir(), "projects-old-handoffs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "board.sqlite");
  const initial = openRegistry({ file });
  initial.createProject("release", { id: "release", path: "/example/log.jsonl", cwd: dir, title: "Coordinator" });
  initial.close();
  const old = new DatabaseSync(file);
  try { old.exec("DROP TABLE handoffs; PRAGMA application_id=0x50524431; PRAGMA user_version=0;"); }
  finally { old.close(); }
  upgradeRegistry(join(dir, "backup.sqlite"), { file });
  const migrated = openRegistry({ file });
  try {
    assert.equal(migrated.get("release").project, "release");
    assert.equal(migrated.get("release").unreadHandoffs, 0);
    migrated.claim({ id: "standalone", owner: "standalone", pid: process.pid, cwd: dir, path: "/example/standalone.jsonl", title: "Review" });
    migrated.handoffs.send({ sender: "standalone", owner: "standalone", project: "release", note: "After upgrade" });
    assert.equal(migrated.get("release").unreadHandoffs, 1);
  } finally { migrated.close(); }
});
