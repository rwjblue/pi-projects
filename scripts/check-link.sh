#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d /tmp/pi-projects-link.XXXXXX)"
trap 'rm -rf "$scratch"' EXIT
export npm_config_prefix="$scratch/global"
export PI_CODING_AGENT_DIR="$scratch/agent"
export PI_PROJECTS_DIR="$scratch/state"
if [[ -z "${PROJECTS_BIN:-}" ]]; then
  if [[ -x "$root/target/debug/projects" ]]; then
    export PROJECTS_BIN="$root/target/debug/projects"
  elif [[ -x "$root/target/release/projects" ]]; then
    export PROJECTS_BIN="$root/target/release/projects"
  fi
fi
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

EXPECTED_ROOT="$root" node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";

const root = realpathSync(process.env.EXPECTED_ROOT);
const manifest = realpathSync("node_modules/@rwjblue/pi-projects/package.json");
assert.equal(manifest, join(root, "packages/projects/package.json"));
NODE
