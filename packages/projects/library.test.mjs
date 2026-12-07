import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findLeaf, materialize, openDocumentInLeaf } from "./library.ts";
import { publicationTurn } from "./publication.ts";

const rexId = (kind, n) => `${kind}:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session = rexId("session", 1), window = rexId("window", 1), anchor = rexId("block", 1);
const html = { id: rexId("entry", 1).slice(6), project: "docs", title: "../../Layout.html", revision: 1,
  format: "html", body: "<!doctype html><h1>Layout proof</h1>", fallback: "Layout proof" };

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "projects-documents-")));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "board.sqlite");
  return { dir, file };
}

const unix = { skip: process.platform === "win32" };
test("viewer copies are stable, private, immutable, and reject unsafe paths/content", unix, t => {
  const { dir, file } = fixture(t);
  const path = materialize(file, html);
  assert.equal(path, join(dir, "documents", html.id, "1", "layout-html.html"));
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8"), html.body);
  assert.equal(materialize(file, html), path);
  assert.throws(() => materialize(file, { ...html, body: "Different bytes" }), /not the saved/);
  assert.throws(() => materialize(file, { ...html, revision: 2, body: "<script>unsafe</script>" }), /static HTML/);
  assert.throws(() => materialize(file, { ...html, id: "../../escape" }), /Cannot materialize/);
  rmSync(path);
  const unrelated = join(dir, "unrelated");
  writeFileSync(unrelated, html.body, { mode: 0o600 });
  symlinkSync(unrelated, path);
  assert.throws(() => materialize(file, html));
  assert.equal(readFileSync(unrelated, "utf8"), html.body);
  symlinkSync(dir, join(dir, "documents", html.id, "2"));
  assert.throws(() => materialize(file, { ...html, revision: 2 }), /private, local directories/);
});

test("Leaf opens only a direct local file with focus=false and a live local anchor", unix, async t => {
  const { dir, file } = fixture(t);
  let remote = false, active = true;
  const created = [];
  const pane = { block_id: anchor, placement: "placed", window_id: window, host_id: "host", flavor: "com.superlogical.terminal.shell" };
  const exec = async args => {
    if (args[0] === "whoami") return { endpoint: "unix:///fixture.sock", host_id: "host" };
    if (args[0] === "block") return { session_id: session, block: { ...pane, host_id: remote ? "remote" : "host" } };
    if (args[0] === "api") return { session_id: session, revision: 1, active_window_id: window,
      windows: [{ window_id: window, focused_block_id: anchor, layers: [{ kind: "tiled", layout: { block_id: anchor }, blocks: [pane] }] }] };
    assert.equal(args[0], "split");
    created.push(args);
    return { block_id: rexId("block", 3) };
  };
  const open = options => openDocumentInLeaf({ exec, anchor, file, entry: html, leafPath: async () => "/opt/bin/leaf", active: () => active,
    ...options });
  assert.equal(await open({ leafPath: async () => undefined }), false);
  assert.equal(existsSync(join(dir, "documents")), false);
  remote = true;
  await assert.rejects(open(), /remote/);
  remote = false;
  assert.equal(await open({ leafPath: async () => { active = false; return "/opt/bin/leaf"; } }), false);
  active = true;
  assert.equal(await open(), true);
  assert.equal(created.length, 1);
  const [args] = created;
  assert.ok(args.includes("--focus=false") && args.includes("--shell=none"));
  assert.deepEqual(args.slice(-3), ["/opt/bin/leaf", "open", materialize(file, html)]);
});

test("Leaf path detection needs only the document reader, not WebKit", unix, async t => {
  const { dir } = fixture(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const leaf = join(bin, "leaf");
  writeFileSync(leaf, '#!/bin/sh\nif [ "$1" = --version ]; then echo "leaf 0.20.3"; else exit 9; fi\n', { mode: 0o700 });
  assert.equal(await findLeaf({ PATH: bin }), leaf);
  assert.equal(await findLeaf({ PATH: "." }), undefined);
});

test("publication must originate in idle interactive or RPC input, not a user-shaped background turn", () => {
  const turn = publicationTurn();
  for (const [source, messageType, idle, human] of [["rpc", "user", true, true], ["interactive", "user", true, true],
    ["extension", "user", true, false], ["interactive", "custom", true, false], ["interactive", "user", false, false]]) {
    turn.input({ source, text: "Save a plan" }, idle);
    turn.start({ messageType, prompt: "Save a plan" });
    assert.equal(turn.human(), human);
    turn.start({ messageType: "user", prompt: "Save a plan" });
    assert.equal(turn.human(), false, "one input cannot grant a second turn");
  }
  turn.input({ source: "interactive", text: "Different prompt" }, true);
  turn.start({ messageType: "user", prompt: "Save a plan" });
  assert.equal(turn.human(), false);
  turn.reset();
});
