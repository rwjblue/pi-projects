import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { NativeTool } from "./managed-authority.ts";

const maxFile = 256 * 1024;
const maxOutput = 48 * 1024;
export const managedTools = {
  read: { description: "Read bounded regular UTF-8 text. Offset is a 1-based line number.",
    parameters: obj({ path: str(), offset: opt(int()), limit: opt(int()) }) },
  edit: { description: "Replace one exact oldText match in a regular text file inside the assigned checkout.",
    parameters: obj({ path: str(), oldText: str(), newText: str() }) },
  write: { description: "Create or overwrite a regular text file in an existing directory inside the assigned checkout.",
    parameters: obj({ path: str(), content: str() }) },
  bash: { description: "Run Bash with the host account's access, starting in the assigned checkout. Not a sandbox.",
    parameters: obj({ command: str(), timeout: opt(int()) }) },
} as const;

// With Bash enabled a malicious same-UID program is outside this policy's
// threat model. Native mutations, however, don't inherit its host-wide access.
const isWithin = (root: string, target: string) => {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};
const protectedNames = new Set([".pi", ".git", ".jj", "node_modules"]);
function writePath(cwd: string, path: string, protectedPaths: readonly string[]) {
  const file = join(realpathSync.native(dirname(path)), basename(path));
  let canonicalFile = file;
  try { canonicalFile = realpathSync.native(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  const candidates = [path, file, canonicalFile];
  if (candidates.some(candidate => !isWithin(cwd, candidate))) throw new Error("Native mutation must stay inside the assigned checkout.");
  if (candidates.some(candidate => relative(cwd, candidate).split(sep).some(name => protectedNames.has(name.toLowerCase())))) {
    throw new Error("Native mutation of profile, VCS or dependency state is unavailable.");
  }
  for (const protectedPath of protectedPaths) {
    let real = protectedPath;
    try { real = realpathSync.native(protectedPath); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    // Check lexical and resolved locations. Terminal symlinks and hard links
    // are rejected independently, including aliases to files outside these roots.
    if (candidates.some(candidate => isWithin(protectedPath, candidate) || isWithin(real, candidate))) {
      throw new Error("Native mutation of managed or installed runtime state is unavailable.");
    }
  }
  return file;
}
function fileOpen(file: string, mutable: boolean, create = false) {
  // With a trusted local account there is no filesystem adversary racing
  // directory renames. Still, validate before opening and use the same FD for
  // the regular-file/alias check, edit read, and write.
  let found;
  try { found = lstatSync(file); }
  catch (err) { if (!create || (err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  if (found && (!found.isFile() || (mutable && found.nlink !== 1))) throw new Error("Not a regular file for this operation, or it has aliases.");
  const fd = openSync(file, (mutable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NONBLOCK | constants.O_NOFOLLOW |
    (found ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (mutable && st.nlink !== 1) || st.size > maxFile || (found && (found.ino !== st.ino || found.dev !== st.dev))) {
      throw new Error("File is special, changed, aliased, or exceeds the managed bound.");
    }
    return { fd, created: !found };
  } catch (err) {
    closeSync(fd);
    if (!found) throw new UncertainManagedEffect("A file may have been created. Inspect the checkout before discarding.");
    throw err;
  }
}
function readText(fd: number) {
  const buf = Buffer.alloc(maxFile + 1);
  let offset = 0;
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, offset);
    if (!n) break;
    offset += n;
  }
  if (offset > maxFile || buf.subarray(0, offset).includes(0)) throw new Error("File is not bounded text.");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, offset));
}
const string = (arg: unknown, limit: number, empty = false) => {
  if (typeof arg !== "string" || (!empty && !arg.length) || !arg.isWellFormed() || arg.includes("\0") || Buffer.byteLength(arg) > limit) {
    throw new Error("Invalid or oversized text argument.");
  }
  return arg;
};
function integer(input: unknown, fallback: number, max: number) {
  const n = input === undefined ? fallback : input;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) throw new Error("Invalid integer bound.");
  return n;
}
export class UncertainManagedEffect extends Error {}

function shell(cwd: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const command = string(args.command, 16_384), seconds = integer(args.timeout, 60, 300);
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn("/bin/bash", ["--noprofile", "--norc", "-c", command], {
      cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      // No startup hooks, model keys, or credential helpers from the launcher.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? cwd, LANG: "C.UTF-8" },
    });
    let output = Buffer.alloc(0), truncated = false, stopped = false, settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    function collect(chunk: Buffer) {
      if (output.length + chunk.length > maxOutput) truncated = true;
      output = Buffer.concat([output, chunk]).subarray(-maxOutput);
    }
    function kill(sig: NodeJS.Signals) {
      if (child.pid) { try { process.kill(-child.pid, sig); } catch { /* already exited */ } }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      kill("SIGTERM");
      killTimer = setTimeout(() => {
        kill("SIGKILL");
        // A descendant may have escaped the process group while holding the
        // pipes. Do not wait forever, or claim the shell effects settled.
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        interrupted();
      }, 500);
    }
    const timeout = setTimeout(stop, seconds * 1000);
    const done = () => { clearTimeout(timeout); clearTimeout(killTimer); signal?.removeEventListener("abort", stop); };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    function interrupted() {
      if (settled) return;
      settled = true; done();
      reject(new UncertainManagedEffect("Shell interrupted. Inspect external effects before discarding."));
    }
    child.once("error", err => {
      if (settled) return;
      if (stopped || child.pid) return interrupted();
      settled = true; done(); reject(err);
    });
    child.once("close", (code, sig) => {
      if (settled) return;
      if (stopped || sig) { kill("SIGKILL"); return interrupted(); }
      settled = true; done();
      resolve(`${truncated ? "[Earlier output omitted]\n" : ""}${output.toString()}\nExit code: ${code}`);
    });
  });
}

export function exactKeys(args: unknown, allowed: readonly string[]): asserts args is Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => !allowed.includes(key))) {
    throw new Error("Unknown or invalid tool arguments.");
  }
}

export async function runManagedTool(name: NativeTool, cwd: string, args: Record<string, unknown>, protectedPaths: readonly string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (name === "bash") {
    exactKeys(args, ["command", "timeout"]);
    return shell(cwd, args, signal);
  }
  const path = resolve(cwd, string(args.path, 4096));
  if (name === "read") {
    exactKeys(args, ["path", "offset", "limit"]);
    const offset = integer(args.offset, 1, maxFile), limit = integer(args.limit, 1000, 3000);
    const { fd } = fileOpen(realpathSync(path), false);
    try {
      const lines = readText(fd).split("\n");
      const buf = Buffer.from(lines.slice(offset - 1, offset - 1 + limit).join("\n"));
      return buf.length <= maxOutput ? buf.toString() : `${buf.subarray(0, maxOutput).toString()}\n[Output capped]`;
    } finally { closeSync(fd); }
  }
  exactKeys(args, name === "write" ? ["path", "content"] : ["path", "oldText", "newText"]);
  const file = writePath(cwd, path, protectedPaths);
  // Validate contents before creating a new file.
  const write = name === "write" ? string(args.content, maxFile, true) : undefined;
  const { fd, created } = fileOpen(file, true, write !== undefined);
  let mutating = created;
  try {
    let content = write;
    if (content === undefined) {
      const source = readText(fd), old = string(args.oldText, maxFile), replacement = string(args.newText, maxFile, true);
      const at = source.indexOf(old);
      if (at < 0 || source.lastIndexOf(old) !== at) throw new Error("Expected one exact edit match.");
      content = string(source.slice(0, at) + replacement + source.slice(at + old.length), maxFile, true);
    }
    const bytes = Buffer.from(content);
    signal?.throwIfAborted();
    mutating = true;
    ftruncateSync(fd, 0);
    for (let n = 0; n < bytes.length;) {
      const got = writeSync(fd, bytes, n, bytes.length - n, n);
      if (!got) throw new Error("File write stalled.");
      n += got;
    }
    return `${name === "edit" ? "Edited" : "Wrote"} ${bytes.length} bytes.`;
  } catch (err) {
    if (mutating) throw new UncertainManagedEffect("Native mutation may have changed the file. Inspect before discarding.", { cause: err });
    throw err;
  } finally {
    try { closeSync(fd); }
    catch (err) { throw new UncertainManagedEffect("File close failed. Inspect before discarding.", { cause: err }); }
  }
}
