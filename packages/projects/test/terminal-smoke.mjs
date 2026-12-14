// Actual packed Pi TUI and Leaf, with fresh Rex, Pi, and Leaf state.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const [cli, pkg, rex, leaf] = process.argv.slice(2);
const requireFromProjects = createRequire(join(pkg, "package.json"));
const { openRegistry, readRegistry } = await import(pathToFileURL(requireFromProjects.resolve("@rwjblue/pi-projects-worker/registry")));
const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const tmp = realpathSync(mkdtempSync("/tmp/ppt-"));
const bin = join(tmp, "bin"), profile = join(tmp, "profile"), state = join(tmp, "state with spaces"), cwd = join(tmp, "checkout");
const socket = `unix://${tmp}/rex.sock`, config = join(tmp, "rex.lua");
const maxWindows = 4;
for (const dir of [bin, profile, cwd]) mkdirSync(dir);
symlinkSync(rex, join(bin, "rex"));
if (leaf) symlinkSync(leaf, join(bin, "leaf"));
writeFileSync(config, "");
const env = { HOME: tmp, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, TERM: "xterm-256color",
  XDG_CONFIG_HOME: tmp, XDG_DATA_HOME: tmp, XDG_STATE_HOME: tmp, PI_CODING_AGENT_DIR: profile, PI_PROJECTS_DIR: state, REX_SERVER: socket };
const marker = "Foreground Markdown fixture", htmlMarker = "Static HTML fixture";
const doNotShow = "Unfocused saved fixture";
const hold = Promise.withResolvers();
let calls = 0, lastPrompt, failures = [];
const model = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, tools, model } = JSON.parse(Buffer.concat(chunks));
    assert.equal(req.url, "/v1/chat/completions");
    assert.ok(tools.some(t => t.function.name === "project_publish"));
    const last = messages.at(-1);
    if (last.role === "user") lastPrompt = last.content;
    const focusTest = JSON.stringify(lastPrompt).includes("while unfocused");
    const title = focusTest ? doNotShow : marker;
    ++calls;
    if (last.role === "tool") {
      assert.match(last.content, /\/projects open release --document [a-f0-9-]+@1/);
      if (focusTest) await hold.promise;
    }
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "fixture", model, object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(chunk({ role: "assistant" }));
    if (last.role === "user") {
      res.write(chunk({ tool_calls: [{ index: 0, id: `publish_${calls}`, type: "function", function: { name: "project_publish",
        arguments: JSON.stringify({ title, kind: "report", body: `# ${title}\n\nVerification passed.` }) } }] }));
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(chunk({ content: "Saved the requested output." }));
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  } catch (error) { failures.push(error); res.writeHead(500).end(String(error)); }
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: { fixture: {
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "fixture-key", api: "openai-completions",
  models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 2048 }],
} } }));
writeFileSync(join(profile, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture", quietStartup: true, doubleEscapeAction: "none" }));
const server = spawn(rex, ["server", "run", "--listen", socket, "--state-dir", join(tmp, "rex-state"), "--restore=false",
  `--max-windows=${maxWindows}`, "--log-level", "warn", "--config", config], { cwd: tmp, env });
let serverLog = "";
server.stderr.on("data", chunk => { serverLog += chunk; }); server.stdout.resume();
const run = promisify(execFile);
const rx = (...args) => run(rex, ["-S", socket, "--autostart=false", ...args], { env, timeout: 5000 }).then(x => x.stdout);
const rxJSON = async (...args) => JSON.parse(await rx(...args));
const capture = pane => rx("capture", "-b", pane, "--trim", "--unwrap");
const key = (pane, ...names) => rx("send-key", "-b", pane, ...names);
const send = (pane, message) => rx("send", "-b", pane, "--", message);
async function submit(pane, text) {
  await until(contains(pane, "~/checkout"), "Pi did not return to its editor", pane);
  await send(pane, text);
  await until(contains(pane, text.slice(0, 56)), "Pi did not receive the editor text", pane);
  // Pi may offer argument completions for the already complete command.
  // Dismiss that popup so Enter submits rather than accepting a suggestion.
  if (text.startsWith("/")) { await key(pane, "escape"); await delay(100); }
  await key(pane, "enter");
}
const show = (session) => rxJSON("api", "call", "-s", session, "session.view", "{}");
const layout = (session) => show(session).then(s => s.windows.flatMap(w => (w.layers ?? []).flatMap(l => l.blocks ?? [])));
const readers = async session => (await layout(session)).filter(p => p.label.startsWith("Library · "));
async function until(check, description, pane) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`${description}\n${pane ? await capture(pane).catch(String) : ""}`);
}
const contains = (pane, word) => async () => (await capture(pane).catch(() => "")).includes(word);
async function start(label, transcript) {
  const result = await rxJSON("new", label, "--json", "-c", cwd, "--shell=none", ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    "--", process.execPath, cli, "--offline", "--no-mcp", "--no-approve", "--no-skills", "--extension", join(pkg, manifest.pi.extensions[0]),
    ...(transcript ? ["--session", transcript] : []));
  return { session: result.session_id, pane: result.initial_windows[0].block_ids[0] };
}

try {
  await until(() => rx("whoami", "--json").catch(() => null), "Disposable Rex did not start");
  const blank = await start("Blank Pi");
  // Wait for Pi's editor before sending its first command.
  await until(contains(blank.pane, "fixture"), "Blank Pi did not start", blank.pane);
  await submit(blank.pane, "/projects");
  await until(contains(blank.pane, "No projects yet"), "Blank Projects did not open", blank.pane);
  assert.equal(existsSync(state), false, "Inspecting from blank Pi doesn't create state");
  await key(blank.pane, "escape");
  const id = randomUUID(), transcript = join(tmp, "coordinator.jsonl"), file = join(state, "durable-board.sqlite");
  const writer = openRegistry({ file });
  const archiveId = randomUUID();
  try {
    writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd }) + "\n");
    writer.createProject("release", { id, cwd, title: "Coordinator", path: transcript });
    writer.claim({ id, cwd, path: transcript, owner: "fixture", pid: process.pid, title: "Coordinator" });
    writer.work.saveTask(id, "fixture", { title: "Verify Projects", outcome: "Open saved Library files" });
    writer.work.saveEntry(id, "fixture", { title: "Terminal Layout", kind: "report",
      body: `<!doctype html><html><head><title>Saved layout</title></head><body><main><article><h1>${htmlMarker}</h1>
        <p>This saved document accompanies the project tasks. The terminal view shows planned items, active work, blockers, and results.
        The document opens from the private Library instead of serving the whole project through a browser.</p></article></main></body></html>`,
      format: "html", fallback: "Readable HTML fallback" });
    writer.release(id, "fixture");
    writer.createProject("archive", { id: archiveId, cwd, title: "Archived project", path: join(tmp, "archive.jsonl") });
    writer.claim({ id: archiveId, cwd, path: join(tmp, "archive.jsonl"), owner: "fixture", pid: process.pid, title: "Archive" });
    writer.work.saveTask(archiveId, "fixture", { title: "Archived card", outcome: "Kept when archiving" });
    writer.closeProject(archiveId, "fixture");
    writer.release(archiveId, "fixture");
  } finally { writer.close(); }
  await submit(blank.pane, "/projects open release");
  await until(contains(blank.pane, "RE-1 Verify Projects"), "Untracked Pi could not inspect an existing project", blank.pane);
  await key(blank.pane, "escape");
  await submit(blank.pane, "/projects open archive");
  await until(contains(blank.pane, "AR-1 Archived card"), "Archived cards aren't readable in the installed TUI", blank.pane);
  const unclaimed = readRegistry({ file });
  try { assert.deepEqual(new Set(unclaimed.list().map(row => row.id)), new Set([id, archiveId]), "An untracked browser did not claim itself"); }
  finally { unclaimed.close(); }
  const { session, pane } = await start("Coordinator Pi", transcript);
  await until(contains(pane, "/projects"), "Coordinator Pi did not attach", pane);
  await submit(pane, "/projects");
  await until(contains(pane, "RE-1 Verify Projects"), "Current coordinator did not default to Tasks", pane);
  await key(pane, "escape");
  await submit(pane, "Save the foreground status report");
  await until(contains(pane, "Saved the requested output"), "Foreground report was not saved", pane);
  assert.deepEqual(await readers(session), [], "Saving doesn't open a pane without a verified viewing app");
  const reader = readRegistry({ file });
  let reference;
  try {
    const entry = reader.work.libraryIndex("release").find(e => e.title === marker);
    assert.ok(entry && entry.status === "published");
    reference = `/projects open release --document ${entry.id}@1`;
  } finally { reader.close(); }
  await submit(pane, reference);
  await until(contains(pane, "Library reader"), "The exact saved Markdown reference didn't open in Pi", pane);
  await key(pane, "o");
  if (leaf) {
    const [markdown] = await until(async () => { const files = await readers(session); return files.length && files; }, "Markdown wasn't opened in Leaf", pane);
    await until(contains(markdown.block_id, marker), "Leaf did not read the actual Markdown file", markdown.block_id);
    assert.equal((await show(session)).windows[0].focused_block_id, pane);
    await rx("block", "close", "-s", session, "--", markdown.block_id);
    await until(contains(pane, "Library reader"), "Pi reader didn't recover after resizing", pane);
  } else await until(contains(pane, "Leaf unavailable here"), "Pi didn't report the missing Leaf fallback", pane);
  await key(pane, "escape", "escape");
  await submit(pane, "/projects library release");
  await until(contains(pane, "terminal-layout.html"), "Saved HTML missing from the tree", pane);
  await key(pane, "[Slash]"); await send(pane, "terminal-layout");
  await until(contains(pane, "Enter Keep filter"), "Library Find did not receive input", pane);
  await key(pane, "enter");
  await until(contains(pane, "Enter View HTML in Leaf"), "HTML did not offer explicit Leaf action", pane);
  assert.equal((await readers(session)).length, 0, "Selection alone did not open Leaf");
  await key(pane, "enter");
  if (leaf) {
    const [markup] = await until(async () => { const files = await readers(session); return files.length && files; }, "HTML wasn't opened in Leaf", pane);
    // Leaf can draw HTML headings as glyph art; verify the actual body text.
    await until(contains(markup.block_id, "This saved document accompanies the project tasks."), "Leaf did not read the actual static HTML file", markup.block_id);
    assert.equal((await show(session)).windows[0].focused_block_id, pane);
    await rx("block", "close", "-s", session, "--", markup.block_id);
    await key(pane, "escape");
  } else {
    await until(contains(pane, "Readable HTML fallback"), "Pi didn't show HTML's text fallback", pane);
    await key(pane, "escape", "escape");
  }
  await submit(pane, "Save a report while unfocused");
  await until(() => calls >= 4, "Second report did not reach final reply", pane);
  await rx("new", "Different session", "--shell=none", "--", "/bin/sleep", "30");
  assert.equal((await show(session)).windows[0].focused_block_id, pane, "The other Rex session doesn't change the old session's pane focus");
  hold.resolve();
  await until(contains(pane, "Saved the requested output"), "Unfocused turn did not settle", pane);
  const ready = await until(() => {
    const check = readRegistry({ file });
    try {
      const chat = check.get(id);
      return chat?.state === "ready" && check.work.libraryIndex("release").some(e => e.title === doNotShow) ? chat : null;
    } finally { check.close(); }
  }, "Unfocused report did not save", pane);
  assert.deepEqual(await readers(session), [], "An unfocused tab did not present a file");

  // Publishing to the Library isn't a chat report. The completed ordinary
  // turn is Ready with a null receipt, and a browser can mark it read explicitly.
  assert.equal(ready.reportId, null);
  await key(blank.pane, "escape");
  await submit(blank.pane, "/projects workers");
  await until(contains(blank.pane, "Ready to read (1)"), "The finished ordinary turn did not appear in Workers", blank.pane);
  await key(blank.pane, "enter");
  await until(contains(blank.pane, `Ordinary chat · ${ready.title}`), "The finished turn did not open its details", blank.pane);
  await key(blank.pane, "m");
  await until(contains(blank.pane, "> o Open chat in Rex"), "Actions didn't include the attached Rex pane", blank.pane);
  await key(blank.pane, "down");
  await until(contains(blank.pane, "> Mark result read"), "The ordinary turn didn't offer acknowledgment", blank.pane);
  await key(blank.pane, "enter");
  await until(contains(blank.pane, `Mark result from ${ready.title} (release) as read?`), "The confirmation didn't identify the selected result", blank.pane);
  const savedChat = () => {
    const check = readRegistry({ file });
    try { return check.get(id); }
    finally { check.close(); }
  };
  assert.equal(savedChat().state, "ready", "Inspection and preview alone do not mark the result read");
  await key(blank.pane, "y");
  await until(contains(blank.pane, "Marked the result read."), "Acknowledgment didn't clear the ordinary result", blank.pane);
  assert.equal(savedChat().state, "idle");

  // Fill a separate project home so the server rejects window creation
  // before spawning Pi, after Projects reserves the replacement ticket.
  const { session_id: fullHome } = await rxJSON("new", "Full project home", "--json", "--keep-open", "--shell=none", "--", "/usr/bin/true");
  for (let i = 1; i < maxWindows; i++) {
    await rx("window", "new", "-s", fullHome, "--keep-open", "--shell=none", `Fixture ${i}`, "--", "/usr/bin/true");
  }
  const homeBefore = await layout(fullHome);
  assert.equal(homeBefore.length, maxWindows);
  const remember = openRegistry({ file, existing: true });
  try { remember.work.rememberHome("release", remember.work.home("release").key, fullHome); }
  finally { remember.close(); }
  await submit(pane, "/projects rotate");
  await until(contains(pane, `maximum of ${maxWindows} windows`), "Pi did not report the pre-pane failure", pane);
  assert.deepEqual((await layout(fullHome)).map(pane => pane.block_id), homeBefore.map(pane => pane.block_id), "Rex did not create a replacement pane");
  const afterRefusal = readRegistry({ file });
  try {
    assert.equal(afterRefusal.project("release").coordinator, id);
    assert.equal(afterRefusal.get(id).block, pane);
    const staged = afterRefusal.list("release").find(chat => chat.id !== id);
    assert.ok(staged && staged.state === "queued" && !staged.attached && staged.parent === id);
  } finally { afterRefusal.close(); }
  await submit(pane, "/projects task Still coordinator after failed rotation");
  await until(() => {
    const check = readRegistry({ file });
    try { return check.work.tasks("release").some(task => task.title === "Still coordinator after failed rotation"); }
    finally { check.close(); }
  }, "The outgoing coordinator lost task authority after a failed Rex launch", pane);

  assert.deepEqual(failures, []);
  console.log(`Packed Rex: blank browse without writes, active and archived Tasks, ordinary result acknowledgment, saved revision Reader, ${leaf ? "real Markdown and HTML in Leaf" : "HTML fallback without Leaf"}, no auto-open based on stale session focus, and a failed pre-pane rotation that kept its live coordinator.`);
} catch (error) { throw new Error(`${error.message}\n${serverLog}`, { cause: error }); }
finally {
  hold.resolve(); model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
  if (server.exitCode === null) { const exited = once(server, "exit"); server.kill("SIGTERM"); await exited; }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
