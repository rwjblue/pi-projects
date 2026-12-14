#!/usr/bin/env node
import { readRegistry, upgradeRegistry } from "./client.ts";
import { line } from "./types.ts";
import { groupBoard } from "./board-view.ts";

function ordinaryBoard(args: string[]) {
  const projectArgs = args.filter(arg => /^--project=[a-z0-9][a-z0-9-]{0,63}$/.test(arg));
  const project = projectArgs[0]?.slice("--project=".length);
  const json = args.includes("--json");
  if (args.includes("--help") || projectArgs.length > 1 || args.some(arg => !["--json", ...projectArgs].includes(arg))) {
    console.log("Usage: pi-projects [--json] [--project=<slug>]\n       pi-projects digest [<slug>]\nOpen /projects in Pi for Tasks, Library, and Coordinator Loop.\nUse pi-projects upgrade --help to upgrade a PRD1 registry.");
    process.exitCode = args.includes("--help") ? 0 : 2;
    return;
  }
  const store = readRegistry();
  try {
    const rows = store?.list(project) ?? [];
    if (json) console.log(JSON.stringify(rows, null, 2));
    else {
      const items = groupBoard(rows).filter(({ total }) => total).flatMap(({ label, total, rows }) => [
        `${label.toUpperCase()} · ${total}`,
        ...rows.map(r => `  ${r.unreadHandoffs ? `[${r.unreadHandoffs} new] ` : ""}${r.title}${!project && r.project ? ` · ${r.project}` : ""}${r.state === "queued" ? " · queued" : ""}${r.note ? ` — ${r.note}` : ""}`),
      ]);
      console.log([`Pi Projects · ${project ?? "All chats"}`, "", ...(items.length ? items : ["No tracked chats."])]
        .map(part => line(part, 1500)).join("\n"));
    }
  } finally { store?.close(); }
}

function upgrade(args: string[]) {
  const [offline, option, backup] = args;
  if (offline !== "--offline" || option !== "--backup" || !backup || args.length !== 3) {
    console.log("Usage: pi-projects upgrade --offline --backup <new-private-sqlite-file>\nClose all old Projects sessions and sidecars first. Back up worker histories and Pi transcripts with the board; see guides/storage.md.");
    process.exitCode = args.includes("--help") ? 0 : 2;
    return;
  }
  upgradeRegistry(backup);
  console.log("Upgraded the ordinary Projects registry. The previous board is in the specified backup. No worker history was changed.");
}

function digest(args: string[]) {
  if (args.includes("--help") || args.length > 1) {
    console.log("Usage: pi-projects digest [<slug>]\nPrint the rendered current.md digest for one project or all active projects.");
    process.exitCode = args.includes("--help") ? 0 : 2;
    return;
  }
  const store = readRegistry();
  try {
    if (!store) { console.log("No Projects registry exists."); return; }
    const projects = store.work.projects().filter(p => p.archivedAt == null);
    const targets = args[0] ? projects.filter(p => p.name === args[0]) : projects;
    if (!targets.length) {
      throw new Error(args[0] ? `No active project named ${args[0]}.` : "No active projects.");
    }
    const outputs = targets.map(p => {
      const coord = store.get(p.coordinator);
      return store.loop.renderCurrentMarkdown(p.name, coord?.cwd).trimEnd();
    });
    console.log(outputs.join("\n\n---\n\n"));
  } finally { store?.close(); }
}

const args = process.argv.slice(2);
if (args[0] === "launch") {
  console.error("`pi-projects launch` (the standalone REPL host) has been retired. Open an ordinary Pi chat and use `/projects new <slug>` or `/projects attach <slug>` with `pi-subagents` instead.");
  process.exitCode = 2;
} else if (args[0] === "digest") {
  try { digest(args.slice(1)); }
  catch (err) { console.error(line(String(err), 500)); process.exitCode = 1; }
} else if (args[0] !== "upgrade" && args[0] && !args[0].startsWith("-")) {
  console.error("Managed worker store commands have been retired. Use the standalone `projects` CLI and `pi-subagents` from an attached coordinator instead.");
  process.exitCode = 2;
} else {
  try { if (args[0] === "upgrade") upgrade(args.slice(1)); else ordinaryBoard(args); }
  catch (err) { console.error(line(String(err), 500)); process.exitCode = 1; }
}
