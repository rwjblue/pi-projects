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

test "$(npm exec --offline -- pi-projects digest)" = 'No Projects registry exists.'
test ! -e "$PI_PROJECTS_DIR"
status=0
retired="$(npm exec --offline -- pi-projects launch --help 2>&1)" || status=$?
test "$status" -eq 2
[[ "$retired" == *'pi-projects launch'*'has been retired'*'/projects attach'* ]]
recovery="$(npm exec --offline -- pi-projects status --help)"
[[ "$recovery" == *'existing managed worker store'*'pi-subagents'* && "$recovery" != *'pi-projects launch'* ]]

EXPECTED_ROOT="$root" node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const root = realpathSync(process.env.EXPECTED_ROOT);
const manifest = realpathSync("node_modules/@rwjblue/pi-projects/package.json");
assert.equal(manifest, join(root, "packages/projects/package.json"));
const fromProjects = createRequire(manifest);
const worker = join(root, "packages/projects-worker");
for (const [entry, file] of Object.entries({ registry: "registry", host: "managed-host", launch: "managed-cli" })) {
  assert.equal(fromProjects.resolve(`@rwjblue/pi-projects-worker/${entry}`), join(worker, `${file}.ts`));
}
assert.throws(() => fromProjects.resolve("@rwjblue/pi-projects-worker/client"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
NODE
node "$root/packages/projects/test/managed-launch-smoke.mjs" "$PWD/node_modules/@rwjblue/pi-projects"
