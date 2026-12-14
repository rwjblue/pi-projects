#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Build the standalone Rust projects CLI"
//[MISE] depends=["setup"]
//[USAGE] flag "--release" help="Build an optimized release binary"

import { command } from "../../scripts/command.ts";

command("cargo", [
  "build",
  "--locked",
  "--bin",
  "projects",
  ...(process.env.usage_release === "true" ? ["--release"] : []),
]);
