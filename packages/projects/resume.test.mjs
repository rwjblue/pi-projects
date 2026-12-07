import assert from "node:assert/strict";
import { test } from "node:test";
import { resumePath } from "./resume.ts";

const saved = { path: "/work/session.jsonl", attached: false, mode: null };
const opts = { chat: saved, idle: true, exists: () => true };

test("outside Rex, select the saved transcript for the current terminal", () => {
  assert.equal(resumePath(opts), saved.path);
});

test("reject busy, occupied, retired or missing conversations", () => {
  assert.throws(() => resumePath({ ...opts, idle: false }), /current turn/);
  assert.throws(() => resumePath({ ...opts, chat: { ...saved, attached: true } }), /already open/);
  for (const mode of ["read-only", "normal"]) {
    assert.throws(() => resumePath({ ...opts, chat: { ...saved, mode } }), /Retired worker chats cannot be resumed/);
  }
  assert.throws(() => resumePath({ ...opts, exists: () => false }), /no saved transcript/);
});
