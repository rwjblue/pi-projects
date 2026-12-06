#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version="$(node --input-type=commonjs <<'NODE'
const { strict: assert } = require("node:assert");
const projects = require("./packages/projects/package.json");
const worker = require("./packages/projects-worker/package.json");
assert.equal(projects.version, worker.version, "Release Projects and the worker in lockstep.");
assert.equal(projects.dependencies[worker.name], worker.version, "Projects must pin this exact worker version.");
console.log(worker.version);
NODE
)"
if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo 'Release tags must use a stable version.' >&2
  exit 1
fi
if [[ "${GITHUB_REF:-}" != "refs/tags/v$version" || "${GITHUB_REF_PROTECTED:-}" != true ]]; then
  echo "Expected a protected v$version tag." >&2
  exit 1
fi
commit="$(git rev-parse "refs/tags/v$version^{commit}")"
if [[ "$commit" != "$(git rev-parse HEAD)" ]] || ! git merge-base --is-ancestor "$commit" refs/remotes/origin/main; then
  echo 'Only release the tagged commit from main.' >&2
  exit 1
fi
node scripts/changelog.mjs notes packages/projects/CHANGELOG.md "$version"
