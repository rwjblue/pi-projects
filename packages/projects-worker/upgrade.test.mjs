import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openRegistry, readRegistry, upgradeRegistry } from "./registry.ts";
import { projectSnapshot } from "./work.ts";

function oldBoard(t) {
  const dir = mkdtempSync(join(tmpdir(), "projects-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "registry.sqlite"), backup = join(dir, "backup.sqlite");
  const seed = openRegistry({ file });
  for (const project of ["pi-projects", "paper-plans"]) {
    seed.createProject(project, { id: project, title: project, cwd: dir, path: join(dir, `${project}.jsonl`) });
  }
  seed.claim({ id: "paper-plans", pid: process.pid, owner: "owner", title: "Archive", cwd: dir, path: join(dir, "paper-plans.jsonl") });
  seed.handoffs.send({ sender: "paper-plans", owner: "owner", project: "pi-projects", note: "Keep this addressed message." });
  seed.closeProject("paper-plans", "owner");
  seed.release("paper-plans", "owner");
  seed.close();
  const raw = new DatabaseSync(file);
  raw.exec(`DROP TABLE task_history; DROP TABLE task_cards; DROP TABLE task_sequences; DROP TABLE library_revisions;
    PRAGMA application_id=0x50524431; PRAGMA user_version=0;`);
  // Reverse creation and update order. UUIDs, not mutable recency, determine imported numbers.
  const insert = raw.prepare(`INSERT INTO project_tasks VALUES (?,'pi-projects',?,'Verify rollout','planned','Coordinator','Try preview',NULL,?)`);
  const first = "00000000-0000-4000-8000-000000000001", second = "00000000-0000-4000-8000-000000000002";
  insert.run(second, "Second", 501);
  insert.run(first, "First", 500);
  raw.prepare(`INSERT INTO project_library VALUES ('dddddddd-0000-4000-8000-000000000001','paper-plans',NULL,'Archived decision','design','accepted','Body bytes','docs/old.md',121)`).run();
  raw.exec(`INSERT INTO chats (id,title,cwd,project,mode,request,digest,activity,updated)
    VALUES ('old-run','Retired','/fixture','pi-projects','read-only','dispatch-123','immutable-scope-hash','queued',22);`);
  raw.prepare("INSERT INTO task_chats VALUES ('old-run',?)").run(first);
  raw.prepare("INSERT INTO task_chats VALUES ('paper-plans',?)").run(first);
  raw.close();
  return { file, backup, dir, first, second };
}

const marker = db => db.prepare("PRAGMA application_id").get().application_id;

test("browse cannot initialize a registry, and ordinary reads do not upgrade PRD1", t => {
  const { dir, file } = oldBoard(t);
  const missing = join(dir, "missing", "board.sqlite");
  assert.equal(readRegistry({ file: missing }), undefined);
  assert.equal(existsSync(join(dir, "missing")), false);
  const before = readFileSync(file);
  assert.throws(() => readRegistry({ file }), /offline upgrade/);
  assert.throws(() => openRegistry({ file }), /offline upgrade/);
  assert.deepEqual(readFileSync(file), before);
});

test("explicit upgrade preserves identities, old data and typed scope boundaries", t => {
  const { file, backup, first, second } = oldBoard(t);
  upgradeRegistry(backup, { file });
  const before = new DatabaseSync(backup, { readOnly: true }), after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(marker(before), 0x50524431);
    assert.equal(marker(after), 0x50524432, "a PRD1 writer rejects the new application format");
    for (const table of ["project_tasks", "project_library", "chats", "task_chats", "archived_projects", "handoffs"]) {
      assert.deepEqual(after.prepare(`SELECT * FROM ${table}`).all(), before.prepare(`SELECT * FROM ${table}`).all());
    }
  } finally { after.close(); before.close(); }
  const store = readRegistry({ file });
  try {
    const [a, b] = [store.work.task(first, "pi-projects"), store.work.task(second, "pi-projects")];
    assert.equal(a.label, "PP-1");
    assert.equal(b.label, "PP-2");
    assert.equal(store.work.task("pp-1", "pi-projects").id, a.id);
    assert.equal(store.work.task("00000000-0000-4000-8000-000000000001", "pi-projects").updated, 500);
    assert.equal(store.work.history(a.id, a.project)[0].kind, "import");
    assert.equal(store.get("paper-plans").task, null);
    assert.equal(store.get("old-run"), undefined);
    assert.equal(store.get("pi-projects").unreadHandoffs, 1);
    const archive = projectSnapshot(store, "paper-plans", "archived");
    assert.equal(archive.library[0].body, undefined, "index doesn't load bytes");
    assert.equal(store.work.entry(archive.library[0].id, "paper-plans", 1).body, "Body bytes");
    assert.throws(() => store.reopenProject("paper-plans"), /readonly/i);
  } finally { store.close(); }
});

test("migration rejects live owners and rolls back import failures without changing the format", t => {
  const { file, backup } = oldBoard(t);
  const raw = new DatabaseSync(file);
  try {
    raw.prepare("UPDATE chats SET owner='running', pid=? WHERE id='pi-projects'").run(process.pid);
    assert.throws(() => upgradeRegistry(backup, { file }), /Close attached Pi/);
    assert.equal(existsSync(backup), false);
    raw.exec("UPDATE chats SET owner=NULL,pid=NULL; CREATE TABLE task_sequences(unexpected TEXT);");
    assert.throws(() => upgradeRegistry(backup, { file }), /no such column: project/);
    assert.equal(marker(raw), 0x50524431);
    assert.equal(raw.prepare("SELECT name FROM sqlite_schema WHERE name='task_cards'").get(), undefined);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM project_tasks").get().n, 2);
  } finally { raw.close(); }
});
