import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultFile, openRegistry, readRegistry } from "./client.ts";
import { ensureProjectsBin } from "./test/projects-bin.mjs";

ensureProjectsBin();

test("the registry honors portable per-user state locations", () => {
  assert.equal(defaultFile({}, "darwin", "/home/person"), "/home/person/.local/state/pi-projects-durable/durable-board.sqlite");
  assert.equal(defaultFile({ XDG_STATE_HOME: "/state" }, "linux", "/home/person"), "/state/pi-projects-durable/durable-board.sqlite");
  assert.equal(defaultFile({ XDG_STATE_HOME: "relative" }, "linux", "/home/person"), "/home/person/.local/state/pi-projects-durable/durable-board.sqlite");
  const local = String.raw`C:\Users\Person\AppData\Local`;
  assert.equal(defaultFile({ LOCALAPPDATA: local }, "win32", String.raw`C:\Users\Person`), `${local}\\pi-projects-durable\\durable-board.sqlite`);
  assert.equal(defaultFile({ PI_PROJECTS_DIR: "/test board" }, "linux", "/home/person"), "/test board/durable-board.sqlite");
  assert.throws(() => defaultFile({ PI_PROJECTS_DIR: "relative" }, "linux", "/home/person"), /absolute/);
});

test("readRegistry returns undefined without creating state when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-ro-"));
  try {
    const missing = join(dir, "nonexistent", "durable-board.sqlite");
    assert.equal(readRegistry(missing), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chat activity, prompt, report, and detach lifecycle persist via Rust binary", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-reg-"));
  const file = join(dir, "board.sqlite");
  const store = openRegistry({ file });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const session = (id, owner = id) =>
    store.claim({
      id,
      owner,
      pid: process.pid,
      cwd: dir,
      path: join(dir, `${id}.jsonl`),
      title: id,
      block: "block:test",
    });

  assert.equal(session("root"), true);
  assert.equal(session("child"), true);
  store.attach("demo", "root", true);
  store.attach("demo", "child");

  store.activity("child", "child", "working");
  store.prompt("child", "child", "Allow change?");
  assert.equal(store.get("child")?.state, "needs-you");
  store.prompt("child", "child", null);
  assert.equal(store.get("child")?.state, "working");

  const receipt = store.report("child", "child", "needs-you", "Which API version?");
  assert.ok(receipt);
  store.release("child", "child");
  assert.equal(store.get("child")?.state, "needs-you");
  assert.equal(store.get("child")?.reportNote, "Which API version?");

  store.detach("child");
  assert.equal(store.get("child")?.project, null);
  assert.equal(store.hasLeftProject("child", "demo"), true);
});
