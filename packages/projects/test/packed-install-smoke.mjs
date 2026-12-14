// Boot Pi from two packed artifacts without publishing either one.
// npm run test:package -- /path/to/pi/dist/bundle/cli.js [/path/to/rex [/path/to/leaf]]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

assert.ok(process.argv[2] && process.env.npm_execpath, "Run npm run test:package -- <Pi CLI JS path> [Rex executable]");
// npm runs this script from the workspace; INIT_CWD is the caller’s directory.
const caller = process.env.INIT_CWD ?? process.cwd();
const cli = resolve(caller, process.argv[2]);
const rex = process.argv[3] && resolve(caller, process.argv[3]);
const leaf = process.argv[4] && resolve(caller, process.argv[4]);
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
      requiredDocs.push("CHANGELOG.md", "project-screen.js", "project-actions.js", "library.js");
    }
    for (const required of [...requiredDocs, ...manifest.files.filter(path => !path.endsWith("/"))]) {
      assert.ok(paths.includes(required), `${required} missing from ${manifest.name}`);
    }
    for (const path of paths) {
      assert.doesNotMatch(path, /dashboard|library-pane/i, "Retired browser path: " + path);
      assert.doesNotMatch(path, /(?:^|\/)(?:client|host|installation|durable-registry|coordinator-inbox|dispatch-ui|inbox-trigger|review|research|research-vm)\.(?:js|d\.ts)$/, "Retired runtime: " + path);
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
  const launch = resolvePackage("@rwjblue/pi-projects-worker/launch");
  assert.equal(host, join(dirname(host), "managed-host.js"));
  assert.equal(launch, join(dirname(host), "managed-cli.js"));
  assert.ok(host.startsWith(agent) && launch.startsWith(agent), "Managed runtime must resolve to the install, not the checkout.");
  const workerManifest = packs.get("@rwjblue/pi-projects-worker").manifest;
  assert.deepEqual(Object.keys(workerManifest.exports), ["./registry", "./work", "./autonomy", "./loop", "./handoffs", "./inspect", "./host", "./launch"]);
  for (const [name, target] of Object.entries(workerManifest.exports)) {
    assert.equal(target.types, target.default.replace(/\.js$/, ".d.ts"));
    assert.equal(resolvePackage(workerManifest.name + name.slice(1)), join(dirname(host), target.default));
  }
  for (const retired of ["client", "pilot", "durable-protocol", "installation", "durable-registry", "research", "worker"]) {
    assert.throws(() => resolvePackage("@rwjblue/pi-projects-worker/" + retired), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
  assert.equal(workerManifest.version, projectManifest.dependencies[workerManifest.name]);
  // Resolve and check the installed declarations without checkout-only TS options.
  const consumer = join(source, "declaration-smoke.ts");
  writeFileSync(consumer, `
    import { openRegistry } from "@rwjblue/pi-projects-worker/registry";
    import { projectSnapshot } from "@rwjblue/pi-projects-worker/work";
    import { readManagedAssignment } from "@rwjblue/pi-projects-worker/inspect";
    const launchId: string = readManagedAssignment("/tmp/store").launch;
    import { startManagedHost } from "@rwjblue/pi-projects-worker/host";
    import { managedCLI } from "@rwjblue/pi-projects-worker/launch";
    const store = openRegistry({ file: "/tmp/fixture.sqlite" });
    const snapshot = projectSnapshot(store);
    const name: string | undefined = snapshot.projects[0]?.name;
    const host = await startManagedHost("/tmp/store", undefined, { cleanup: true });
    await host.close();
    await managedCLI(["status", "--store", "/tmp/store"], "/tmp/pi-projects");
    // @ts-expect-error Ordinary registry does not dispatch or run workers.
    store.reserve({ parent: "ordinary" });
  `);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  await exec(tsc, ["--strict", "--noEmit", "--module", "NodeNext", "--target", "ES2024",
    "--skipLibCheck", "--ignoreConfig", consumer]);
  const smoke = await exec(join(projects, "test/package-smoke.mjs"), [cli, source, agent], { env });
  process.stdout.write(smoke.stdout);
  const resume = await exec(join(projects, "test/coordinator-resume-smoke.mjs"), [cli, source, agent], { env });
  process.stdout.write(resume.stdout);
  const retiredLaunch = await run(process.execPath, [join(source, projectManifest.bin["pi-projects"]), "launch", "--help"], { cwd: scratch, env }).catch(err => err);
  assert.equal(retiredLaunch.code, 2);
  assert.match(retiredLaunch.stderr ?? "", /pi-projects launch.*retired/);
  if (process.platform !== "win32") {
    const managed = await exec(join(projects, "test/managed-launch-smoke.mjs"), [source, ...(rex ? [rex] : [])]);
    process.stdout.write(managed.stdout);
  }
  if (rex) {
    const terminal = await exec(join(projects, "test/terminal-smoke.mjs"), [cli, source, rex, ...(leaf ? [leaf] : [])]);
    process.stdout.write(terminal.stdout);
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
