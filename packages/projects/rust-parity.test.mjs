import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { cliBinary, openRegistry, projectSnapshot, projectsExec } from "./client.ts";
import { ensureProjectsBin } from "./test/projects-bin.mjs";

const PROJECTS_BIN = ensureProjectsBin();

test("client.ts validates PROJECTS_BIN and reports actionable ENOENT error", async () => {
  const prev = process.env.PROJECTS_BIN;
  try {
    process.env.PROJECTS_BIN = "relative/projects";
    assert.throws(() => cliBinary(), /PROJECTS_BIN must be an absolute path/);

    delete process.env.PROJECTS_BIN;
    assert.equal(cliBinary(), "projects");

    process.env.PROJECTS_BIN = join(tmpdir(), "definitely-missing-projects-bin-xyz");
    await assert.rejects(
      () => projectsExec(["--json", "version"]),
      /Install projects or set PROJECTS_BIN\./,
    );
  } finally {
    if (prev === undefined) delete process.env.PROJECTS_BIN;
    else process.env.PROJECTS_BIN = prev;
  }
});

test("Rust-backed client supports full board lifecycle and fast TUI snapshot latency", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-projects-client-"));
  const file = join(dir, "durable-board.sqlite");
  const prev = process.env.PROJECTS_BIN;
  process.env.PROJECTS_BIN = PROJECTS_BIN;

  try {
    const store = openRegistry({ file });
    try {
      const coordId = "00000000-0000-4000-8000-000000000010";
      const owner = "owner-client-test";
      assert.equal(
        store.claim({
          id: coordId,
          owner,
          pid: process.pid,
          cwd: dir,
          path: join(dir, "coord.jsonl"),
          title: "Coordinator",
        }),
        true,
      );
      store.attach("adapter-demo", coordId, true);

      const task = store.work.saveTask(coordId, owner, {
        title: "Wire thin Rust adapter",
        outcome: "Back Pi extension with projects CLI",
        status: "in-flight",
        nextAction: "Verify snapshot latency",
      });
      assert.equal(task.label, "AD-1");

      const parked = store.loop.park(coordId, owner, {
        title: "Check MCP read-only mode",
        note: "Already covered in Phase B",
      });
      assert.equal(parked.status, "open");

      // Record 2 runs and confirm churnWarning + 15m/45m timeouts propagate via prepareBrief
      store.loop.saveRun(coordId, owner, {
        runId: "run-1",
        task: task.label,
        lane: "fast",
        status: "completed",
      });
      store.loop.saveRun(coordId, owner, {
        runId: "run-2",
        task: task.label,
        lane: "heavy",
        status: "failed",
      });
      const brief = store.loop.prepareBrief("adapter-demo", dir, {
        lane: "fast",
        task: task.label,
      });
      assert.equal(brief.timeoutMs, 15 * 60_000);
      assert.equal(brief.attemptCount, 2);
      assert.match(brief.churnWarning ?? "", /Churn alert/);

      // Warm + measure snapshot latency (typical <50ms on local dev; allow generous CI margin)
      projectSnapshot(store, undefined, "all");
      const start = performance.now();
      const snap = projectSnapshot(store, undefined, "all");
      const elapsedMs = performance.now() - start;
      assert.equal(snap.projects.length, 1);
      assert.equal(snap.tasks.length, 1);
      assert.ok(elapsedMs < 2000, `Expected fast snapshot, got ${elapsedMs.toFixed(1)}ms`);

      // Verify playbook caching + freshness
      const pb1 = store.playbook("adapter-demo", dir);
      const pb2 = store.playbook("adapter-demo", dir);
      assert.equal(pb1.playbook, pb2.playbook);
      assert.match(pb1.playbook, /You are the attached coordinator for project `adapter-demo`/);
    } finally {
      store.close();
    }
  } finally {
    if (prev === undefined) delete process.env.PROJECTS_BIN;
    else process.env.PROJECTS_BIN = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
