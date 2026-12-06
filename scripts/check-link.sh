#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
# Keep the Unix socket short even on macOS, whose default TMPDIR is long.
scratch="$(mktemp -d /tmp/pi-projects-link.XXXXXX)"
trap 'rm -rf "$scratch"' EXIT
export npm_config_prefix="$scratch/global"
export PI_CODING_AGENT_DIR="$scratch/agent"
export PI_PROJECTS_DIR="$scratch/state"
mkdir -p "$npm_config_prefix/lib/node_modules" "$PI_CODING_AGENT_DIR" "$scratch/consumer"
cd "$scratch/consumer"
printf '%s\n' '{"private":true}' > package.json
npm link --ignore-scripts --no-save --no-audit --no-fund "$root/packages/projects"
test "$(npm exec --offline -- pi-projects --json)" = '[]'

EXPECTED_ROOT="$root" node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = realpathSync(process.env.EXPECTED_ROOT);
const manifest = realpathSync("node_modules/@rwjblue/pi-projects/package.json");
assert.equal(manifest, join(root, "packages/projects/package.json"));
const fromProjects = createRequire(manifest);
const worker = join(root, "packages/projects-worker");
for (const entry of ["registry", "host", "client", "installation"]) {
  assert.equal(fromProjects.resolve(`@rwjblue/pi-projects-worker/${entry}`), join(worker, `${entry}.ts`));
}
const load = name => import(pathToFileURL(fromProjects.resolve(`@rwjblue/pi-projects-worker/${name}`)));
const { defaultFile, openRegistry } = await load("registry");
const { clientEntry, ensureWorkerHost, pingWorkerHost } = await load("installation");
const file = defaultFile();
openRegistry({ file }).close();
assert.equal(clientEntry, join(worker, "client.ts"));
assert.equal(await pingWorkerHost(file), undefined);
const host = await ensureWorkerHost(file, process.env.PI_CODING_AGENT_DIR);
try {
  assert.equal(host.ready, true);
  assert.equal((await pingWorkerHost(file)).pid, host.pid);
  // A linked child runs native TS and gets as far as the normal terminal guard.
  assert.throws(() => execFileSync(process.execPath, [clientEntry, file], { stdio: "pipe" }),
    error => /Usage in a terminal/.test(error.stderr.toString()));
} finally {
  process.kill(host.pid, "SIGTERM");
  for (let attempt = 0; attempt < 50 && await pingWorkerHost(file).catch(() => undefined); attempt++) await delay(40);
  assert.equal(await pingWorkerHost(file), undefined, "The disposable worker host should stop.");
}
NODE
