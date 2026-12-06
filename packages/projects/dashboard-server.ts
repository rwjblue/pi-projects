import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { AddressInfo } from "node:net";
import type { Registry } from "@rwjblue/pi-projects-worker/registry";
import type { DashboardSnapshot } from "./board-view.ts";
import { projectSnapshot } from "@rwjblue/pi-projects-worker/work";

const host = "127.0.0.1";
// Rex forwards TCP, so a browser on the client may use a different loopback port.
function loopbackOrigin(authority: string | undefined) {
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(authority ?? "");
  return match && Number(match[2]) <= 65535 ? `http://${authority}` : undefined;
}

export function libraryUrl(address: string, project?: string, rex = false) {
  const url = new URL(address);
  if (rex) url.hostname = "localhost";
  url.searchParams.set("view", "library");
  if (project) url.searchParams.set("project", project);
  return url.href;
}
// Native source and the staged package expose the same dashboard URLs.
const source = import.meta.url.endsWith(".ts");
const suffix = source ? ".ts" : ".js";
const javascript = "text/javascript; charset=utf-8";
const shared = "./board-view" + suffix;
const assets = new Map<string, readonly [file: string, type: string]>([
  ["/", ["./dashboard/index.html", "text/html; charset=utf-8"]],
  ["/board.css", ["./dashboard/board.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["./dashboard/app" + suffix, javascript]],
  ["/board-view.mjs", [shared, javascript]],
  ["/board-view" + suffix, [shared, javascript]],
]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

async function readSeen(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") return;
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024) return;
  }
  try {
    const row = JSON.parse(body) as { id?: unknown; updated?: unknown; reportId?: unknown } | null;
    if (typeof row?.id === "string" && typeof row.updated === "number" && Number.isSafeInteger(row.updated) &&
      (row.reportId === null || typeof row.reportId === "string")) {
      return { id: row.id, updated: row.updated, reportId: row.reportId };
    }
  } catch { /* malformed request */ }
}

/** Serve only the local board and its acknowledgment action. No chat or shell access. */
export async function serveDashboard(store: Registry, { project, onBoard }: { project?: string | undefined; onBoard?: () => void } = {}) {
  const key = randomBytes(24).toString("base64url");
  const stripped = new Map<string, string>();
  const server = createServer({ requestTimeout: 5000, keepAliveTimeout: 2000 }, async (req, res) => {
    const send = (status: number, body: string | Buffer = "", type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { ...headers, "Content-Type": type }).end(body);
    };
    try {
      const clientOrigin = loopbackOrigin(req.headers.host);
      if (!clientOrigin || (req.headers.origin && req.headers.origin !== clientOrigin)) return send(403);
      const asset = req.url?.startsWith("/?") ? "/" : req.url;
      const allowed = asset && assets.get(asset);
      if (req.method === "GET" && allowed) {
        const [file, type] = allowed;
        if (!source || type !== javascript) return send(200, readFileSync(new URL(file, import.meta.url)), type);
        let body = stripped.get(file);
        if (body === undefined) {
          body = stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), "utf8"), { mode: "strip" });
          stripped.set(file, body);
        }
        return send(200, body, type);
      }
      if (req.url !== "/api/board" && req.url !== "/api/seen") return send(404);
      if (req.headers.authorization !== `Bearer ${key}`) return send(401);
      if (req.method === "GET" && req.url === "/api/board") {
        const snapshot = projectSnapshot(store, undefined, "all");
        const rows = snapshot.rows.map(({ id, title, project, parent, cwd, state, note, attached, mode, updated, reportId, reportState, reportNote, task, unreadHandoffs }) =>
          ({ id, title, project, parent, cwd, state, note, attached, mode, updated, reportId, reportState, reportNote, task, unreadHandoffs }));
        const board = { ...snapshot, project, rows } satisfies DashboardSnapshot;
        send(200, JSON.stringify(board), "application/json");
        onBoard?.();
        return;
      }
      if (req.method === "POST" && req.url === "/api/seen") {
        if (req.headers.origin !== clientOrigin) return send(403);
        const row = await readSeen(req);
        if (!row) return send(400);
        return send(store.seen(row.id, row.updated, row.reportId) ? 204 : 409);
      }
      send(405);
    } catch {
      if (!res.headersSent && !res.destroyed) send(503, "Board temporarily unavailable.");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => { server.off("error", reject); resolve(); });
  });
  const origin = `http://${host}:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/#${key}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
      server.closeAllConnections();
    }),
  };
}
