import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function ensureProjectsBin() {
  if (process.env.PROJECTS_BIN) return process.env.PROJECTS_BIN;
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const exe = process.platform === "win32" ? "projects.exe" : "projects";
  for (const profile of ["debug", "release"]) {
    const candidate = join(repoRoot, "target", profile, exe);
    if (existsSync(candidate)) {
      process.env.PROJECTS_BIN = candidate;
      return candidate;
    }
  }
  throw new Error(
    `Could not find compiled projects binary in ${join(repoRoot, "target")}. Run \`cargo build --bin projects\` or set PROJECTS_BIN.`,
  );
}
