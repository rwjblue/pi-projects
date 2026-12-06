import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";

export async function checkDashboardAssets(address, suffix) {
  const load = async (path, contentType) => {
    const response = await fetch(new URL(path, address), { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), contentType, path);
    return response.text();
  };
  const html = await load("/", /^text\/html\b/);
  assert.match(html, /src="\/app\.mjs"/);
  await load("/board.css", /^text\/css\b/);
  const app = await load("/app.mjs", /^text\/javascript\b/);
  assert.ok(app.includes(`from "../board-view.${suffix}"`));
  const shared = await load(`/board-view.${suffix}`, /^text\/javascript\b/);
  assert.equal(await load("/board-view.mjs", /^text\/javascript\b/), shared);
  for (const source of [app, shared]) {
    // The browser gets ordinary JavaScript, including when the URL ends in .ts.
    execFileSync(process.execPath, ["--input-type=module", "--check"], { input: source });
  }
  assert.equal((await fetch(new URL("/projects.ts", address))).status, 404);
}

export async function withDashboardCLI(board, { cwd, env }, check) {
  const child = spawn(process.execPath, [board, "--web"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  let output = "", stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    const link = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`--web did not start: ${stderr}`)), 10_000);
      child.stdout.on("data", chunk => {
        output += chunk;
        const found = output.match(/^http:\/\/127\.0\.0\.1:\d+\/#[-_a-zA-Z0-9]+\r?$/m);
        if (found) { clearTimeout(timer); resolve(found[0].trim()); }
      });
      void closed.then(code => {
        clearTimeout(timer);
        reject(new Error(`--web exited (${code}): ${stderr}`));
      }, error => { clearTimeout(timer); reject(error); });
    });
    await check(new URL(link));
  } finally {
    child.kill();
    await closed;
  }
}
