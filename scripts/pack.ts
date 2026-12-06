import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [destination, ...extra] = process.argv.slice(2);
const npm = process.env.npm_execpath;
assert.ok(npm && destination && extra.length === 0, "Run npm run pack:release -- <output directory>");
const out = resolve(destination);
const root = resolve(import.meta.dirname, "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const stage = mkdtempSync(join(tmpdir(), "pi-projects-stage-"));

type SourceManifest = {
  private: boolean; name: string; version: string; scripts: object; files: string[];
  bin?: Record<string, string>; exports?: Record<string, string>; pi?: { extensions: string[] };
  dependencies: Record<string, string>;
} & Record<string, unknown>;
const emitted = (path: string) => path.replace(/\.ts$/, ".js");
const declarations = (path: string) => path.replace(/\.ts$/, ".d.ts");
const manifestAt = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as SourceManifest;
const workspaces = ["projects-worker", "projects"];

try {
  const worker = manifestAt(join(root, "packages/projects-worker"));
  const projects = manifestAt(join(root, "packages/projects"));
  assert.equal(projects.version, worker.version, "Release Projects and the worker in lockstep.");
  assert.equal(projects.dependencies[worker.name], worker.version, "Projects must pin this exact worker version.");

  execFileSync(process.execPath, [tsc, "-p", "tsconfig.pack.json", "--outDir", stage],
    { cwd: root, stdio: ["ignore", 2, 2] });
  const manifests = new Map<string, object>();
  for (const name of workspaces) {
    const dir = join(root, "packages", name);
    const target = join(stage, name);
    const { private: sourceOnly, scripts: _scripts, files, bin, exports, pi, ...manifest } = manifestAt(dir);
    assert.ok(sourceOnly);
    for (const file of ["README.md", "LICENSE", ...files.filter(file => !file.endsWith(".ts") && file !== "dashboard/")]) {
      cpSync(join(dir, file), join(target, file), { recursive: true });
    }
    if (files.includes("dashboard/")) {
      for (const file of ["index.html", "board.css"]) copyFileSync(join(dir, "dashboard", file), join(target, "dashboard", file));
    }
    const staged = {
      ...manifest,
      ...(bin && { bin: Object.fromEntries(Object.entries(bin).map(([key, path]) => [key, emitted(path)])) }),
      ...(exports && { exports: Object.fromEntries(Object.entries(exports).map(([key, path]) => [
        key, { types: declarations(path), default: emitted(path) },
      ])) }),
      ...(pi && { pi: { ...pi, extensions: pi.extensions.map(emitted) } }),
      files: [...files.map(emitted), ...files.filter(file => file.endsWith(".ts")).map(declarations)],
    };
    manifests.set(manifest.name, staged);
    writeFileSync(join(target, "package.json"), JSON.stringify(staged, null, 2) + "\n");
  }
  mkdirSync(out, { recursive: true });
  const packed = execFileSync(process.execPath, [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", out,
    ...workspaces.map(name => join(stage, name))], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", 2] });
  const results = JSON.parse(packed) as ({ name: string } & Record<string, unknown>)[];
  console.log(JSON.stringify(results.map(pack => ({ ...pack, manifest: manifests.get(pack.name) }))));
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
}
