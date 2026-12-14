#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Build and smoke-test a standalone native release archive for projects"
//[MISE] depends=["setup"]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { command } from "../../../scripts/command.ts";
import { nativeBinary, nativePlatform, packNativeArchive } from "../../../scripts/native-archive.ts";
import { smokeExtractedBinary } from "../../../scripts/smoke-extracted-binary.ts";

const platform = nativePlatform();
command("cargo", ["build", "--locked", "--release", "--bin", nativeBinary]);
const target = resolve(process.env.CARGO_TARGET_DIR || "target", "release");
const versionRaw = execFileSync(join(target, nativeBinary), ["--version"], { encoding: "utf8" }).trim();
const version = versionRaw.split(/\s+/).at(-1);
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`Expected a stable CLI version, got: ${versionRaw}`);
}
if (process.env.GITHUB_REF_TYPE === "tag" && process.env.GITHUB_REF_NAME !== `v${version}`) {
  throw new Error(`Release ref ${process.env.GITHUB_REF_NAME} does not match CLI version v${version}`);
}
mkdirSync("dist", { recursive: true });
const archive = resolve(`dist/${nativeBinary}-v${version}-${platform}.tar.gz`);
packNativeArchive(join(target, nativeBinary), archive);

const scratch = mkdtempSync(join(tmpdir(), "projects-stage-"));
try {
  command("tar", ["-xzf", archive, "-C", scratch]);
  await smokeExtractedBinary(join(scratch, nativeBinary));
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
