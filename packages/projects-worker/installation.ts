import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { socketPath, workerRequest } from "./durable-protocol.ts";

import type { HostInfo } from "./protocol-types.ts";

export const workerVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
// The host and client are standalone Node entrypoints, not imports tsc rewrites.
const suffix = extname(fileURLToPath(import.meta.url));
const hostEntry = fileURLToPath(new URL(`./host${suffix}`, import.meta.url));
export const clientEntry = fileURLToPath(new URL(`./client${suffix}`, import.meta.url));
export const workerHostLog = (file: string) => join(dirname(file), "worker-host.log");
const startups = new Map<string, Promise<HostInfo>>();

// A ping never starts the host. Only a failed connection permits automatic startup.
export async function pingWorkerHost(file: string) {
  if (!process.getuid || !isAbsolute(file)) throw new Error("Durable workers require macOS or Linux and an absolute registry path.");
  let host: HostInfo;
  try { host = await workerRequest(file, { op: "ping" }, 750); }
  catch (err) {
    const error = err as NodeJS.ErrnoException;
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return undefined;
    throw new Error(`Cannot check the Projects worker host for this board: ${error.message}`, { cause: err });
  }
  if (host?.ready !== true || host.packageVersion !== workerVersion) {
    const pid = Number.isSafeInteger(host?.pid) && host.pid > 0 ? ` (PID ${host.pid})` : "";
    throw new Error(`Worker host ${host?.packageVersion ?? "from an older install"}${pid} does not match Projects worker ${workerVersion}. Stop the old host and retry.`);
  }
  return host;
}

async function launchHost(file: string, agentDir: string) {
  const cwd = dirname(file);
  const dir = lstatSync(cwd);
  if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)) {
    throw new Error("Worker registry directory must be an owned private directory (0700).");
  }
  if (Buffer.byteLength(socketPath(file)) >= 100) throw new Error("Worker socket path is too long; choose a shorter private registry directory.");
  const log = workerHostLog(file);
  const fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let error: Error | undefined;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1 || (st.mode & 0o077)) {
      throw new Error("Worker host log must be an owned private file (0600).");
    }
    const child = spawn(process.execPath, [hostEntry, file], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: resolve(agentDir) },
      detached: true, stdio: ["ignore", fd, fd] });
    child.once("error", err => { error = err; });
    child.unref();
  } finally { closeSync(fd); }

  // Another Pi process may race this one; startHost's SQLite lock elects the
  // only writer. Wait for the socket, not for this particular child to win.
  const deadline = performance.now() + 10_000;
  do {
    if (error) throw new Error(`Could not start the Projects worker host: ${error.message}`, { cause: error });
    const host = await pingWorkerHost(file);
    if (host) return host;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Projects worker host did not become ready. See ${log}.`);
}

export async function ensureWorkerHost(file: string, agentDir: string) {
  const host = await pingWorkerHost(file);
  if (host) return host;
  if (!startups.has(file)) {
    startups.set(file, launchHost(file, agentDir).finally(() => startups.delete(file)));
  }
  return startups.get(file)!;
}
