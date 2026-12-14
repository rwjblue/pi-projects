#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:?Usage: bash scripts/prepare-release.sh X.Y.Z}"
[[ $# == 1 ]]
notes="$(mktemp)"
trap 'rm -f "$notes"' EXIT
node scripts/changelog.ts prepare packages/projects/CHANGELOG.md "$version" > "$notes"
npm pkg set "version=$version" --workspaces
npm install --package-lock-only --ignore-scripts
VERSION="$version" node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
const version = process.env.VERSION;
const cargo = readFileSync("Cargo.toml", "utf8");
const updated = cargo.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
if (updated === cargo) throw new Error("Failed to update version in Cargo.toml");
writeFileSync("Cargo.toml", updated);
NODE
cargo generate-lockfile --offline 2>/dev/null || cargo update --workspace --offline
mv "$notes" packages/projects/CHANGELOG.md
