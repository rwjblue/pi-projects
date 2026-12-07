import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { checkStaticHtml, documentReference, entryFilename, type Entry } from "@rwjblue/pi-projects-worker/work";
import { assertLocal, inspect, localServer, located, view, type RexExec } from "./rex-home.ts";

const run = promisify(execFile);
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

function privateDir(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077)) {
    throw new Error("Projects viewer directories must be private, local directories.");
  }
  return path;
}

/** SQLite is authoritative. Never follow a stored source path, or overwrite a
 * viewer copy (which another pane may already have open). */
export function materialize(file: string, entry: Entry) {
  if (!process.getuid || !isAbsolute(file) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.id) ||
      !Number.isSafeInteger(entry.revision) || entry.revision < 1 || !["markdown", "text", "html"].includes(entry.format)) {
    throw new Error("Cannot materialize this Library revision on this host.");
  }
  if (entry.format === "html") checkStaticHtml(entry.body);
  const root = dirname(file);
  const st = lstatSync(root);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) throw new Error("Unsafe Projects state directory.");
  const base = privateDir(join(realpathSync(root), "documents"));
  const dir = privateDir(join(privateDir(join(base, entry.id)), String(entry.revision)));
  const destination = join(dir, entryFilename(entry));
  const bytes = Buffer.from(entry.body, "utf8");
  if (!bytes.length || bytes.length > 256_000) throw new Error("Document exceeds the viewer copy limit.");
  const matches = () => {
    let fd: number;
    try { fd = openSync(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (err) { if (missing(err)) return false; throw err; }
    try {
      const saved = fstatSync(fd);
      if (!saved.isFile() || saved.nlink !== 1 || saved.uid !== st.uid || (saved.mode & 0o077) || saved.size !== bytes.length ||
          !readFileSync(fd).equals(bytes)) throw new Error("Viewer copy is not the saved Library revision.");
      return true;
    } finally { closeSync(fd); }
  };
  if (!matches()) {
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    try {
      try { linkSync(tmp, destination); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    } finally { unlinkSync(tmp); }
    if (!matches()) throw new Error("Viewer copy was removed before opening.");
  }
  return destination;
}

export async function findLeaf(env = process.env) {
  const probe = async (bin: string, args: string[]) => (await run(bin, args, { env, timeout: 2000, killSignal: "SIGKILL", maxBuffer: 4096 })).stdout.trim();
  const executable = async (path: string) => {
    try {
      await access(path, constants.X_OK);
      const resolved = await realpath(path);
      if ((await stat(resolved)).isFile()) return resolved;
    } catch { /* Not installed at this path. */ }
  };
  const find = async (name: string) => {
    for (const dir of (env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
      const bin = await executable(join(dir, name));
      if (bin) return bin;
    }
  };
  try {
    let leaf = await find("leaf");
    if (!leaf || basename(leaf) === "mise") {
      const mise = leaf ?? await find("mise");
      if (!mise) return;
      const selected = await probe(mise, ["which", "leaf"]);
      if (!isAbsolute(selected)) return;
      leaf = await executable(selected);
    }
    if (leaf && basename(leaf) === "leaf" && /^leaf \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(await probe(leaf, ["--version"]))) return leaf;
  } catch { /* Keep the saved reference and the Pi reader. */ }
}

export async function openDocumentInLeaf({ exec, anchor, file, entry, active, leafPath = findLeaf }:
  { exec: RexExec; anchor?: string | undefined; file: string; entry: Entry; active: () => boolean;
    leafPath?: typeof findLeaf }) {
  if (!anchor || !active()) return false;
  const bin = await leafPath();
  if (!bin || !isAbsolute(bin) || !active()) return false;
  const server = await localServer(exec);
  const origin = await inspect(exec, anchor);
  assertLocal(origin, server);
  if (origin.block.placement !== "placed") return false;
  const path = materialize(file, entry);
  const snapshot = await view(exec, origin.session_id);
  const window = located(snapshot, origin);
  if (!window.layers[0]?.blocks?.some(block => block.block_id === anchor && block.host_id === server.host_id) || !active()) return false;
  // No shell, browser, helper server, or focus transfer. Limit resuming to
  // the same already-verified anchor, not whatever became active meanwhile.
  const result = await exec(["split", "--json", "-s", origin.session_id, "-b", anchor, "--split=right", "--focus=false",
    "--shell=none", "--label", `Library · ${entryFilename(entry)}`, "--", bin, "open", path]) as { block_id?: string; block_ids?: string[] };
  if (!result.block_id && !result.block_ids?.length) throw new Error(`Could not verify a Leaf pane. Read ${documentReference(entry)} in Pi.`);
  return true;
}
