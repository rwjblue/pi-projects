import { execFileSync, type ExecFileSyncOptions } from "node:child_process";

export function command(
  bin: string,
  args: string[],
  options: ExecFileSyncOptions = {},
): void {
  execFileSync(bin, args, { stdio: "inherit", ...options });
}
