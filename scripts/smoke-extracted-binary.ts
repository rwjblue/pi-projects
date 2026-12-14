import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function smokeExtractedBinary(binaryPath: string): Promise<void> {
  const binary = resolve(binaryPath);
  const scratch = mkdtempSync(join(tmpdir(), "projects-binary-smoke-"));
  const minimalEnv: NodeJS.ProcessEnv = process.platform === "win32"
    ? {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD",
      }
    : { PATH: "/usr/bin:/bin" };

  try {
    // 1. Version output
    const versionOut = execFileSync(binary, ["--version"], {
      cwd: scratch,
      env: minimalEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(versionOut, /\b\d+\.\d+\.\d+\b/);

    // 2. Side-effect-free `projects skill show` with minimal env (no HOME)
    const guide = execFileSync(binary, ["skill", "show"], {
      cwd: scratch,
      env: minimalEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(guide, /Coordinator Loop/i);
    assert.match(guide, /churnWarning/);

    // 3. Atomic, idempotent, conflict-safe `projects skill install --dir`
    const skillsDir = join(scratch, "skills");
    const install1 = execFileSync(binary, ["skill", "install", "--dir", skillsDir], {
      cwd: scratch,
      env: minimalEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(install1, /Installed skill:/);
    const stubPath = join(skillsDir, "projects", "SKILL.md");
    assert.match(readFileSync(stubPath, "utf8"), /projects skill show/);

    const install2 = execFileSync(binary, ["skill", "install", "--dir", skillsDir], {
      cwd: scratch,
      env: minimalEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.match(install2, /Skill already installed:/);

    const foreignDir = join(scratch, "foreign-skills");
    mkdirSync(join(foreignDir, "projects"), { recursive: true });
    const foreignStub = join(foreignDir, "projects", "SKILL.md");
    writeFileSync(foreignStub, "custom user skill\n");
    let conflictFailed = false;
    try {
      execFileSync(binary, ["skill", "install", "--dir", foreignDir], {
        cwd: scratch,
        env: minimalEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
      });
    } catch {
      conflictFailed = true;
    }
    assert.equal(conflictFailed, true, "skill install must refuse to overwrite foreign files");
    assert.equal(readFileSync(foreignStub, "utf8"), "custom user skill\n");

    // 4. End-to-end CLI project + digest in disposable state dir
    const stateDir = join(scratch, "state");
    const repoDir = join(scratch, "repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    execFileSync(binary, ["--dir", stateDir, "--cwd", repoDir, "project", "new", "smoke-demo"], {
      cwd: scratch,
      env: minimalEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    const digestRaw = execFileSync(
      binary,
      ["--dir", stateDir, "--cwd", repoDir, "--json", "digest", "smoke-demo"],
      {
        cwd: scratch,
        env: minimalEnv,
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    const digest = JSON.parse(digestRaw) as { content: string; path: string };
    assert.match(digest.content, /# Project: smoke-demo/);
    assert.match(digest.content, /Autonomy: `work-pr`/);

    // 5. Stdio MCP discovery smoke with zero disk side effects
    const emptyMcpState = join(scratch, "mcp-empty-state");
    await verifyMcpDiscovery(binary, emptyMcpState, repoDir, minimalEnv);
    assert.equal(
      existsSync(emptyMcpState),
      false,
      "MCP discovery must not create SQLite state or directories on disk",
    );

    console.log(`Extracted-binary CLI, skill, and stdio MCP discovery smoke passed (${binary}).`);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function verifyMcpDiscovery(
  binary: string,
  stateDir: string,
  repoDir: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const child = spawn(binary, ["--dir", stateDir, "--cwd", repoDir, "mcp"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  rl.on("line", line => {
    const next = waiters.shift();
    if (next) next(line);
    else lines.push(line);
  });

  const nextLine = () =>
    new Promise<string>((resolveLine, rejectLine) => {
      const buffered = lines.shift();
      if (buffered !== undefined) return resolveLine(buffered);
      const timer = setTimeout(() => rejectLine(new Error("Timed out waiting for MCP response")), 15_000);
      waiters.push(value => {
        clearTimeout(timer);
        resolveLine(value);
      });
    });

  const request = async (id: number, method: string, params: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const raw = await nextLine();
    const parsed = JSON.parse(raw) as { id: number; result?: Record<string, unknown>; error?: unknown };
    assert.equal(parsed.id, id);
    assert.equal(parsed.error, undefined, `MCP ${method} failed: ${raw}`);
    return parsed.result ?? {};
  };

  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "smoke", version: "0.1.0" },
    });
    assert.equal((init.serverInfo as { name?: string })?.name, "projects");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

    const toolsRes = await request(2, "tools/list", {});
    const toolNames = ((toolsRes.tools as Array<{ name: string }>) ?? []).map(t => t.name);
    assert.ok(toolNames.includes("project_list"));
    assert.ok(toolNames.includes("project_digest"));

    const resList = await request(3, "resources/list", {});
    const uris = ((resList.resources as Array<{ uri: string }>) ?? []).map(r => r.uri);
    assert.ok(uris.includes("projects://projects"));
  } finally {
    rl.close();
    child.stdin.end();
    const exited = new Promise<void>(resolveExit => {
      if (child.exitCode !== null || child.signalCode !== null) return resolveExit();
      child.once("exit", () => resolveExit());
      setTimeout(() => {
        child.kill();
        resolveExit();
      }, 2_000).unref();
    });
    await exited;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const binArg = process.argv[2];
  assert.ok(binArg, "Usage: node scripts/smoke-extracted-binary.ts <path-to-projects-binary>");
  await smokeExtractedBinary(binArg);
}
