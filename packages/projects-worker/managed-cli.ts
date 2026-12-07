import { spawn } from "node:child_process";
import { constants, openSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createManagedLaunch, managedSocket, openManaged, destination, type ManagedStore } from "./managed-authority.ts";
import { uuid } from "./durable-protocol.ts";
import { managedProtocolVersion, sendManaged, workerVersion, type ManagedRequest } from "./managed-wire.ts";
import { defaultFile } from "./registry.ts";

const help = `Usage: pi-projects launch --store NEW_DIR --preset local|inspect --url URL --model ID --objective TEXT
  Optional: --cwd PATH --minutes N --tools read,edit,write,bash | --no-tools
  Local tools: Bash has your account's access, including Projects state. Not a sandbox.
  Inspect: regular-text reads, not confined to the checkout. No shell, edit or write.
  Use a literal PI_PROJECTS_MANAGED_KEY if your endpoint needs it; no Pi auth/profile is loaded.
  No resume, reload, alternate model, native worker, or old-store import.
Usage: pi-projects COMMAND --store DIR [options]
  status [--json] | inspect --worker ID | stop --worker ID | revoke
  narrow --tools LIST | steer --worker ID --run ID --text TEXT
  answer --worker ID --question ID --text TEXT | discard --worker ID --marker ID
  cleanup (after host loss; never resumes) | shutdown (no active work)
`;
const options = {
  store: { type: "string" }, preset: { type: "string" }, cwd: { type: "string" }, objective: { type: "string" }, url: { type: "string" },
  model: { type: "string" }, minutes: { type: "string" }, tools: { type: "string" }, "no-tools": { type: "boolean" }, json: { type: "boolean" },
  worker: { type: "string" }, question: { type: "string" }, run: { type: "string" }, text: { type: "string" }, marker: { type: "string" },
} as const;
const commands = {
  launch: ["preset", "cwd", "objective", "url", "model", "minutes", "tools", "no-tools"], status: ["json"], revoke: [], narrow: ["tools"],
  inspect: ["worker"], answer: ["worker", "question", "text"], steer: ["worker", "run", "text"], stop: ["worker"],
  discard: ["worker", "marker"], cleanup: [], shutdown: [],
} as const;
const printable = (part: string) => part.replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : "�");
const log = (part: string) => console.log(printable(part));
const fail = (err: unknown) => console.error(printable((err as Error).message));
const toolsList = (value: string) => value.length ? value.split(",") : [];
const hostLog = (dir: string) => join(dir, "managed-host.log");
const toHost = (store: ManagedStore, input: ManagedRequest) => sendManaged(managedSocket(store.dir), input);

async function launchHost(store: ManagedStore, key: string | undefined, cleanup: boolean) {
  // No Pi profile, proxy, startup script, executable auth, or alternate
  // model configuration from the terminal environment in this host.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), ...(key !== undefined ? { PI_PROJECTS_MANAGED_KEY: key } : {}) };
  const fd = openSync(hostLog(store.dir), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let startupError: Error | undefined;
  try {
    const current = fileURLToPath(import.meta.url);
    const host = fileURLToPath(new URL(current.endsWith(".ts") ? "./managed-host.ts" : "./managed-host.js", import.meta.url));
    const child = spawn(process.execPath, [host, store.dir, ...(cleanup ? ["--cleanup"] : [])],
      { cwd: store.dir, env, detached: true, stdio: ["ignore", fd, fd] });
    child.on("error", err => { startupError = err; });
    child.on("exit", code => { startupError = new Error(`Managed host exited (${code}). See ${hostLog(store.dir)}.`); });
    child.unref();
  } finally { closeSync(fd); }
  const deadline = performance.now() + 8000;
  do {
    if (startupError) throw startupError;
    let reply;
    try { reply = await sendManaged(managedSocket(store.dir), { op: "ping" }, 500); }
    catch (err) {
      if (!["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await delay(75); continue;
    }
    const info = reply as { ready?: boolean; version?: number; workerVersion?: string; launch?: string; epoch?: string; cleanup?: boolean };
    if (info?.ready !== true || info.version !== managedProtocolVersion || info.workerVersion !== workerVersion ||
        info.launch !== store.launch.id || info.cleanup !== cleanup || !uuid(info.epoch) ||
        (!cleanup && store.checkAttached().host !== info.epoch)) throw new Error("Wrong host for the managed launch. Nothing attached.");
    return;
  } while (performance.now() < deadline);
  throw new Error(`No matching managed host. See ${hostLog(store.dir)}.`);
}

function board(store: ManagedStore, json = false) {
  const { id, task, coordinator, cwd, preset, objective, expires, destination: target, noTools } = store.launch;
  const tools = store.tools();
  const workers = store.status();
  let authority = "attached";
  try { store.checkAttached(); } catch (err) { authority = (err as Error).message; }
  if (json) return log(JSON.stringify({ launch: id, task, coordinator, cwd, preset, objective, expires, target, authority, tools, noTools, workers }, null, 2));
  log([`Pi Projects · ${preset === "local" ? "Local tools (unsandboxed)" : "Inspect (native read only)"}`,
    `Operator assignment ${task}: ${objective}`, `Checkout: ${cwd}`, `Pinned model: ${target.model} at ${target.url}`,
    `Native tools: ${tools.join(", ") || "none"}${noTools ? "; project tools disabled" : ""}`,
    `Launch expires: ${new Date(expires).toISOString()} · ${authority}`,
    ...workers.map(row => `${row.title} · ${row.state} · ${row.id} · ${row.tools.join(", ") || "no native tools"}` +
      `${row.reason ? ` · ${row.reason}` : ""}${row.operation && row.reason ? ` · ${row.operation.kind} marker ${row.operation.id}` : ""}` +
      `${row.blocker ? `\n  Needs you (${row.blocker.question}): ${row.blocker.note}` : ""}` +
      `${row.report ? `\n  ${row.report.state}: ${row.report.note}` : ""}`),
  ].join("\n"));
}

async function runTerminal(store: ManagedStore, key: string | undefined) {
  const { openManagedCoordinator } = await import("./managed-coordinator.ts");
  const coordinator = await openManagedCoordinator(store, key);
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY), historySize: 0 });
  let work: Promise<void> | undefined, closed = false, lastInput = Date.now();
  const quit = () => { closed = true; input.close(); };
  input.on("SIGINT", quit);
  for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.once(sig, quit);
  const prompt = () => { if (!closed && process.stdin.isTTY) input.prompt(true); };
  input.setPrompt("Projects> ");
  function turn(message?: string) {
    if (work) { log("Coordinator is busy. Use /projects to check status."); return; }
    work = coordinator.prompt(message).then(reply => { if (reply) log(reply); }).catch(fail).finally(() => { work = undefined; prompt(); });
  }
  const timer = setInterval(() => {
    try {
      store.heartbeat();
      store.checkAttached();
      if (!work && !input.line && Date.now() - lastInput > 750 && coordinator.pending()) turn();
    } catch { /* A closed grant must not wake the session. Local controls remain. */ }
  }, 500);
  const done = Promise.withResolvers<void>();
  input.once("close", () => done.resolve());
  const workerId = (arg: string | undefined) => { if (!uuid(arg)) throw new Error("Use the full worker ID."); return arg; };
  async function command(value: string) {
    if (closed) return;
    lastInput = Date.now();
    const line = value.trim();
    if (!line) return prompt();
    if (line === "/quit") return quit();
    if (line === "/projects") {
      board(store);
    } else if (line === "/revoke") {
      store.revoke(); await coordinator.abort(); log("Launch revoked. No new run, tool or model send will be admitted.");
    } else if (line.startsWith("/stop ")) {
      store.cut(workerId(line.slice(6)), "Stopped by operator"); log("Stop recorded. Check /projects for settlement.");
    } else if (/^[/!]/u.test(line)) {
      log("Unsupported entry or shell escape. This coordinator has only /projects, /stop ID, /revoke and /quit.");
    } else return turn(line);
    prompt();
  }
  input.on("line", line => { void command(line).catch(err => { fail(err); prompt(); }); });
  board(store);
  log(`Managed coordinator (fresh, in memory). /projects · /stop ID · /revoke · /quit\nLocal worker controls: pi-projects status --store ${JSON.stringify(store.dir)}`);
  // The objective is a system binding, not a slash-command-capable input.
  turn("Coordinate and verify the pinned operator assignment.");
  try { await done.promise; }
  finally {
    closed = true;
    clearInterval(timer);
    for (const sig of ["SIGHUP", "SIGTERM", "SIGINT"] as const) process.off(sig, quit);
    store.detach();
    try { await coordinator.abort(); await work; } finally { coordinator.close(); }
  }
}

export async function managedCLI([command, ...args]: string[], entry: string) {
  if (!command || command === "--help" || args.includes("--help")) return log(help);
  try {
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Managed launch requires macOS or Linux.");
    if (process.env.NODE_OPTIONS || process.execArgv.length) throw new Error("Run verified Projects with plain Node and no NODE_OPTIONS or custom loaders.");
    if (!Object.hasOwn(commands, command)) throw new Error(help);
    const { values, tokens } = parseArgs({ args, options, tokens: true });
    const action = command as keyof typeof commands;
    const names = tokens.flatMap(t => t.kind === "option" ? [t.name] : []);
    if (new Set(names).size !== names.length || names.some(name => name !== "store" && !(commands[action] as readonly string[]).includes(name))) {
      throw new Error("Repeated or unsupported option for this managed command.");
    }
    if (!values.store) throw new Error("Supply --store DIR. No managed store is selected implicitly.");
    const required = (name: "objective" | "url" | "model" | "worker" | "question" | "run" | "text" | "marker") => {
      if (!values[name]) throw new Error(`Supply --${name}.`);
      return values[name];
    };
    process.umask(0o077);
    if (action === "launch") {
      const preset = values.preset;
      if (preset !== "inspect" && preset !== "local") throw new Error("Choose --preset local (unsandboxed) or inspect.");
      const key = process.env.PI_PROJECTS_MANAGED_KEY;
      delete process.env.PI_PROJECTS_MANAGED_KEY;
      const protectedPaths = [import.meta.dirname, dirname(entry), process.execPath, join(homedir(), ".pi", "agent"), dirname(defaultFile())];
      if (process.env.PI_CODING_AGENT_DIR) protectedPaths.push(process.env.PI_CODING_AGENT_DIR);
      const store = createManagedLaunch({ dir: values.store, cwd: values.cwd ?? process.cwd(), preset, objective: required("objective"),
        protectedPaths, target: destination(required("url"), required("model")), minutes: Number(values.minutes ?? 60),
        ...(values.tools === undefined ? {} : { requested: toolsList(values.tools) }), noTools: values["no-tools"] ?? false });
      const heartbeat = setInterval(() => store.heartbeat(), 1000);
      try { await launchHost(store, key, false); await runTerminal(store, key); }
      finally { clearInterval(heartbeat); store.detach(); store.close(); }
      return;
    }
    const store = openManaged(values.store);
    try {
      if (action === "status") return board(store, values.json);
      if (action === "revoke") { store.revoke(); return log("Launch revoked."); }
      if (action === "narrow") {
        if (values.tools === undefined) throw new Error("Supply a smaller --tools list (or --tools='' for none).");
        return log(`Native ceiling: ${store.narrow(toolsList(values.tools)).join(", ") || "none"}`);
      }
      if (action === "cleanup") { await launchHost(store, undefined, true); return log("Cleanup host started. It cannot re-arm any run."); }
      if (action === "shutdown") { await toHost(store, { op: "shutdown" }); return log("Managed host is shutting down."); }
      const worker = required("worker");
      if (!uuid(worker)) throw new Error("Use the full worker ID.");
      if (action === "stop") { store.cut(worker, "Stopped by operator"); return board(store); }
      const request = action === "inspect" ? { op: action, worker } as const : action === "discard" ? { op: action, worker, marker: required("marker") } :
        action === "steer" ? { op: action, worker, run: required("run"), text: required("text") } :
          { op: "answer" as const, worker, question: required("question"), text: required("text") };
      log(JSON.stringify(await toHost(store, request), null, 2));
    } finally { store.close(); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST" && command === "launch") fail(new Error("A managed launch needs a fresh store. No saved session or worker context was loaded."));
    else fail(err);
    process.exitCode = 2;
  }
}
