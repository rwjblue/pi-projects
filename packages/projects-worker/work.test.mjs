import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  assert.equal(task.owner, "release");
  assert.throws(() => store.work.saveTask("release", "stale", { id: task.id, status: "done" }), /coordinator/);
  assert.throws(() => store.work.saveTask("docs", "docs", { id: task.id, status: "in-flight" }), /task/);
  assert.throws(() => store.work.saveTask("release", "release", { id: task.id, status: "done" }), /verification/);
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
  const accepted = store.work.entryStatus("release", "release", entry.id.slice(0, 8), "accepted");
  assert.equal(accepted.status, "accepted");
  assert.throws(() => store.work.saveEntry("release", "release", { id: entry.id, body: "Silent change" }), /draft/);
  assert.equal(store.work.entryStatus("release", "release", entry.id, "superseded").status, "superseded");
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
