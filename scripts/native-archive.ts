import { basename, dirname } from "node:path";
import { command } from "./command.ts";

export const nativeBinary = "projects";

export function nativePlatform(): "macos-arm64" | "linux-x64" {
  if (process.platform === "darwin" && process.arch === "arm64") return "macos-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  throw new Error("Native release archives require macOS arm64 or Linux x64.");
}

export function packNativeArchive(binary: string, archive: string): void {
  if (basename(binary) !== nativeBinary) {
    throw new Error(`Expected ${nativeBinary} binary, got ${binary}`);
  }
  command("tar", ["-czf", archive, "-C", dirname(binary), nativeBinary]);
}
