// Boot Pi from two packed artifacts without publishing either one.
// npm run test:package -- /path/to/pi/dist/bundle/cli.js [/path/to/rex]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

assert.ok(process.argv[2] && process.env.npm_execpath, "Run npm run test:package -- <Pi CLI JS path> [Rex executable]");
// npm runs this script from the workspace; INIT_CWD is the caller’s directory.
const caller = process.env.INIT_CWD ?? process.cwd();
const cli = resolve(caller, process.argv[2]);
const rex = process.argv[3] && resolve(caller, process.argv[3]);
const output = process.env.PI_PROJECTS_PACK_OUTPUT && resolve(caller, process.env.PI_PROJECTS_PACK_OUTPUT);
const projects = fileURLToPath(new URL("../", import.meta.url));
const stage = fileURLToPath(new URL("../../../scripts/pack.ts", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-projects-pack-")));
const agent = join(scratch, "agent");
const logs = join(scratch, "npm-logs");
const run = promisify(execFile);
const exec = async (script, args, opts = {}) => {
  try { return await run(process.execPath, [script, ...args], { timeout: 120_000, cwd: scratch, ...opts }); }
  catch (err) { throw new Error(`${err.message}\n${err.stdout ?? ""}\n${err.stderr ?? ""}`, { cause: err }); }
};
const packs = new Map();
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url);
  const entry = packs.get(path.slice(1));
  if (entry) {
    const { manifest, tarball, bytes } = entry;
    const dist = { tarball, integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ name: manifest.name, "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist } } }));
    return;
  }
  for (const { tarball, bytes } of packs.values()) {
    if (new URL(tarball).pathname === path) { res.end(bytes); return; }
  }
  res.writeHead(404).end();
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const registry = `http://127.0.0.1:${server.address().port}/`;
  const { stdout } = await exec(stage, [scratch]);
  const staged = JSON.parse(stdout);
  assert.equal(staged.length, 2);
  for (const pack of staged) {
    const { manifest } = pack;
    assert.equal(pack.name, manifest.name);
    assert.equal(pack.version, manifest.version);
    assert.ok(!manifest.private && !manifest.scripts && !manifest.devDependencies);
    const paths = pack.files.map(({ path }) => path);
    const requiredDocs = ["LICENSE", "README.md", "package.json"];
    if (manifest.name === "@rwjblue/pi-projects") {
      requiredDocs.push("CHANGELOG.md", "dashboard/app.js", "dashboard/board.css", "dashboard/index.html");
    }
    for (const required of [...requiredDocs, ...manifest.files.filter(path => !path.endsWith("/"))]) {
      assert.ok(paths.includes(required), `${required} missing from ${manifest.name}`);
    }
    for (const path of paths) {
      assert.ok(!path.endsWith(".ts") || path.endsWith(".d.ts"), `Raw TypeScript in tarball: ${path}`);
      assert.ok(requiredDocs.includes(path) || manifest.files.some(entry =>
        entry.endsWith("/") ? path.startsWith(entry) : path === entry), `Unexpected artifact entry: ${path}`);
    }
    console.log(`${pack.id}:\n${paths.join("\n")}`);
    packs.set(manifest.name, { manifest, filename: pack.filename, tarball: registry + pack.filename, bytes: readFileSync(join(scratch, pack.filename)) });
  }
  const userConfig = join(scratch, "npmrc");
  writeFileSync(userConfig, `@rwjblue:registry=${registry}\nnoproxy=127.0.0.1\n`);
  // Use the same npm CLI as pack. This avoids Windows .cmd/PATH resolution and
  // makes Pi's npm subprocess use the fixture registry regardless of user config.
  mkdirSync(agent);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ npmCommand: [
    process.execPath, process.env.npm_execpath, "--userconfig", userConfig,
    "--ignore-scripts", "--prefer-offline", "--logs-dir", logs,
    "--fetch-retries=1", "--fetch-retry-mintimeout=1000", "--fetch-timeout=20000",
  ] }));
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent };
  const projectManifest = packs.get("@rwjblue/pi-projects").manifest;
  console.log(`Installing ${projectManifest.name}@${projectManifest.version} in a fresh Pi profile.`);
  // A clean install on hosted Windows can spend two minutes in npm.
  const install = await exec(cli, ["install", `npm:${projectManifest.name}@${projectManifest.version}`], { env, timeout: 240_000 });
  process.stdout.write(install.stdout);

  const roots = globSync("**/node_modules/@rwjblue/pi-projects/package.json", { cwd: agent });
  assert.equal(roots.length, 1, "Pi should install exactly one copy of Projects in the fresh profile.");
  const manifestPath = join(agent, roots[0]);
  const source = dirname(manifestPath);
  const resolvePackage = createRequire(manifestPath).resolve;
  const host = resolvePackage("@rwjblue/pi-projects-worker/host");
  const client = resolvePackage("@rwjblue/pi-projects-worker/client");
  assert.ok(host.startsWith(agent) && client.startsWith(agent), "Workers must resolve to the managed install, not the checkout.");
  assert.equal(host.endsWith(".js") && client.endsWith(".js"), true);
  const workerManifest = packs.get("@rwjblue/pi-projects-worker").manifest;
  assert.deepEqual(Object.keys(workerManifest.exports), ["./registry", "./durable-protocol", "./work", "./handoffs",
    "./completions", "./installation", "./host", "./client"]);
  for (const [name, target] of Object.entries(workerManifest.exports)) {
    assert.equal(target.types, target.default.replace(/\.js$/, ".d.ts"));
    assert.equal(resolvePackage(workerManifest.name + name.slice(1)), join(dirname(host), target.default));
  }
  const { workerVersion } = await import(pathToFileURL(resolvePackage("@rwjblue/pi-projects-worker/installation")));
  assert.equal(workerVersion, projectManifest.dependencies["@rwjblue/pi-projects-worker"]);
  assert.equal(workerVersion, packs.get("@rwjblue/pi-projects-worker").manifest.version);
  for (const path of [host, client]) await import(pathToFileURL(createRequire(path).resolve("@earendil-works/pi-tui")));
  // Resolve and check the installed declarations without checkout-only TS options.
  const consumer = join(source, "declaration-smoke.ts");
  writeFileSync(consumer, `
    import { openRegistry } from "@rwjblue/pi-projects-worker/registry";
    import { projectSnapshot } from "@rwjblue/pi-projects-worker/work";
    import { workerRequest, type WorkerCommand } from "@rwjblue/pi-projects-worker/durable-protocol";
    const store = openRegistry({ file: "/tmp/fixture.sqlite" });
    const snapshot = projectSnapshot(store);
    const name: string | undefined = snapshot.projects[0]?.name;
    const host = await workerRequest(store.file, { op: "ping" });
    const ready: true = host.ready;
    // @ts-expect-error An apply request must carry a saved intent ID.
    await workerRequest(store.file, { op: "apply" });
    // @ts-expect-error An answer must contain answer text, not permission data.
    const invalid: WorkerCommand = { id: "intent", worker: "worker", kind: "answer", expected: { rev: 1, run: null }, data: { allow: true } };
  `);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  await exec(tsc, ["--strict", "--noEmit", "--module", "NodeNext", "--target", "ES2024",
    "--skipLibCheck", "--ignoreConfig", consumer]);
  const smoke = await exec(join(projects, "test/package-smoke.mjs"), [cli, source, agent], { env });
  process.stdout.write(smoke.stdout);
  if (rex) {
    const lifecycle = await exec(join(projects, "test/worker-lifecycle-smoke.mjs"), [cli, rex, source], { env });
    process.stdout.write(lifecycle.stdout);
  }
  console.log(`Pi installed Projects ${projectManifest.version} and its exact worker dependency through npm.`);
  if (output) {
    mkdirSync(output, { recursive: true });
    for (const { filename } of packs.values()) copyFileSync(join(scratch, filename), join(output, filename));
  }
} catch (error) {
  // A timed-out subprocess can hold the scratch directory open on Windows.
  // Keep the install error visible even if cleanup then fails.
  console.error(error.message);
  for (const name of existsSync(logs) ? readdirSync(logs) : []) {
    if (name.endsWith(".log")) console.error(readFileSync(join(logs, name), "utf8").split("\n").slice(-40).join("\n"));
  }
  throw error;
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
