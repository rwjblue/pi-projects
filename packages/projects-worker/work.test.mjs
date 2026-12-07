import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { openRegistry } from "./registry.ts";
import { projectSnapshot } from "./work.ts";

function fixture(t, now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), "pi-project-work-"));
  const file = join(dir, "board.sqlite");
  const store = openRegistry({ file, now });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const claim = (id, owner = id) => store.claim({ id, owner, cwd: dir, path: join(dir, id + ".jsonl"), title: id, pid: process.pid });
  for (const slug of ["release", "docs"]) { claim(slug); store.attach(slug, slug, true); }
  return { store, claim, file };
}
const createTask = (store) => store.work.saveTask("release", "release", {
  title: "Verify rollout", outcome: "Choose and verify a safe rollout.", nextAction: "Check two environments.",
});

test("tasks persist independently of chats, and only the owning coordinator can update them", (t) => {
  const { store, file } = fixture(t);
  const task = createTask(store);
  assert.equal(task.status, "planned");
  assert.equal(task.owner, "Coordinator");
  assert.throws(() => store.work.saveTask("release", "stale", { id: task.id, status: "done" }), /coordinator/);
  assert.throws(() => store.work.saveTask("docs", "docs", { id: task.id, status: "in-flight" }), /task/);
  assert.throws(() => store.work.saveTask("release", "release", { id: task.id, status: "done" }), /verification/i);
  const reopened = openRegistry({ file });
  try {
    assert.equal(projectSnapshot(reopened).projects.length, 2);
    assert.equal(projectSnapshot(reopened).tasks[0].id, task.id);
    assert.equal(projectSnapshot(reopened, "docs").tasks.length, 0);
  } finally { reopened.close(); }
});

test("archiving preserves work and project identity, excludes standalone chats, and blocks delayed launches", (t) => {
  let time = 1000;
  const { store, claim, file } = fixture(t, () => time);
  claim("standalone");
  claim("worker");
  store.attach("release", "worker");
  const task = createTask(store);
  const entry = store.work.saveEntry("release", "release", { title: "Decision", kind: "position", body: "Keep it.", task: task.id });
  const home = store.work.home("release");
  store.work.rememberHome("release", home.key, "rex-home");
  assert.throws(() => store.closeProject("worker", "worker"), /coordinator/);
  assert.throws(() => store.closeProject("release", "stale"), /coordinator/);
  assert.throws(() => store.closeProject("release", "release"), /other chats/);
  store.release("worker", "worker");

  const chat = store.get("worker");
  assert.equal(store.beginOpen(chat.id, "ticket"), true);
  assert.throws(() => store.closeProject("release", "release"), /other chats/);
  time += 60_001;
  assert.equal(store.closeProject("release", "release"), "release");
  assert.deepEqual(projectSnapshot(store).projects.map((project) => project.name), ["docs"]);
  assert.deepEqual(projectSnapshot(store).rows.map((row) => row.id), ["docs"]);
  assert.throws(() => store.attach("release", "standalone"), /archived/);
  assert.throws(() => store.work.saveTask("release", "release", { id: task.id, status: "done", verification: "Verified" }), /archived/);
  assert.equal(store.beginOpen(chat.id, "new-ticket"), false);

  const other = openRegistry({ file });
  try {
    const archive = projectSnapshot(other, "release", "archived");
    assert.equal(archive.projects[0].archivedAt, time);
    assert.equal(archive.tasks[0].id, task.id);
    assert.equal(archive.library[0].id, entry.id);
    assert.equal(archive.rows.find(({ id }) => id === "worker").project, "release");
    assert.equal(other.reopenProject("release"), true);
    assert.equal(store.project("release").coordinator, "release");
    assert.equal(store.work.home("release").session, "rex-home");
    const claimLaunch = { id: chat.id, owner: "late", cwd: chat.cwd, path: chat.path, title: chat.title, pid: process.pid };
    assert.equal(store.claim({ ...claimLaunch, launch: "ticket" }), false);
    assert.equal(store.beginOpen(chat.id, "new-ticket"), true);
    assert.equal(store.claim({ ...claimLaunch, launch: "new-ticket" }), true);
  } finally { other.close(); }
});

test("new project registration cannot replace an existing coordinator or leave orphan rows", (t) => {
  const { store } = fixture(t);
  const chat = { id: "new-coordinator", cwd: "/work", title: "fresh", path: "/work/log.jsonl" };
  assert.throws(() => store.createProject("release", chat), /already exists/);
  assert.equal(store.get(chat.id), undefined);
  store.createProject("fresh", chat);
  assert.equal(store.get(chat.id).attached, false);
  assert.equal(store.get(chat.id).project, "fresh");
  assert.throws(() => store.createProject("other", chat));
  assert.equal(store.project("other"), undefined);
});

test("an existing ordinary task link and report don't manufacture task completion", t => {
  const { store, claim, file } = fixture(t);
  const task = createTask(store);
  claim("linked");
  store.attach("release", "linked");
  const raw = new DatabaseSync(file);
  try { raw.prepare("INSERT INTO task_chats VALUES(?,?)").run("linked", task.id); }
  finally { raw.close(); }
  assert.equal(store.get("linked").task, task.id);
  store.activity("linked", "linked", "working");
  assert.throws(() => store.work.saveTask("release", "release", {
    id: task.id, status: "done", verification: "Verified",
  }), /settle/);
  store.activity("linked", "linked", "ready");
  assert.equal(projectSnapshot(store).tasks[0].status, "planned");
  store.report("linked", "linked", "needs-you", "Which environment?");
  assert.throws(() => store.work.saveTask("release", "release", { id: task.id, status: "done", verification: "Verified" }), /linked chat's question/);
  store.report("linked", "linked", "ready", "Staging passed");
  assert.equal(store.work.saveTask("release", "release", { id: task.id, status: "done", verification: "Staging and prod passed" }).status, "done");
});

test("a library draft has an explicit lifecycle and only links within its project", (t) => {
  const { store } = fixture(t);
  const task = createTask(store);
  const draft = { title: "Rollout design", kind: "design", body: "Use an opt-in preview.", task: task.id, source: "docs/rollout.md" };
  assert.throws(() => store.work.saveEntry("docs", "docs", draft), /task/);
  const entry = store.work.saveEntry("release", "release", draft);
  assert.equal(entry.status, "draft");
  assert.equal(entry.task, task.id);
  const accepted = store.work.entryStatus("release", "release", entry.id.slice(0, 8), "accepted", entry.revision);
  assert.equal(accepted.status, "accepted");
  assert.throws(() => store.work.saveEntry("release", "release", { id: entry.id, body: "Silent change" }), /draft/);
  assert.equal(store.work.entryStatus("release", "release", entry.id, "superseded", entry.revision).status, "superseded");
});

test("a layout operation excludes a second entrant", t => {
  const { store, file } = fixture(t);
  const peer = openRegistry({ file });
  try {
    const key = store.work.takeLayout("release", process.pid);
    assert.throws(() => peer.work.takeLayout("release", process.pid), /already in progress/);
    store.work.releaseLayout("release", key);
    peer.work.releaseLayout("release", peer.work.takeLayout("release", process.pid));
  } finally { peer.close(); }
});

test("keys, ordering, lane changes, and history commit together without dispatch", t => {
  const { store, claim } = fixture(t, () => 300);
  const first = createTask(store), later = createTask(store);
  assert.equal(first.label, "RE-1");
  assert.equal(later.label, "RE-2");
  assert.deepEqual(store.work.tasks("release").map(x => x.label), ["RE-1", "RE-2"]);
  assert.equal(store.work.reorderTask("release", "release", later.id, later.updated, later.rank, -1), true);
  assert.deepEqual(store.work.tasks("release").map(x => x.label), ["RE-2", "RE-1"]);
  assert.equal(store.work.task(later.id, "release").updated, later.updated);
  assert.throws(() => store.work.saveTask("release", "release", { id: later.id, status: "blocked", nextAction: "Choose" }), /Blocker/);
  assert.equal(store.work.history(later.id, "release").length, 2);
  const blocked = store.work.saveTask("release", "release", { id: later.label, status: "blocked", blocker: "Need data", nextAction: "Run check" });
  assert.throws(() => store.work.saveTask("release", "release", { id: blocked.id, status: "in-flight", expected: later.updated }), /changed/);
  claim("linked");
  store.attach("release", "linked");
  store.work.linkChat("release", "release", blocked.id, "linked", blocked.updated);
  const question = store.report("linked", "linked", "needs-you", "Which file?");
  assert.equal(store.work.task(blocked.id, "release").status, "blocked");
  assert.throws(() => store.work.saveTask("release", "release", { id: blocked.id, status: "done", verification: "Checks" }), /linked chat's question/);
  store.report("linked", "linked", "ready", "Checked the file.");
  const done = store.work.saveTask("release", "release", { id: blocked.id, status: "done", verification: "Tests pass" });
  assert.equal(done.verification, "Tests pass");
  assert.throws(() => store.work.saveTask("release", "release", { id: done.id, status: "planned" }), /Next action/);
  store.work.saveTask("release", "release", { id: done.id, status: "planned", nextAction: "Follow up" });
  const history = store.work.history(done.id, "release");
  assert.deepEqual(history.map(e => e.kind), ["create", "reorder", "move", "link", "needs-you", "ready", "move", "move"]);
  assert.equal(history[4].receipt, question);
});

test("two SQLite writers allocate stable plan ranks and unique task numbers", async t => {
  const { file, store } = fixture(t);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { openRegistry } from ${JSON.stringify(import.meta.resolve("./registry.ts"))};
    const store = openRegistry({ file: workerData.file, existing: true });
    try {
      parentPort.postMessage('ready');
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      const card = store.work.saveTask('release', 'release', { title: 'Concurrent task', outcome: 'Commit one card' });
      parentPort.postMessage(card.label);
    } finally { store.close(); }
  `;
  const children = Array.from({ length: 2 }, () => new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`),
    { workerData: { file, gate: gate.buffer } }));
  try {
    await Promise.all(children.map(child => once(child, "message")));
    const labels = Promise.all(children.map(child => once(child, "message")));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    assert.deepEqual((await labels).flat().sort(), ["RE-1", "RE-2"]);
    assert.deepEqual(store.work.tasks("release").map(card => [card.label, card.rank]), [["RE-1", 1], ["RE-2", 2]]);
  } finally { await Promise.all(children.map(child => child.terminate())); }
});

test("a stale idle or ready projection cannot close over a pending native launch or retired assignment", t => {
  const { store, claim, file } = fixture(t, () => 500);
  const task = createTask(store);
  claim("linked");
  store.attach("release", "linked");
  store.work.linkChat("release", "release", task.id, "linked", task.updated);
  store.report("linked", "linked", "ready", "Prior work complete.");
  store.release("linked", "linked");
  assert.ok(store.beginOpen("linked", "new-launch"));
  const close = () => store.work.saveTask("release", "release", { id: task.id, status: "done", verification: "Tests pass" });
  assert.throws(close, /settle/);
  assert.equal(store.get("linked").state, "ready");
  store.cancelOpen("linked", "new-launch");
  const raw = new DatabaseSync(file);
  try { raw.prepare("UPDATE chats SET mode='read-only' WHERE id='linked'").run(); }
  finally { raw.close(); }
  assert.throws(close, /retired assignment/);
  assert.equal(store.work.task(task.id, task.project).status, "planned");
});

test("editing drafts preserves bytes and stale acceptance cannot accept a replacement", t => {
  const { store } = fixture(t, () => 123);
  const create = body => store.work.saveEntry("release", "release", { kind: "design", title: "Plan", body });
  const original = create("original"), draft = create("version one");
  store.work.entryStatus("release", "release", original.id, "accepted", 1);
  const latest = store.work.saveEntry("release", "release", { id: draft.id, body: "version two" });
  const accept = (revision, replaces = 1) => store.work.entryStatus("release", "release", draft.id, "accepted", revision,
    { id: original.id, revision: replaces });
  assert.throws(() => accept(1), /revision changed/);
  assert.throws(() => accept(2, 4), /revision to replace changed/);
  assert.equal(store.work.entry(original.id, "release").status, "accepted");
  assert.equal(accept(2).status, "accepted");
  assert.equal(latest.revision, 2);
  assert.equal(store.work.entry(draft.id, "release", 1).body, "version one");
  assert.equal(store.work.entry(draft.id, "release", 1).status, "draft");
  assert.equal(store.work.entry(original.id, "release", 1).status, "superseded");
  const report = store.work.saveEntry("release", "release", { kind: "report", title: "Checks", body: "All pass." });
  assert.equal(report.status, "published");
  assert.throws(() => store.work.entryStatus("release", "release", report.id, "accepted", 1), /Accept a draft/);
});

test("HTML requires inert, attribute-free markup and a readable fallback", t => {
  const { store } = fixture(t);
  const save = (body, fallback) => store.work.saveEntry("release", "release", { title: "Layout", kind: "report", format: "html", body, fallback });
  for (const content of ["<img src=/etc/passwd>", "<script>alert(1)</script>", "<svg></svg>", "<form></form>",
    "<p onClick=x>hi</p>", "<!-->broken", "<link rel=stylesheet href=https://example.com/x>", "<p>< style>"]) {
    assert.throws(() => save(content, "Fallback"), /static HTML/);
  }
  assert.throws(() => save("<p>Simple</p>"), /Text fallback/);
  assert.equal(save("<!doctype html><html><h1>Layout</h1><table><tr><td>Task &lt;7</td></tr></table></html>", "Layout: task <7").revision, 1);
});
