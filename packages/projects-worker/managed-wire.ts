import { createConnection, createServer, type Socket } from "node:net";
import { chmodSync, lstatSync, readFileSync, unlinkSync } from "node:fs";

export const managedProtocolVersion = 1;
export const workerVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
const maxRequest = 16 * 1024;
const maxResponse = 256 * 1024;
export type ManagedRequest =
  | { op: "ping" | "shutdown" }
  | { op: "apply"; worker: string; intent: string }
  | { op: "inspect" | "stop"; worker: string }
  | { op: "steer"; worker: string; run: string; text: string }
  | { op: "answer"; worker: string; question: string; text: string }
  | { op: "discard"; worker: string; marker: string };

function readLine(socket: Socket, limit: number, receive: (frame: string) => void) {
  let size = 0;
  const parts: Buffer[] = [];
  function read(part: Buffer) {
    size += part.length;
    if (size > limit) { socket.destroy(new Error("Managed request/reply too large.")); return; }
    parts.push(part);
    if (!part.includes(10)) return;
    socket.off("data", read);
    receive(Buffer.concat(parts).toString());
  }
  socket.on("data", read);
}

export async function serveManaged(path: string, handle: (request: ManagedRequest) => Promise<unknown>) {
  try {
    if (!lstatSync(path).isSocket()) throw new Error("The managed socket path is not a socket.");
    unlinkSync(path);
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  const peers = new Set<Socket>();
  const requests = new Set<Promise<void>>();
  const server = createServer(socket => {
    peers.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => peers.delete(socket));
    socket.setTimeout(8000, () => socket.destroy());
    readLine(socket, maxRequest, frame => {
      const current = (async () => {
        try {
          const input = JSON.parse(frame) as ManagedRequest & { v: number };
          if (input?.v !== managedProtocolVersion) throw new Error("Unsupported managed host protocol.");
          const output = JSON.stringify({ ok: true, value: await handle(input) });
          if (Buffer.byteLength(output) > maxResponse) throw new Error("Managed reply exceeds its bound.");
          socket.end(output + "\n");
        } catch (err) { socket.end(JSON.stringify({ ok: false, error: (err as Error).message }) + "\n"); }
      })();
      requests.add(current);
      void current.finally(() => requests.delete(current));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  chmodSync(path, 0o600);
  return async () => {
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled(requests);
  };
}

export function sendManaged(path: string, request: ManagedRequest, timeout = 5000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("Managed delivery not confirmed. Check status; don't redispatch the same work.")));
    socket.setTimeout(timeout, () => socket.destroy(new Error("Managed host didn't confirm delivery; check status.")));
    socket.on("connect", () => socket.write(JSON.stringify({ ...request, v: managedProtocolVersion }) + "\n"));
    readLine(socket, maxResponse, frame => {
      try {
        const response = JSON.parse(frame) as { ok: true; value: unknown } | { ok: false; error: string };
        if (response.ok) resolve(response.value);
        else reject(new Error(response.error));
      } catch (err) { reject(err); }
      socket.destroy();
    });
  });
}
