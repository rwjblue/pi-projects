import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureWorkerHost, pingWorkerHost, workerHostLog } from "./installation.mjs";

const unixTest = (name, run) => test(name, { skip: process.platform === "win32" }, run);
function fixture(t) {
  const dir = realpathSync(mkdtempSync("/tmp/pi-worker-auto-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, agent: join(dir, "empty agent"), file: join(dir, "board.sqlite") };
}

unixTest("passive inspection does not start a host; simultaneous interactions share one detached host", async t => {
  const { agent, file } = fixture(t);
  let host;
  try {
    assert.equal(await pingWorkerHost(file), undefined);
    assert.equal(existsSync(workerHostLog(file)), false);
    const [first, second] = await Promise.all([ensureWorkerHost(file, agent), ensureWorkerHost(file, agent)]);
    host = first;
    assert.ok(Number.isSafeInteger(host.pid) && host.pid > 0);
    assert.equal(second.pid, host.pid);
    assert.equal((await ensureWorkerHost(file, agent)).pid, host.pid);
    assert.equal(statSync(workerHostLog(file)).mode & 0o777, 0o600);
    assert.equal(readFileSync(workerHostLog(file), "utf8").match(/Projects Durable host ready/g)?.length, 1);
  } finally {
    const running = host ?? await pingWorkerHost(file);
    if (running) {
      process.kill(running.pid, "SIGTERM");
      const deadline = performance.now() + 5000;
      while (await pingWorkerHost(file).catch(() => running)) {
        assert.ok(performance.now() < deadline, "The worker host should stop after SIGTERM.");
        await delay(50);
      }
    }
  }
});

unixTest("startup does not follow a symlink in place of the private host log", async t => {
  const { dir, agent, file } = fixture(t);
  const target = join(dir, "untouched");
  writeFileSync(target, "unchanged");
  symlinkSync(target, workerHostLog(file));
  await assert.rejects(ensureWorkerHost(file, agent), { code: "ELOOP" });
  assert.equal(readFileSync(target, "utf8"), "unchanged");
  assert.equal(await pingWorkerHost(file), undefined);
});
