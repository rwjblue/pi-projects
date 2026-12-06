#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { Input, matchesKey, ProcessTerminal, truncateToWidth, TuiMainScreen, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { openRegistry } from "./registry.ts";
import { exactArguments, expect, text, uuid, workerRequest } from "./durable-protocol.ts";
import type { CommandKind, WorkerCommand, WorkerView } from "./protocol-types.ts";

const [fileArg, workerArg, launch] = process.argv.slice(2);
if (!fileArg || !isAbsolute(fileArg) || !uuid(workerArg) || !process.stdin.isTTY) {
  throw new Error("Usage in a terminal: node <worker client> /path/to/durable-board.sqlite worker-id [Rex launch ticket]");
}
const file = fileArg, worker = workerArg;
const store = openRegistry({ file });
const attachedChat = store.get(worker);
if (!attachedChat?.durable) throw new Error("Not a Durable worker in this registry.");
const chat = attachedChat;
const owner = randomUUID();
if (launch && !store.attachWorker(worker, owner, process.pid, process.env.REX_BLOCK, launch)) {
  throw new Error("Rex launch did not match the reserved Durable attachment.");
}
const clean = (value: unknown) => String(value ?? "").replace(/[^\S\n ]|[\p{Cc}\p{Cf}]/gu, char => char === "\n" ? "\n" : char === "\t" ? "  " : "�");
type TranscriptMessage = Message;
const content = (parts: TranscriptMessage["content"]) => typeof parts === "string" ? clean(parts) : (parts ?? []).map(part => {
  if (part.type === "text") return clean(part.text);
  if (part.type === "toolCall") return `${clean(part.name)} ${clean(JSON.stringify(part.arguments))}`;
  return "";
}).filter(Boolean).join("\n");
const terminal = new ProcessTerminal();
const tui = new TuiMainScreen(terminal);
const editor = new Input();
type Approval = {
  command: WorkerCommand; lines: string[]; revision?: number;
  width?: number; height?: number; scroll?: number; reviewed?: number;
  frame?: { width: number; height: number; start: number; page: number; complete: boolean } | undefined;
};
const transcript: TranscriptMessage[] = [];
let view: WorkerView | undefined, approval: Approval | undefined;
let cursor = 0, status = "Connecting…", scroll = 0, busy = false, connected = false, closed = false;
function repaint() { if (!closed) tui.requestRender(); }
function quit() {
  if (closed) return;
  closed = true;
  clearInterval(watch);
  tui.stop();
  if (launch) store.release(worker, owner);
  store.close();
}
const root = {
  get focused() { return editor.focused; },
  set focused(value) { editor.focused = value; },
  invalidate() { editor.invalidate(); },
  handleInput(key: string) {
    if (matchesKey(key, "ctrl+d") || matchesKey(key, "ctrl+c")) { quit(); return; }
    if (approval) {
      const frame = approval.frame;
      const current = frame && frame.width === terminal.columns && frame.height === terminal.rows;
      if (matchesKey(key, "n") || matchesKey(key, "escape")) {
        approval = undefined;
        status = "Cancelled. Nothing sent.";
      } else if (current && matchesKey(key, "pageUp")) {
        approval.scroll = Math.max(0, frame.start - frame.page);
        approval.frame = undefined;
      } else if (current && matchesKey(key, "pageDown")) {
        approval.scroll = frame.start + frame.page;
        approval.frame = undefined;
      } else if (current && frame.complete && matchesKey(key, "y")) {
        const choice = approval;
        approval = undefined;
        void send(choice.command, choice.revision);
      }
      repaint();
      return;
    }
    if (matchesKey(key, "pageUp")) { scroll += 12; repaint(); return; }
    if (matchesKey(key, "pageDown")) { scroll = Math.max(0, scroll - 12); repaint(); return; }
    editor.handleInput(key);
    repaint();
  },
  render(width: number) {
    const wrap = (lines: string[]) => lines.flatMap(line => line.split("\n").flatMap(part => wrapTextWithAnsi(part, Math.max(1, width))));
    if (approval) {
      const height = terminal.rows;
      if (width !== approval.width || height !== approval.height) {
        Object.assign(approval, { width, height, scroll: 0, reviewed: 0 });
      }
      approval.frame = undefined;
      if (width < 16 || height < 3) return [truncateToWidth("Resize · Esc cancel", width)];
      const rows = wrap(approval.lines);
      const page = height - 2;
      const start = Math.min(approval.scroll ?? 0, Math.max(0, rows.length - page));
      const end = Math.min(rows.length, start + page);
      if (start <= approval.reviewed!) approval.reviewed = Math.max(approval.reviewed!, end);
      const complete = end === rows.length && approval.reviewed === end;
      approval.frame = { width, height, page, start, complete };
      const hint = complete ? "y confirm · Esc cancel" : "PgDn review · Esc cancel";
      return [truncateToWidth(`Review ${start + 1}–${end}/${rows.length}`, width), ...rows.slice(start, end),
        ...Array(page - (end - start)).fill(""), truncateToWidth(hint, width)];
    }
    const messages = transcript.flatMap(message => message.role === "system" ? [] :
      [`${message.role === "toolResult" ? `Tool ${clean(message.toolName)}` : clean(message.role)}: ${content(message.content)}`]);
    const streaming = view ? [
      ...(view.partial ? [`assistant (streaming): ${content(view.partial.content)}`] : []),
      ...view.tools.filter(t => t.status !== "done").map(t => `Tool ${clean(t.name)} (${t.status}): ${clean(t.output)}`),
    ] : [];
    const current = view?.question;
    const question = current ? current.kind === "permission" ?
      [`Needs approval: ${clean(current.name)} in ${clean(chat.cwd)} (not sandboxed)`, "Use /allow or /deny to review exact arguments."] :
      [`Question: ${clean(current.args.note)}`, "Use /answer your exact response."] : [];
    const receipts = (view?.receipts ?? []).filter(r => r.state === "expired").slice(-2)
      .map(r => `${r.kind} ${r.id.slice(0, 8)} expired; not sent. Use /follow-up TEXT to resend explicitly.`);
    const mode = view?.effect ? `Uncertain effect: ${view.effect.name}. Inspect externally, then /discard to acknowledge without replay.` :
      view?.stopping ? "Stop unconfirmed. /discard reconciles the existing stop without starting a new run." :
      view?.paused ? "Host restarted; no work resumed. Use /recover or answer the original question explicitly." :
      view?.run ? `Working${view.followUps ? ` · ${view.followUps} follow-up(s) queued` : ""} · /steer TEXT · /follow-up TEXT · /stop` :
      view?.followUps && view.failure ? "Run failed with a follow-up queued. /discard clears the queue; nothing will be sent." :
      "Enter sends a new turn · /follow-up TEXT";
    const heading = wrap([`Projects · ${clean(chat.title)} · ${chat.mode === "read-only" ? "read-only tools" : "writable tools (unsandboxed)"}`]);
    const footer = wrap([status, connected ? mode : "Disconnected; reconnect only reads history.", "PgUp/PgDn scroll · Ctrl+D detach"]);
    const bottom = editor.render(width);
    const rows = wrap([...messages, ...streaming, ...receipts, ...question]);
    const room = Math.max(1, terminal.rows - Math.min(2, heading.length) - Math.min(4, footer.length) - bottom.length - 1);
    const offset = Math.min(scroll, Math.max(0, rows.length - room));
    const start = Math.max(0, rows.length - offset - room);
    const end = rows.length - offset;
    return [...heading.slice(0, 2), ...rows.slice(start, end), ...footer.slice(0, 4), ...bottom];
  },
};

async function send(command: WorkerCommand, revision?: number) {
  if (closed) return;
  let saved = false;
  try {
    store.durable.save(command, { revision });
    saved = true;
    const receipt = await workerRequest(file, { op: "apply", id: command.id });
    status = `${command.kind}: ${receipt.state}`;
  } catch (err) {
    const message = clean((err as Error).message);
    status = saved ? `${message} ID: ${command.id} (/receipt to check).` : `Not sent: ${message}`;
  }
  repaint();
}
editor.onSubmit = async input => {
  const value = input.trim();
  if (closed || !value) return;
  editor.setValue("");
  scroll = 0;
  try {
    if (value === "/detach") { quit(); return; }
    if (!view || !connected) throw new Error("Reconnect before issuing commands.");
    const match = /^(\/\S+)(?:\s+(.+))?$/s.exec(value);
    const action = match ? match[1]! : "send", body = match ? match[2] : value;
    if (action === "/receipt" || action === "/deliver") {
      const saved = uuid(body) ? store.durable.intent(body) : undefined;
      if (!body || saved?.command.worker !== worker) throw new Error("Enter a saved command ID for this worker.");
      if (action === "/receipt") {
        const r = await workerRequest(file, { op: "receipt", worker, id: body });
        status = r ? `${r.kind}: ${r.state}` : "No host receipt; nothing confirmed. /deliver ID explicitly retries this exact intent.";
      } else {
        approval = { command: saved.command, lines: ["Deliver the exact previously saved intent:", clean(JSON.stringify(saved.command, null, 2))] };
      }
      return;
    }
    const actions: Record<string, Exclude<CommandKind, "dispatch">> = { send: "send", "/steer": "steer", "/follow-up": "follow-up", "/answer": "answer",
      "/allow": "decide", "/deny": "decide", "/stop": "stop", "/recover": "recover", "/discard": "recover" };
    const kind = Object.hasOwn(actions, action) ? actions[action] : undefined;
    if (!kind) throw new Error("Unknown action. Use /steer, /follow-up, /answer, /allow, /deny, /stop, /recover, /discard or /detach.");
    const q = view.question;
    if (kind === "answer" && q?.kind !== "question") throw new Error("No parked question.");
    if (kind === "decide" && q?.kind !== "permission") throw new Error("No exact tool approval pending.");
    if (kind === "stop" && !view.run) throw new Error("No active run to stop.");
    const commandBase = { id: randomUUID(), worker, expected: expect(view) };
    const command: WorkerCommand = kind === "answer" ? { ...commandBase, kind, data: { answer: text(body, 2000) } }
      : kind === "decide" ? { ...commandBase, kind, data: { allow: action === "/allow" } }
      : kind === "recover" ? { ...commandBase, kind, data: { action: action === "/discard" ? "discard" : "resume", ...(view.effect ? { effect: view.effect.question } : {}) } }
      : kind === "stop" ? { ...commandBase, kind, data: {} } : { ...commandBase, kind, data: { text: text(body, 6000) } };
    const revision = store.work.task(chat.task, chat.project).updated;
    if (command.kind === "answer" || command.kind === "decide" || command.kind === "stop" || command.kind === "recover") {
      const { kind, data } = command;
      const lines = kind === "decide" ? [ `${data.allow ? "Approve" : "Deny"} ${q!.name} · exact arguments:`,
        exactArguments(q!.args), `Workspace: ${clean(chat.cwd)} · ${q!.policy} · expires ${new Date(q!.deadline).toISOString()}`]
        : kind === "answer" ? [`Question: ${clean(q!.args.note)}`, `Answer: ${clean(data.answer)}`]
        : kind === "stop" ? [`Stop the current run ${view.run}? Closing the tab does not stop it.`]
        : [data.action === "discard" ? "Discard interrupted work without replay. Confirm only after checking any external effects." : "Resume the original paused run explicitly."];
      approval = { command, lines, revision };
    } else await send(command, revision);
  } catch (err) { status = clean((err as Error).message); }
  finally { repaint(); }
};

async function refresh() {
  if (busy || closed) return;
  busy = true;
  try {
    view = await workerRequest(file, { op: "inspect", worker });
    for (;;) {
      const batch = await workerRequest(file, { op: "history", worker, after: cursor });
      if (!batch.length) break;
      for (const entry of batch) {
        if (entry.id <= cursor) continue;
        cursor = entry.id;
        transcript.push(...(entry.model ?? []));
      }
      if (batch.length < 30 || closed) break;
    }
    if (!connected) status = "Connected. Watching the saved worker.";
    connected = true;
    if (launch && !closed) store.heartbeat(worker, owner);
  } catch { connected = false; }
  finally { busy = false; repaint(); }
}
const watch = setInterval(() => void refresh(), 180);
for (const event of ["SIGHUP", "SIGINT", "SIGTERM"]) process.once(event, quit);
tui.addChild(root);
tui.setFocus(root);
tui.start();
void refresh();
