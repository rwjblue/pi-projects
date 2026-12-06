#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { line, openRegistry } from "@rwjblue/pi-projects-worker/registry";
import { groupBoard, sidebarLines } from "./board-view.ts";
import { projectSnapshot } from "@rwjblue/pi-projects-worker/work";

async function ordinaryBoard(args: string[]) {
  const projectArgs = args.filter((arg) => /^--project=[a-z0-9][a-z0-9-]{0,63}$/.test(arg));
  const project = projectArgs[0]?.slice("--project=".length);
  const json = args.includes("--json");
  const watch = args.includes("--watch");
  const web = args.includes("--web");
  if (args.includes("--help") || (web && (watch || json)) || projectArgs.length > 1 ||
    args.some((arg) => !["--json", "--watch", "--web", ...projectArgs].includes(arg))) {
    console.log("Usage: pi-projects [--json | --watch | --web] [--project=<slug>]\n--watch refreshes a terminal. --web opens a local dashboard link.\nUse pi-projects launch --help to assign verified workers.");
    process.exitCode = args.includes("--help") ? 0 : 2;
    return;
  }

  const store = openRegistry();
  if (web) {
    try {
      const { serveDashboard } = await import("./dashboard-server.ts");
      const server = await serveDashboard(store, { project });
      console.log(`Pi Projects · open this private link in a browser on this machine:\n${server.url}\nCtrl+C stops the dashboard.`);
      const close = async () => { await server.close(); store.close(); };
      process.once("SIGTERM", close);
      process.once("SIGINT", close);
    } catch (err) {
      store.close();
      throw err;
    }
  } else {
    const tty = watch && !json && process.stdout.isTTY;
    let previous: string | undefined;
    function paint() {
      const snapshot = watch ? projectSnapshot(store, project, project ? "all" : "active") : undefined;
      const rows = snapshot?.rows ?? store.list(project);
      let output;
      if (json) output = JSON.stringify(rows, null, 2);
      else if (tty) output = sidebarLines(rows, snapshot?.tasks ?? [], project, process.stdout.rows - 1)
        .map((part) => line(part, 1500)).join("\n");
      else {
        const board = groupBoard(rows);
        const items = board.filter(({ total }) => total).flatMap(({ label, total, rows }) => [
          `${label.toUpperCase()} · ${total}`,
          ...rows.map((r) => `  ${r.unreadHandoffs ? `[${r.unreadHandoffs} new] ` : ""}${r.title}${!project && r.project ? ` · ${r.project}` : ""}${r.state === "queued" ? " · queued" : ""}${r.note ? ` — ${r.note}` : ""}`),
        ]);
        output = [`Pi Projects · ${project ?? (watch ? "Active projects" : "All chats")}`, "", ...(items.length ? items : ["No tracked chats."])]
          .map((part) => line(part, 1500)).join("\n");
      }
      if (output !== previous) {
        // A Rex sidebar may be narrower than a title; don't let a wrapped row hide the next section.
        process.stdout.write(tty ? `\x1b[2J\x1b[H\x1b[?7l${output}\x1b[?7h\n` : output + "\n");
        previous = output;
      }
    }
    paint();
    if (watch) {
      const timer = setInterval(paint, 1500);
      const close = () => { clearInterval(timer); store.close(); };
      if (tty) process.stdout.on("resize", () => { previous = undefined; paint(); });
      process.once("SIGTERM", close);
      process.once("SIGINT", close);
    } else store.close();
  }
}

const args = process.argv.slice(2);
if (args[0] && !args[0].startsWith("-")) {
  const { managedCLI } = await import("@rwjblue/pi-projects-worker/launch");
  await managedCLI(args, fileURLToPath(import.meta.url));
} else await ordinaryBoard(args);
