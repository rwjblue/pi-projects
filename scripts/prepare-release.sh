#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:?Usage: bash scripts/prepare-release.sh X.Y.Z}"
[[ $# == 1 ]]
notes="$(mktemp)"
trap 'rm -f "$notes"' EXIT
node scripts/changelog.mjs prepare packages/projects/CHANGELOG.md "$version" > "$notes"
npm pkg set "version=$version" --workspaces
npm pkg set "dependencies.@rwjblue/pi-projects-worker=$version" --workspace @rwjblue/pi-projects
npm install --package-lock-only --ignore-scripts
mv "$notes" packages/projects/CHANGELOG.md
