import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRegistry } from "@rwjblue/pi-projects-worker/registry";
import projects from "./projects.ts";

test("an untracked chat can't first join as idle while Pi is streaming or has queued messages", async t => {
  const dir = mkdtempSync(join(tmpdir(), "projects-membership-"));
  const previous = process.env.PI_PROJECTS_DIR;
  process.env.PI_PROJECTS_DIR = dir;
  const board = openRegistry();
  const id = randomUUID(), path = join(dir, "chat.jsonl");
  const hooks = new Map(), commands = new Map(), errors = [];
  let idle = true, pending = false;
  const ctx = { mode: "rpc", cwd: dir, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => id, getSessionFile: () => path, getSessionName: () => "Chat" },
    ui: { notify: (message, type) => { if (type === "error") errors.push(message); } } };
  projects({ on: (name, fn) => { hooks.set(name, fn); }, registerCommand: (name, command) => { commands.set(name, command); },
    registerTool() {}, registerMessageRenderer() {}, getActiveTools: () => [], setActiveTools() {} });
  t.after(() => {
    hooks.get("session_shutdown")();
    board.close();
    if (previous === undefined) delete process.env.PI_PROJECTS_DIR;
    else process.env.PI_PROJECTS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  board.createProject("release", { id: randomUUID(), cwd: dir, path: join(dir, "coordinator.jsonl"), title: "Coordinator" });
  writeFileSync(path, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir }) + "\n");
  hooks.get("session_start")({}, ctx);
  assert.equal(board.get(id), undefined);
  const command = args => commands.get("projects").handler(args, ctx);
  idle = false;
  await command("join release");
  assert.equal(board.get(id), undefined, "an untracked streaming chat cannot enter the Done eligibility checks as idle");
  idle = true; pending = true;
  await command("join release");
  assert.equal(board.get(id), undefined);
  assert.equal(errors.filter(error => /settle/.test(error)).length, 2);
  pending = false;
  await command("join release");
  assert.equal(board.get(id)?.project, "release");
  idle = false;
  await command("leave");
  assert.equal(board.get(id)?.project, "release");
});
