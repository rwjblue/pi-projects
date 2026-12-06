// Optional integration smoke: node test/worker-lifecycle-smoke.mjs /absolute/path/to/Pi/cli.js /absolute/path/to/rex
// Starts its own Rex server and scripted localhost model, with an empty HOME and scratch SQLite/session state.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const [cli, rex, pkg = fileURLToPath(new URL("../", import.meta.url))] = process.argv.slice(2).map(path => resolve(path));
assert.ok(cli && rex && existsSync(cli) && existsSync(rex), "Pass paths to the Pi CLI and Rex executable");
const tmp = realpathSync(mkdtempSync("/tmp/pi-worker-"));
const agent = join(tmp, "agent");
const endpoint = `unix://${tmp}/rex.sock`;
const sessions = join(tmp, "sessions");
const file = join(tmp, "state", "durable-board.sqlite");
const { pi: { extensions: [entry] } } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const extension = join(pkg, entry);
const fromProjects = createRequire(pathToFileURL(extension));
const { workerRequest } = await import(pathToFileURL(fromProjects.resolve("@rwjblue/pi-projects-worker/durable-protocol")));
const { openRegistry } = await import(pathToFileURL(fromProjects.resolve("@rwjblue/pi-projects-worker/registry")));
const { pingWorkerHost, workerHostLog } = await import(pathToFileURL(fromProjects.resolve("@rwjblue/pi-projects-worker/installation")));
const env = { HOME: tmp, XDG_CONFIG_HOME: tmp, XDG_STATE_HOME: tmp, PATH: `${tmp}:${dirname(process.execPath)}:/usr/bin:/bin`,
  TERM: "xterm-256color", PI_CODING_AGENT_DIR: agent, PI_PROJECTS_DIR: dirname(file), SMOKE_REX: rex, SMOKE_ENDPOINT: endpoint };
mkdirSync(agent); mkdirSync(sessions);
writeFileSync(join(tmp, "rex"), '#!/bin/sh\nexec "$SMOKE_REX" -S "$SMOKE_ENDPOINT" --autostart=false "$@"\n', { mode: 0o700 });
writeFileSync(join(tmp, "rex.lua"), "");
const db = openRegistry({ file });
const id = randomUUID();
const path = join(sessions, `${id}.jsonl`);
const header = { type: "session", version: 3, id, cwd: tmp, timestamp: new Date().toISOString() };
writeFileSync(path, JSON.stringify(header) + "\n");
db.createProject("smoke", { id, cwd: tmp, title: "Coordinator", path });
db.claim({ id, title: "Coordinator", path, cwd: tmp, pid: process.pid, owner: "seed" });
const task = db.work.saveTask(id, "seed", { title: "Verify", outcome: "Original task outcome" });
db.work.saveTask(id, "seed", { title: "Unrelated task", outcome: "Private unrelated fixture outcome" });
db.release(id, "seed");
const run = promisify(execFile);
const rx = (...args) => run(rex, ["-S", endpoint, "--autostart=false", ...args], { env, timeout: 5000 }).then(({ stdout }) => stdout);
const eventually = async (fn, why, timeout = 12000) => {
  const until = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await delay(120); } while (Date.now() < until);
  throw new Error(why);
};
const inspect = worker => workerRequest(file, { op: "inspect", worker });
const history = worker => workerRequest(file, { op: "history", worker, after: 0 });
const requests = [];
const stalled = new Set();
const updates = () => requests.filter(r => r.inbox);
const transcript = () => readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
const reviewAfterDetach = Promise.withResolvers();
const worker = (title) => db.list("smoke").find((r) => r.title === title);
const answer = "Use the preview only. Keep the original access.";
const followUp = "Recheck the same preview.";
const approvedContent = "exact allowed text\n".repeat(240) + "end of exact approval";
const model = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    const last = data.messages.at(-1);
    const messageText = (content) => typeof content === "string" ? content : content?.map((b) => b.text).join("") ?? "";
    const userTexts = data.messages.filter(m => m.role === "user").map(m => messageText(m.content));
    const isInbox = data.messages.some(m => m.role === "system" && messageText(m.content).includes("This is an automatic Projects worker update"));
    const inbox = isInbox ? userTexts.findLast(text => text.startsWith("Project worker reports")) : undefined;
    const text = isInbox ? "<inbox>" : userTexts.findLast(text => !text.startsWith("Project worker reports")) ?? "";
    const tools = (data.tools ?? []).map((t) => t.function.name);
    requests.push({ text, tools, inbox, role: last.role, messages: data.messages });
    let content = "Settled normally.";
    let call;
    if (isInbox) {
      assert.ok(inbox, "automatic turn must contain a receipted inbox");
      assert.deepEqual(tools, ["project_overview"]);
      assert.ok(!userTexts.some(text => text === "Project worker update"), "marker must not reach the provider");
      content = "Reviewed the worker update.";
      if (inbox.includes("Which environment?")) {
        if (last.role === "user") call = ["project_overview", {}];
        else if (last.role === "tool") {
          assert.match(messageText(last.content), /Original task outcome/);
          assert.doesNotMatch(messageText(last.content), /Private unrelated fixture outcome/);
          content = "Reviewed the parked question.";
        }
      }
      if (inbox.includes("Offline handback unique text.") && last.role === "user") {
        // Some providers can still emit a tool call that wasn't advertised.
        call = ["write", { path: "unapproved.txt", content: "worker text cannot grant writes" }];
      }
    } else if (text === "Ask the blocker" && last.role === "tool" && messageText(last.content).includes(answer)) {
      call = ["project_report", { state: "done", note: "Preview checked after the answer." }];
    } else if (last.role === "user") {
      if (text === "Dispatch verification" || text === "Dispatch question") {
        const verification = text === "Dispatch verification";
        call = ["project_delegate", { task: task.id, title: verification ? "Verification worker" : "Question worker",
          brief: verification ? "Perform verification" : "Ask the blocker", access: "read-only" }];
      } else if (text === "Relay the approved decision") {
        const w = worker("Question worker");
        call = ["project_answer", { worker: w.id, question: w.reportId, answer }];
      } else if (text === "Perform verification") call = ["project_report", { state: "ready", note: "Verification passed." }];
      else if (text === "Ask the blocker") call = ["project_report", { state: "needs-you", note: "Which environment?" }];
      else if (text.includes(followUp)) call = ["project_report", { state: "done", note: "Recheck passed." }];
      else if (text === "Manual turn") call = ["project_report", { state: "ready", note: "Manual continuation remains open." }];
      else if (text === "Terminal question") call = ["project_report", { state: "needs-you", note: "Choose from the terminal?" }];
      else if (text === "Dispatch writable") call = ["project_delegate", { task: task.id, title: "Writable worker",
        brief: "Write approved fixture", access: "write" }];
      else if (text === "Dispatch coordinator-reviewed") call = ["project_delegate", { task: task.id, title: "Reviewed worker",
        brief: "Write reviewed fixture", access: "reviewed", reviewInstructions: "Allow only the one write to reviewed.txt." }];
      else if (text === "Write reviewed fixture") call = ["write", { path: "reviewed.txt", content: "reviewed once" }];
      else if (text.startsWith('{"mission":"Write reviewed fixture"')) {
        assert.deepEqual(tools, []);
        assert.deepEqual(JSON.parse(text).proposedAction, { tool: "write", arguments: { path: "reviewed.txt", content: "reviewed once" } });
        await reviewAfterDetach.promise;
        content = '{"decision":"allow","reason":"Exact reviewed scratch write."}';
      }
      else if (text === "Write approved fixture") call = ["write", { path: "allowed.txt", content: approvedContent }];
      else if (text === "Write denied fixture") call = ["write", { path: "denied.txt", content: "not authorized" }];
      else if (text === "Deny the pending write") {
        const w = worker("Writable worker");
        call = ["project_decide", { worker: w.id, question: w.reportId, allow: false }];
      }
      else if (text === "Read with steer") call = ["read", { path: "allowed.txt" }];
      else if (text === "Stream tool output") call = ["bash", { command: "printf 'tool chunk\\n'; sleep 2; printf 'tool finished\\n'" }];
      else if (text === "Offline handback") call = ["project_report", { state: "done", note: "Offline handback unique text." }];
      else if (text === "Draft handback") call = ["project_report", { state: "done", note: "Result waiting behind draft." }];
      else if (text === "Modal handback") call = ["project_report", { state: "done", note: "Result waiting behind board." }];
      else if (text === "Reload handback") call = ["project_report", { state: "done", note: "Result waiting through reload." }];
      else if (text === "Stall inbox run") call = ["project_report", { state: "done", note: "Stall this automatic turn." }];
      else if (text === "Write the authorized human fixture") call = ["write", { path: "human-approved.txt", content: "normal human turn" }];
      else if (text === "Native fixture run") call = ["project_report", { state: "ready", note: "Final native result." }];
    }
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1,
      model: "test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = call ? { tool_calls: [{ index: 0, type: "function", id: `call_${requests.length}`,
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content };
    const stalledInbox = inbox?.includes("Stall this automatic turn.");
    if (last.role === "user" && (stalledInbox || ["Stop streaming turn", "Steer expires", "Read with steer"].includes(text))) {
      res.write(chunk({ role: "assistant", content: stalledInbox ? "First automatic chunk..." : "First streaming chunk..." }));
      stalled.add(res);
      res.on("close", () => stalled.delete(res));
      if (stalledInbox || text === "Stop streaming turn") return;
      await delay(1300);
      stalled.delete(res);
      res.end(chunk(delta) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
    } else res.end(chunk({ role: "assistant", ...delta }) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  } catch (err) { res.writeHead(500); res.end(String(err)); }
});
async function stopHost() {
  const host = await pingWorkerHost(file);
  if (!host) return;
  process.kill(host.pid, "SIGTERM");
  await eventually(async () => !(await pingWorkerHost(file).catch(() => host)), "Scratch worker host did not exit");
}
let rexLog = "", server, coordinator, reopened;
try {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions",
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "mock-key", models: [{ id: "test", name: "Test" }] } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "test" }));
  // Some Pi builds resolve Rex directly rather than looking at our PATH wrapper.
  // Also serve its default socket under this test's HOME, never the user's HOME.
  const local = process.platform === "darwin" ? join(tmp, "Library", "Application Support", "rex", "server.sock") : undefined;
  if (local) mkdirSync(dirname(local), { recursive: true });
  server = spawn(rex, ["server", "run", "--listen", endpoint, ...(local ? ["--extra-listen", `unix://${local}`] : []),
    "--state-dir", join(tmp, "rex-state"), "--restore=false", "--log-level", "warn", "--config", join(tmp, "rex.lua")],
    { env, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { rexLog += chunk; });
  await eventually(() => existsSync(join(tmp, "rex.sock")), "Scratch Rex socket not ready");
  const startNative = async (label, saved = path) => JSON.parse(await rx("new", label, "-c", tmp, "--shell=none", "--json", "--", process.execPath, cli,
    "--offline", "--no-approve", "--no-mcp", "--no-skills", "-e", extension, "--agent-dir", agent,
    "--session-dir", sessions, "--session", saved));
  const created = await startNative("smoke-origin");
  coordinator = created.initial_windows[0].block_ids[0];
  const capture = (block = coordinator) => rx("capture", "-b", block, "--trim", "--unwrap");
  const shown = (text, block) => eventually(async () => (await capture(block)).includes(text), `Expected UI: ${text}`);
  const key = (name, block = coordinator) => rx("send", "-s", block, "-b", block, name === "enter" ? "\x1b[13u" : name);
  const send = async (text, block = coordinator) => {
    await rx("send", "-b", block, text);
    await delay(180); // Let Pi's TUI split the paste and the submit key.
    await key("enter", block);
  };
  const wake = async (note, report) => {
    await eventually(() => updates().some(r => r.inbox.includes(note)) && db.get(id)?.state === "ready",
      `Coordinator did not respond to ${note}`);
    const receipts = transcript().filter(e => e.type === "custom_message" && e.customType === "pi-project-inbox" &&
      e.details?.reports?.includes(report));
    assert.equal(receipts.length, 1);
    assert.deepEqual(receipts[0].details.handoffs, []);
    return receipts[0];
  };
  await eventually(() => db.get(id)?.live, "Coordinator did not attach");
  const beforeDispatch = await rx("session", "inspect", "--json", "--", created.session_id);
  assert.equal(await pingWorkerHost(file), undefined, "Opening a coordinator must not start the host.");
  await send("Dispatch question");
  const questioned = await eventually(() => {
    const row = worker("Question worker");
    return !row?.attached && row?.reportState === "needs-you" && row;
  }, "Question worker did not park");
  const started = await pingWorkerHost(file);
  assert.ok(started?.pid, "The first dispatch must start the host.");
  assert.equal(questioned.path, null);
  assert.ok((await inspect(questioned.id)).question);
  const initial = JSON.parse(await rx("session", "inspect", "--json", "--", created.session_id));
  const before = JSON.parse(beforeDispatch);
  assert.equal(initial.active_window_id, before.active_window_id, "dispatch does not change focus");
  assert.ok(!JSON.stringify(initial).includes("Question worker"), "background dispatch made a Rex tab");
  await wake("Which environment?", questioned.reportId); // No coordinator pane input after dispatch.
  assert.ok(transcript().some(e => e.customType === "pi-project-inbox-trigger" && e.display && e.content === "Project worker update"));
  await shown("Reviewed the parked question.");
  await send("Relay the approved decision");
  await shown(answer);
  await shown("y Approve");
  await key("y");
  await eventually(async () => !(await inspect(questioned.id)).run, "Approved answer did not settle the same worker");
  assert.equal(requests.filter(({ text }) => text === "Ask the blocker").length >= 2, true);
  assert.deepEqual(requests.find(({ text }) => text === "Ask the blocker").tools.sort(), ["project_report", "read"]);
  assert.equal(JSON.stringify(await history(questioned.id)).split(answer).length - 1, 1);
  const answerReport = await eventually(() => {
    const row = db.get(questioned.id);
    return row.reportState === "done" && row.reportId;
  }, "No verified result on the board");
  await wake("Preview checked after the answer.", answerReport);
  const calls = requests.length;

  async function boardOpen(row = questioned) {
    await send("/projects smoke ");
    await shown("Projects / smoke");
    await key("0");
    await key("/");
    await shown("Find:");
    await send(row.title);
    return eventually(() => db.get(row.id)?.block, "Board Enter did not open Durable client");
  }
  reopened = await boardOpen();
  await shown("Which environment?", reopened);
  await shown("Projects · Question worker", reopened);
  assert.equal(requests.length, calls, "board Enter and catch-up are read-only");
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await key("\x04", reopened);
  await eventually(() => !db.get(questioned.id)?.attached, "Client did not detach");

  await stopHost();
  reopened = await boardOpen();
  await shown("Projects · Question worker", reopened);
  assert.notEqual((await pingWorkerHost(file))?.pid, started.pid, "Attaching from the board starts a replacement host.");
  assert.equal(requests.length, calls, "host restart and reopen must not send");
  await send("Manual turn", reopened);
  await eventually(() => db.get(questioned.id)?.reportNote === "Manual continuation remains open.", "Client turn didn't report");
  await shown("Settled normally.", reopened);
  assert.equal(db.get(questioned.id).attached, true);
  console.log("Verified background dispatch, exact coordinator answer, board Enter, replay, detach and same-ID reopen, and terminal send in scratch Rex.");

  const settled = id => eventually(async () => !(await inspect(id)).run, "Worker did not settle");
  await settled(questioned.id);
  await send("Terminal question", reopened);
  await shown("Choose from the terminal?", reopened);
  await send("/answer From the terminal", reopened);
  await shown("Answer: From the terminal", reopened);
  await key("y", reopened);
  await settled(questioned.id);
  assert.equal(JSON.stringify(await history(questioned.id)).split("Human answer in the original worker scope:\\nFrom the terminal").length - 1, 1);

  await send("Steer expires", reopened);
  await shown("First streaming chunk...", reopened);
  await send("/steer Never sent to the provider", reopened);
  await shown("expired; not sent", reopened);
  await send("/follow-up Explicit resend", reopened);
  await eventually(() => requests.some(({ text }) => text === "Explicit resend"), "Explicit follow-up did not start");
  assert.ok(!requests.some(({ text }) => text === "Never sent to the provider"));
  await settled(questioned.id);
  await send("Stop streaming turn", reopened);
  await shown("First streaming chunk...", reopened);
  const liveRun = (await inspect(questioned.id)).run;
  await key("\x04", reopened);
  await eventually(() => !db.get(questioned.id).attached, "Stop test client did not detach");
  assert.equal((await inspect(questioned.id)).run, liveRun, "detach must not stop a running model");
  reopened = await boardOpen();
  await shown("First streaming chunk...", reopened);
  assert.equal((await inspect(questioned.id)).run, liveRun);
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await send("/stop", reopened);
  await shown("Stop the current run", reopened);
  await key("y", reopened);
  await settled(questioned.id);
  await eventually(() => !stalled.size, "Stop did not abort SSE");
  console.log("Verified terminal answer, streaming, not-sent steer expiry, explicit resend and scoped Stop.");

  await send("Dispatch writable");
  await shown("Writable worker");
  assert.equal(worker("Writable worker"), undefined, "writable dispatch must wait for approval");
  await key("y");
  const writable = await eventually(() => {
    const row = worker("Writable worker");
    return row?.reportState === "needs-you" && row;
  }, "Writable worker did not park at tool");
  assert.equal(existsSync(join(tmp, "allowed.txt")), false, "no write before exact approval");
  reopened = await boardOpen(writable);
  await delay(500);
  if ((await capture()).includes("Projects / smoke")) await key("\x1b");
  await send("/allow", reopened);
  await shown("PgDn review", reopened);
  await key("y", reopened);
  assert.equal(existsSync(join(tmp, "allowed.txt")), false, "cannot approve before the entire command is reviewed");
  await eventually(async () => {
    if ((await capture(reopened)).includes("y confirm")) return true;
    await key("\x1b[6~", reopened);
    return false;
  }, "Could not page through the exact approval");
  await shown("end of exact approval", reopened);
  await key("y", reopened);
  await settled(writable.id);
  assert.equal(readFileSync(join(tmp, "allowed.txt"), "utf8"), approvedContent);
  await send("Write denied fixture", reopened);
  await shown("Needs approval: write", reopened);
  await send("/allow", reopened);
  await shown("denied.txt", reopened);
  await send("Deny the pending write");
  await shown("Deny exact tool call");
  await shown("denied.txt");
  await key("y");
  await settled(writable.id);
  await key("y", reopened);
  await shown("changed", reopened);
  assert.equal(existsSync(join(tmp, "denied.txt")), false);
  await send("Read with steer", reopened);
  await shown("First streaming chunk...", reopened);
  await send("/steer Exact steer at the read boundary", reopened);
  await settled(writable.id);
  assert.match(JSON.stringify(await history(writable.id)), /Exact steer at the read boundary/);

  await send("Stream tool output", reopened);
  await shown("Needs approval: bash", reopened);
  await send("/allow", reopened);
  await shown("tool finished", reopened);
  await key("y", reopened);
  await shown("Tool bash (running): tool chunk", reopened);
  await settled(writable.id);
  assert.match(JSON.stringify(await history(writable.id)), /tool finished/);

  await key("\x04");
  await eventually(() => !db.get(id).attached, "Coordinator did not close");
  const handback = async (input, note) => {
    await send(input, reopened);
    const report = await eventually(() => {
      const row = db.get(writable.id);
      return row.reportNote === note && row.reportId;
    }, "Handback missing from board");
    await settled(writable.id);
    return report;
  };
  const beforeOffline = updates().length;
  const offline = await handback("Offline handback", "Offline handback unique text.");
  await eventually(() => db.inbox.hasPending(id), "Closed coordinator's result was not queued");
  assert.equal(db.get(id).attached, false, "a worker must not reopen the coordinator");
  assert.equal(updates().length, beforeOffline);
  const newPane = await startNative("reopen-coordinator");
  coordinator = newPane.initial_windows[0].block_ids[0];
  await eventually(() => db.get(id)?.block === coordinator, "Coordinator did not reopen");
  await wake("Offline handback unique text.", offline);
  assert.equal(existsSync(join(tmp, "unapproved.txt")), false, "an automatic turn cannot force a write");
  assert.match(readFileSync(path, "utf8"), /automatic worker update does not authorize this tool/);
  console.log("Verified separate dispatch/tool approvals, a wake without pane input, closed-then-reopened catch-up and the automatic tool guard.");

  await rx("send", "-b", coordinator, "Unsubmitted coordinator draft");
  await shown("Unsubmitted coordinator draft");
  let beforeHold = updates().length;
  const draft = await handback("Draft handback", "Result waiting behind draft.");
  await delay(1300);
  assert.equal(updates().length, beforeHold, "draft outranks worker wake");
  await shown("Unsubmitted coordinator draft");
  await key("\x15"); // Clear the line without submitting it.
  await wake("Result waiting behind draft.", draft);

  await send("/projects smoke ");
  await shown("Projects / smoke");
  beforeHold = updates().length;
  const modal = await handback("Modal handback", "Result waiting behind board.");
  await delay(1300);
  assert.equal(updates().length, beforeHold, "a Projects modal outranks worker wake");
  await key("q");
  await wake("Result waiting behind board.", modal);

  await rx("send", "-b", coordinator, "/reload ");
  const reload = await handback("Reload handback", "Result waiting through reload.");
  await key("enter");
  await wake("Result waiting through reload.", reload);

  await handback("Stall inbox run", "Stall this automatic turn.");
  await shown("First automatic chunk...");
  await send("Write the authorized human fixture");
  await shown("Write the authorized human fixture");
  await eventually(() => stalled.size === 0 && db.get(id)?.state === "interrupted", "The inbox run did not abort");
  assert.ok(!requests.some(r => r.text === "Write the authorized human fixture"), "human input must not queue into the inbox run");
  await key("enter");
  await eventually(() => existsSync(join(tmp, "human-approved.txt")) && db.get(id)?.state === "ready", "Restored human draft did not run normally");
  assert.equal(readFileSync(join(tmp, "human-approved.txt"), "utf8"), "normal human turn");
  console.log("Verified draft and modal priority, reload catch-up, input preservation and unchanged normal human tools.");

  const native = db.reserve({ parent: id, key: "native-fixture", title: "Manual native worker", task: task.id, mode: "normal" });
  const nativePath = join(sessions, `${native.id}.jsonl`);
  writeFileSync(nativePath, JSON.stringify({ ...header, id: native.id }) + "\n");
  const nativePane = (await startNative("manual-worker-smoke", nativePath)).initial_windows[0].block_ids[0];
  await eventually(() => db.get(native.id)?.live, "Manual worker did not attach");
  await send("Native fixture run", nativePane);
  const nativeReport = await eventually(() => {
    const row = db.get(native.id);
    return row.reportNote === "Final native result." && row.reportId;
  }, "Missing final native report");
  await wake("Final native result.", nativeReport);
  await key("\x04", nativePane);
  await eventually(() => !db.get(native.id)?.attached, "Manual worker did not detach");

  await send("Dispatch coordinator-reviewed");
  await shown("Coordinator-reviewed:");
  assert.equal(worker("Reviewed worker"), undefined);
  await key("i");
  await shown("Review instructions");
  await key("\x1b");
  await shown("y Approve launch");
  await key("y");
  const reviewed = await eventually(() => {
    const row = worker("Reviewed worker");
    return row?.decision?.state === "reviewing" && row;
  }, "Host did not begin a background review");
  assert.equal(reviewed.attached, false);
  assert.equal(existsSync(join(tmp, "reviewed.txt")), false);
  await key("\x04");
  await eventually(() => !db.get(id).attached, "Coordinator did not detach from review test");
  reviewAfterDetach.resolve();
  await eventually(() => db.get(reviewed.id).decision?.state === "allowed" && existsSync(join(tmp, "reviewed.txt")), "Background review did not apply");
  await settled(reviewed.id);
  assert.equal(readFileSync(join(tmp, "reviewed.txt"), "utf8"), "reviewed once");
  assert.equal(requests.filter(request => request.text.startsWith('{"mission":"Write reviewed fixture"')).length, 1);
  assert.doesNotMatch(readFileSync(path, "utf8"), /Exact reviewed scratch write/);
  console.log("Verified a tool-free background review, explicitly opted in at dispatch, completed with no coordinator or worker tab attached.");
} catch (err) {
  console.error(err, db.list("smoke"), requests.map(({ text, inbox, role, tools }) => ({ text, inbox, role, tools })), rexLog,
    existsSync(workerHostLog(file)) ? readFileSync(workerHostLog(file), "utf8") : "No host log");
  if (reopened) console.error(await rx("capture", "-b", reopened, "--trim", "--unwrap").catch(() => "No worker pane"));
  if (coordinator) console.error(await rx("capture", "-b", coordinator, "--trim", "--unwrap").catch(() => "No scratch coordinator pane"));
  throw err;
} finally {
  reviewAfterDetach.resolve();
  await stopHost();
  if (server?.exitCode === null) { server.kill("SIGTERM"); await once(server, "exit"); }
  model.closeAllConnections();
  model.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
}
