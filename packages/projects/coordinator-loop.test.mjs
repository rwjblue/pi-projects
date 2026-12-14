import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openRegistry, readRegistry } from "@rwjblue/pi-projects-worker/registry";
import { buildCoordinatorPlaybook, registerCoordinator } from "./coordinator.ts";
import {
  LANE_TIMEOUT_MS,
  resolveEffectiveAutonomy,
  resolveRepoCeiling,
  workerAuthorityPreamble,
} from "@rwjblue/pi-projects-worker/autonomy";

function makeTempDir(prefix = "pi-projects-loop-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("repo autonomy ceiling defaults safely to work-pr and respects AGENTS.local.md override", () => {
  const root = makeTempDir();
  try {
    // Plain git repo without AGENTS.md -> safe default work-pr
    const plain = join(root, "plain");
    mkdirSync(join(plain, ".git"), { recursive: true });
    const plainRes = resolveEffectiveAutonomy("personal-autoland", plain);
    assert.equal(plainRes.ceiling, "work-pr");
    assert.equal(plainRes.effective, "work-pr");
    assert.equal(plainRes.clamped, true);

    const personal = join(root, "personal");
    mkdirSync(join(personal, ".jj", "repo"), { recursive: true });
    const instructions = join(personal, "AGENTS.md");
    writeFileSync(instructions, "# Personal\ncommit-message-default: auto\n");
    assert.deepEqual(resolveRepoCeiling(personal), { ceiling: "work-pr", source: "safe default" });
    writeFileSync(join(personal, "AGENTS.override.md"), "pi-autonomy-ceiling: personal-direct\n");
    assert.equal(resolveRepoCeiling(personal).ceiling, "work-pr", "an additional cap cannot raise the default");
    writeFileSync(instructions, "# Personal\npi-autonomy-ceiling: personal-autoland\ncommit-message-default: auto\n");
    const persRes = resolveEffectiveAutonomy("personal-autoland", personal);
    assert.equal(persRes.ceiling, "personal-autoland");
    assert.equal(persRes.effective, "personal-autoland");
    assert.equal(persRes.clamped, false);

    // AGENTS.local.md explicit ceiling overrides AGENTS.md downward to work-pr
    writeFileSync(join(personal, "AGENTS.local.md"), "pi-autonomy-ceiling: work-pr\n");
    const nested = join(personal, "packages", "sub");
    mkdirSync(nested, { recursive: true });
    const clampedRes = resolveEffectiveAutonomy("personal-autoland", nested);
    assert.equal(clampedRes.ceiling, "work-pr");
    assert.equal(clampedRes.effective, "work-pr");
    assert.equal(clampedRes.clamped, true);
    assert.match(clampedRes.source, /AGENTS\.local\.md$/);
    writeFileSync(join(nested, "AGENTS.md"), "pi-autonomy-ceiling: personal-direct\n");
    assert.equal(resolveRepoCeiling(nested).ceiling, "work-pr", "nested policy cannot raise the repository ceiling");
    writeFileSync(join(nested, "AGENTS.md"), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(nested).ceiling, "research-only");

    // Explicit personal-direct ceiling permits personal-direct
    const generated = join(root, "decomp");
    mkdirSync(join(generated, ".git"), { recursive: true });
    writeFileSync(join(generated, "AGENTS.md"), "pi-autonomy-ceiling: personal-direct\n");
    assert.equal(resolveRepoCeiling(generated).ceiling, "personal-direct");
    assert.equal(resolveEffectiveAutonomy("personal-direct", generated).effective, "personal-direct");
    writeFileSync(join(generated, "AGENTS.override.md"), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(generated).ceiling, "research-only");
    assert.match(resolveRepoCeiling(generated).source, /AGENTS\.override\.md$/);
    writeFileSync(join(generated, "AGENTS.override.md"), "pi-autonomy-ceiling: personal-direct\n");
    writeFileSync(join(generated, "AGENTS.local.md"), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(generated).ceiling, "research-only");

    writeFileSync(join(plain, "AGENTS.md"), "commit-message-default: auto\n");
    writeFileSync(join(plain, "AGENTS.local.md"), "commit-message-default: confirm\n");
    assert.equal(resolveRepoCeiling(plain).ceiling, "work-pr");
    assert.equal(resolveRepoCeiling(plain).source, "safe default");
    for (const value of ["research-only # regulated repo", "", "unknown-profile"]) {
      writeFileSync(join(plain, "AGENTS.local.md"), `pi-autonomy-ceiling: ${value}\n`);
      assert.equal(resolveRepoCeiling(plain).ceiling, "research-only");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repo ceilings ignore Markdown examples and reject conflicting declarations", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const instructions = join(root, "AGENTS.md");
  const example = [
    "<!--", "pi-autonomy-ceiling: personal-direct", "-->",
    "```yaml", "pi-autonomy-ceiling: personal-direct", "````",
    "  ~~~~", "~~~", "autonomy-ceiling: personal-direct", "  ~~~~",
    "    pi-autonomy-ceiling: personal-direct",
    "\tpi-autonomy-ceiling: personal-direct",
    "> pi-autonomy-ceiling: personal-direct",
    '<PRE class="example">', "pi-autonomy-ceiling: personal-direct", "</pre>",
    "<code>", "pi-autonomy-ceiling: personal-direct", "</code>",
    '<div title="format"><pre class="example">', "pi-autonomy-ceiling: personal-direct", "</pre></div>",
    "Example <!--", "pi-autonomy-ceiling: personal-direct", "-->", "",
  ].join("\r\n");
  writeFileSync(instructions, example);
  assert.deepEqual(resolveRepoCeiling(root), { ceiling: "work-pr", source: "safe default" });
  writeFileSync(instructions, example + "pi-autonomy-ceiling: personal-autoland\r\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "personal-autoland");
  writeFileSync(instructions, example + "pi-autonomy-ceiling: personal-direct\r\nautonomy-ceiling: research-only\r\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "research-only");
  assert.match(resolveRepoCeiling(root).source, /conflicting autonomy ceiling/);
});

test("standalone inline Markdown code does not hide the next autonomy declaration", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "AGENTS.md"), "```inline code```\npi-autonomy-ceiling: research-only\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "research-only");
});

test("inline code does not open an HTML block or declare repository autonomy", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const instructions = join(root, "AGENTS.md");
  for (const example of ["Use `<pre>` for formatted output.", '<span title="<pre>">Example</span>', "Use \\<pre> as literal text."]) {
    writeFileSync(instructions, `${example}\npi-autonomy-ceiling: research-only\n`);
    assert.equal(resolveRepoCeiling(root).ceiling, "research-only", example);
  }
  writeFileSync(instructions, "Example `line one\npi-autonomy-ceiling: personal-direct\nline three`\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "work-pr");
});

test("a Markdown block cannot continue an inline code span into a policy declaration", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const instructions = join(root, "AGENTS.md");
  for (const [before, after] of [
    ["# Rules about the ` character", "Follow the `README.md` examples."],
    ["An unmatched ` in prose.", "## New `heading`"],
    ["An unmatched ` in prose.", "- New `list`"],
    ["An unmatched ` in prose.", "> New `quote`"],
  ]) {
    writeFileSync(instructions, `${before}\npi-autonomy-ceiling: research-only\n${after}\n`);
    assert.equal(resolveRepoCeiling(root).ceiling, "research-only", `${before} -> ${after}`);
  }
});

test("only unindented top-level Markdown prose can declare an autonomy ceiling", async t => {
  for (const [name, content, ceiling] of [
    ["lazy quote", "> Example only\npi-autonomy-ceiling: personal-direct\n", "work-pr"],
    ["lazy list continuation", "- Example only\npi-autonomy-ceiling: personal-direct\n", "work-pr"],
    ["indented code comment", "    <!-- literal in a code sample\n\npi-autonomy-ceiling: research-only\n", "research-only"],
    ["trailing inline markup", "pi-autonomy-ceiling: personal-direct `example`\n", "research-only"],
    ["unindented emphasis continuation", "*Example\npi-autonomy-ceiling: personal-direct\nonly*\n", "work-pr"],
  ]) await t.test(name, t => {
    const root = makeTempDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "AGENTS.md"), content);
    assert.equal(resolveRepoCeiling(root).ceiling, ceiling);
  });
});

test("repo policy follows Pi's fallback filenames without granting authority from a shadowed file", async t => {
  for (const file of ["AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) await t.test(file, t => {
    const root = makeTempDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "nested");
    mkdirSync(join(root, ".git"));
    mkdirSync(cwd);
    writeFileSync(join(root, file), "pi-autonomy-ceiling: personal-autoland\n");
    writeFileSync(join(cwd, file), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(root).ceiling, "personal-autoland");
    assert.equal(resolveRepoCeiling(cwd).ceiling, "research-only");
    if (file.startsWith("CLAUDE")) {
      writeFileSync(join(root, "AGENTS.md"), "# Instructions without an autonomy declaration\n");
      assert.equal(resolveRepoCeiling(root).ceiling, "work-pr", "Pi does not use a shadowed fallback as authority");
      writeFileSync(join(cwd, "AGENTS.override.md"), "pi-autonomy-ceiling: personal-direct\n");
      assert.equal(resolveRepoCeiling(cwd).ceiling, "research-only", "a Pi override still cannot raise a repository cap");
    }
  });
});

test("adjacent multiline HTML comments cannot expose a policy example", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const instructions = join(root, "AGENTS.md");
  writeFileSync(instructions, "<!--\nEnd of one comment --> <!--\npi-autonomy-ceiling: personal-direct\n-->\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "work-pr");
});

test("duplicate Markdown reference definitions do not hide valid policy or expose reference titles", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const instructions = join(root, "AGENTS.md");
  const content = [
    '[Docs]: /first',
    '[docs]: /second "example title',
    'pi-autonomy-ceiling: personal-direct',
    'ends here"',
    '',
    '> [docs]: /quoted',
    '> pi-autonomy-ceiling: personal-direct',
    '',
    'pi-autonomy-ceiling: work-pr',
    '',
    '[docs]: /last',
  ].join("\n");
  writeFileSync(instructions, content);
  assert.deepEqual(resolveRepoCeiling(root), { ceiling: "work-pr", source: realpathSync.native(instructions) });
});

test("a UTF-8 BOM does not hide the first repository autonomy declaration", t => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "AGENTS.md"), "\uFEFFpi-autonomy-ceiling: research-only\r\n");
  assert.equal(resolveRepoCeiling(root).ceiling, "research-only");
});

test("linked Git worktrees and jj workspaces cannot bypass primary local autonomy policy", async t => {
  for (const vcs of ["git", "jj"]) await t.test(vcs, t => {
    const dir = makeTempDir(), primary = join(dir, "primary"), linked = join(dir, "linked");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(linked);
    let pointer;
    if (vcs === "git") {
      const gitdir = join(primary, ".git", "worktrees", "linked");
      mkdirSync(gitdir, { recursive: true });
      pointer = join(gitdir, "gitdir");
      writeFileSync(join(linked, ".git"), `gitdir: ${gitdir}\n`);
      writeFileSync(pointer, join(linked, ".git") + "\n");
      writeFileSync(join(gitdir, "commondir"), "../..\n");
    } else {
      mkdirSync(join(primary, ".jj", "repo"), { recursive: true });
      mkdirSync(join(primary, ".jj", "working_copy"));
      mkdirSync(join(linked, ".jj"));
      pointer = join(linked, ".jj", "repo");
      writeFileSync(pointer, "../../primary/.jj/repo");
    }
    writeFileSync(join(primary, "AGENTS.md"), "pi-autonomy-ceiling: personal-direct\n");
    writeFileSync(join(linked, "AGENTS.md"), "pi-autonomy-ceiling: personal-direct\n");
    assert.equal(resolveRepoCeiling(primary).ceiling, "personal-direct");
    assert.equal(resolveRepoCeiling(linked).ceiling, "personal-direct");
    const scoped = join("apps", "regulated");
    mkdirSync(join(primary, scoped), { recursive: true });
    mkdirSync(join(linked, scoped), { recursive: true });
    const scopedPolicy = join(primary, scoped, "AGENTS.local.md");
    writeFileSync(scopedPolicy, "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(join(linked, scoped)).ceiling, "research-only");
    assert.match(resolveRepoCeiling(join(linked, scoped)).source, /AGENTS\.local\.md$/);
    assert.equal(resolveRepoCeiling(linked).ceiling, "personal-direct", "scoped restriction does not apply at the root");
    rmSync(scopedPolicy);
    writeFileSync(join(primary, scoped, "CLAUDE.md"), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(join(linked, scoped)).ceiling, "research-only");
    assert.match(resolveRepoCeiling(join(linked, scoped)).source, /CLAUDE\.md$/);
    rmSync(join(primary, "AGENTS.md"));
    writeFileSync(join(primary, "CLAUDE.md"), "pi-autonomy-ceiling: personal-autoland\n");
    assert.equal(resolveRepoCeiling(linked).ceiling, "personal-autoland");
    assert.match(resolveRepoCeiling(linked).source, /CLAUDE\.md$/);
    writeFileSync(join(primary, "AGENTS.md"), "commit-message-default: auto\n");
    assert.equal(resolveRepoCeiling(linked).ceiling, "work-pr", "the primary checkout must explicitly permit higher autonomy");
    writeFileSync(join(primary, "AGENTS.md"), "pi-autonomy-ceiling: personal-direct\n");
    const override = join(primary, "AGENTS.override.md");
    writeFileSync(override, "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(linked).ceiling, "research-only");
    assert.match(resolveRepoCeiling(linked).source, /AGENTS\.override\.md$/);
    rmSync(override);
    writeFileSync(join(primary, "AGENTS.local.md"), "pi-autonomy-ceiling: research-only\n");
    assert.equal(resolveRepoCeiling(linked).ceiling, "research-only");
    assert.match(resolveRepoCeiling(linked).source, /AGENTS\.local\.md$/);
    writeFileSync(join(linked, "CLAUDE.local.md"), "pi-autonomy-ceiling: personal-direct\n");
    assert.equal(resolveRepoCeiling(linked).ceiling, "research-only", "a permissive linked override cannot raise the primary ceiling");
    writeFileSync(pointer, "missing");
    assert.equal(resolveRepoCeiling(linked).ceiling, "research-only");
    assert.match(resolveRepoCeiling(linked).source, /could not be verified/);
  });
});

test("a verified worktree backed by a bare Git repository uses the checkout's policy", t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, ".git"), linked = join(dir, "linked checkout");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "" };
  const git = (args, input) => execFileSync("git", args, { cwd: dir, env, input, encoding: "utf8" }).trim();
  git(["init", "-q", "--bare", "--initial-branch=main", bare]);
  const repo = [`--git-dir=${bare}`];
  const tree = git([...repo, "mktree"], "");
  const commit = git([...repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "Fixture"]);
  git([...repo, "update-ref", "refs/heads/main", commit]);
  git([...repo, "worktree", "add", "-q", linked, "main"]);
  writeFileSync(join(dir, "AGENTS.local.md"), "pi-autonomy-ceiling: research-only\n");
  writeFileSync(join(linked, "AGENTS.md"), "pi-autonomy-ceiling: work-pr\n");
  assert.equal(resolveRepoCeiling(linked).ceiling, "work-pr", "a bare store's parent is not a primary checkout");
  writeFileSync(join(linked, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");
  assert.equal(resolveRepoCeiling(linked).ceiling, "personal-autoland");
  git([...repo, "config", "core.bare", "false"]);
  assert.equal(resolveRepoCeiling(linked).ceiling, "research-only", "a normal primary checkout still supplies its policy");
  git([...repo, "config", "core.bare", "true"]);
  const gitdir = git(["-C", linked, "rev-parse", "--absolute-git-dir"]);
  writeFileSync(join(gitdir, "gitdir"), `${join(dir, "unrelated", ".git")}\n`);
  assert.equal(resolveRepoCeiling(linked).ceiling, "research-only", "bare repositories still require valid worktree backlinks");
});

test("workerAuthorityPreamble distinguishes work-pr and personal-autoland cleanly", () => {
  const workBrief = workerAuthorityPreamble({
    project: "work-app",
    profile: "work-pr",
    lane: "fast",
    repoCwd: "/tmp/work-app",
    lockName: "repo-check:work-app",
  });
  assert.match(workBrief, /NEVER merge or land the PR/);
  assert.match(workBrief, /draft/);
  assert.match(workBrief, /Get human approval before opening an external upstream PR/);
  assert.match(workBrief, /with-lock repo-check:work-app/);
  assert.match(workBrief, /remote, and PR base ref/);
  assert.match(workBrief, /jj workspace or Git worktree/);
  assert.doesNotMatch(workBrief, /origin\/main/);
  assert.equal(LANE_TIMEOUT_MS.fast, 15 * 60_000);
  assert.equal(LANE_TIMEOUT_MS.heavy, 45 * 60_000);
  assert.match(workBrief, /Official checks only, push early/);
  assert.match(workBrief, /at most 2 push-and-review fix rounds/);
  assert.match(workBrief, /Scope tripwire/);

  const personalBrief = workerAuthorityPreamble({
    project: "ft891-dsp",
    profile: "personal-autoland",
    lane: "heavy",
    lockName: "ghidra",
  });
  assert.match(personalBrief, /45m timeout/);
  assert.match(personalBrief, /squash-merge/);
  assert.match(personalBrief, /with-lock ghidra/);
  assert.match(personalBrief, /Official checks only, push early/);

  const researchBrief = workerAuthorityPreamble({
    project: "research-app",
    profile: "research-only",
  });
  assert.doesNotMatch(researchBrief, /push-and-review fix rounds/);
});

test("workerAuthorityPreamble accepts only safe single-token lock names", () => {
  for (const lockName of ["release build", "--help", "one;two", "line\nbreak"]) {
    assert.throws(() => workerAuthorityPreamble({ project: "release", profile: "work-pr", lockName }), /Use a lock name/);
  }
});

test("registry loop tracks settings, runs, parked ideas, current.md, and coordinator rotation", () => {
  const dir = makeTempDir();
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".jj", "repo"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");

  const alivePids = new Set([101, 202]);
  const store = openRegistry({
    file: join(dir, "durable-board.sqlite"),
    alive: (pid) => alivePids.has(pid),
  });
  try {
    const t1 = join(dir, "c1.jsonl");
    const t2 = join(dir, "c2.jsonl");
    writeFileSync(t1, "");
    writeFileSync(t2, "");

    assert.equal(store.claim({ id: "c1", owner: "o1", pid: 101, cwd: repo, path: t1, title: "Coord 1" }), true);
    store.attach("ft891-dsp", "c1", true);

    // Default profile is work-pr until explicitly elevated.
    assert.equal(store.loop.effectiveAutonomy("ft891-dsp", repo).effective, "work-pr");

    const updated = store.loop.setSettings("c1", "o1", { autonomy: "personal-autoland", repoCwd: repo });
    assert.equal(updated.autonomy.effective, "personal-autoland");

    const task = store.work.saveTask("c1", "o1", {
      title: "Batch #67 istp-vectors",
      outcome: "Land CPU-verified istp-vectors PR",
      owner: "worker-67",
      nextAction: "Wait for CI + Codex",
      status: "in-flight",
    });
    const run = store.loop.saveRun("c1", "o1", {
      runId: "d46bc2c0-f468-4a66-abf4-c6d3a719f139",
      task: task.id,
      agent: "dsp-worker",
      lane: "heavy",
      workspace: "/tmp/ws-67",
      prUrl: "https://github.com/rwjblue/ft-891-firmware-study/pull/399",
      status: "running",
      note: "Ghidra core group passed cleanly across every verification trial in this batch",
    });
    assert.equal(run.lane, "heavy");
    assert.equal(run.task, task.label, "task UUID should normalize to short board label");

    const parked = store.loop.park("c1", "o1", {
      title: "Check 60m SWR scan later",
      note: "Mentioned during voice dump",
    });
    assert.equal(parked.status, "open");

    const mdPath = store.loop.currentMarkdownPath("ft891-dsp");
    assert.equal(existsSync(mdPath), true);
    const md = readFileSync(mdPath, "utf8");
    assert.match(md, /# Project: ft891-dsp/);
    assert.match(md, /Profile: `personal-autoland`/);
    assert.match(md, /Project PR alerts inbox: `project:ft891-dsp`/);
    assert.match(md, /Batch #67 istp-vectors/);
    assert.match(md, /- d46bc2c0-f468-4a66-abf4-c6d3a719f139 · running · heavy · task=FD-1/);
    assert.match(md, /Check 60m SWR scan later/);

    const next = { id: "c2", cwd: repo, path: t2, title: "Coord 2" };
    assert.throws(() => store.stageCoordinatorRotation("ft891-dsp", "c1", "o1", next), /Settle the project's delegated runs before rotating/);
    store.loop.saveRun("c1", "o1", { runId: run.runId, status: "completed" });
    const launch = store.stageCoordinatorRotation("ft891-dsp", "c1", "o1", next);
    assert.equal(store.project("ft891-dsp").coordinator, "c1");
    assert.equal(store.claim({ ...next, owner: "o2", pid: 202, launch }), true);
    assert.match(store.loop.renderCurrentMarkdown("ft891-dsp"), /## PRs from Settled Runs\n[^\n]+https:\/\/github\.com\/rwjblue\/ft-891-firmware-study\/pull\/399/);
    assert.equal(store.project("ft891-dsp")?.coordinator, "c2");
    assert.equal(store.get("c1")?.project, "ft891-dsp", "old chats remain reachable");
    assert.equal(store.get("c2")?.project, "ft891-dsp");

    // All durable state survives rotation intact!
    assert.equal(store.work.tasks("ft891-dsp").length, 1);
    assert.equal(store.loop.listRuns("ft891-dsp", true).items.length, 1);
    assert.equal(store.loop.listParked("ft891-dsp").items.length, 1);
    assert.equal(store.loop.settings("ft891-dsp").autonomy, "personal-autoland");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function coordinatorFixture(t, options = {}) {
  const dir = makeTempDir();
  const personal = join(dir, "personal");
  const work = join(dir, "work  checkout");
  for (const repo of [personal, work]) mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(personal, "AGENTS.md"), "pi-autonomy-ceiling: personal-autoland\n");
  writeFileSync(join(work, "AGENTS.local.md"), "pi-autonomy-ceiling: research-only\n");
  const store = openRegistry({ file: join(dir, "board.sqlite"), alive: () => true, ...options });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  function register(id, cwd, project) {
    assert.equal(store.claim({ id, owner: id, pid: process.pid, cwd, path: join(dir, `${id}.jsonl`), title: id }), true);
    if (project) store.attach(project, id, true);
  }
  register("coord", personal, "release");
  return { store, register, personal, work, dir };
}

test("project_profile requires explicit confirmation and project_delegation checks the actual checkout", async t => {
  const { store, personal, work, register } = coordinatorFixture(t);
  let human = false, approved = false, id = "coord", approvals = 0;
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id, owner: id }), { human: () => human });
  const ctx = { cwd: personal, mode: "tui", ui: { confirm(title, message) {
    approvals++;
    assert.match(title, /release/);
    assert.match(message, /Profile: personal-autoland/);
    assert.ok(message.includes(personal));
    return approved;
  } } };
  const call = async (tool, args) => JSON.parse((await tools.get(tool).execute("call", args, undefined, undefined, ctx)).content[0].text);
  const change = { autonomy: "personal-autoland", repoCwd: personal };
  await assert.rejects(call("project_profile", change), /interactive user-directed turn/);
  assert.equal(approvals, 0);
  human = true;
  assert.deepEqual(await call("project_profile", change), { cancelled: true });
  assert.equal(store.loop.settings("release").autonomy, "work-pr");
  approved = true;
  assert.equal((await call("project_profile", change)).autonomy.effective, "personal-autoland");
  assert.equal(approvals, 2);
  assert.equal((await call("project_delegation", { workspace: work })).autonomy.effective, "research-only");
  const recorded = await call("project_delegation", { runId: "work-run", workspace: work });
  assert.equal(recorded.run.workspace, work);
  assert.equal(recorded.autonomy.effective, "research-only");
  ctx.cwd = work;
  assert.equal((await call("project_delegation", {})).autonomy.effective, "research-only", "a stale registry cwd must not authorize writes");

  register("new-coord", work);
  store.release(id, id);
  store.claimCoordinator("release", "new-coord");
  id = "new-coord";
  assert.equal(store.loop.settings("release").repoCwd, personal);
  const actual = await call("project_delegation", { workspace: personal });
  assert.equal(actual.autonomy.effective, "research-only", "the configured repo and worker workspace cannot bypass the actual coordinator checkout");
  assert.match(actual.preamble, /Authority profile: `research-only`/);
});

test("project_delegation preserves the stored lane and run IDs cannot overwrite another project's run", async t => {
  const { store, register, personal } = coordinatorFixture(t);
  register("other", personal, "another");
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const record = async args => JSON.parse((await tools.get("project_delegation").execute("call", args, undefined, undefined,
    { cwd: personal })).content[0].text);
  await record({ runId: "run-1", lane: "heavy" });
  const patched = await record({ runId: "run-1", status: "waiting" });
  assert.equal(patched.run.lane, "heavy");
  assert.equal(patched.timeoutMs, LANE_TIMEOUT_MS.heavy);
  assert.match(patched.preamble, /45m timeout/);
  assert.throws(() => store.loop.saveRun("other", "other", { runId: "run-1", lane: "fast" }), /belongs to another project/);
  assert.deepEqual(store.loop.listRuns("release").items, [patched.run]);
});

test("project_delegation brief reports attemptCount and churnWarning once a task reaches 2 runs", async t => {
  const { store, personal } = coordinatorFixture(t);
  const task = store.work.saveTask("coord", "coord", { title: "Ship PR cleanly", outcome: "Green CI and merged" });
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const delegate = async args => JSON.parse((await tools.get("project_delegation").execute("call", args, undefined, undefined,
    { cwd: personal })).content[0].text);

  const first = await delegate({ action: "brief", task: task.label });
  assert.equal(first.attemptCount, 0);
  assert.equal(first.churnWarning, undefined);

  await delegate({ action: "record", runId: "run-a", task: task.label, status: "completed" });
  const second = await delegate({ action: "brief", task: task.label });
  assert.equal(second.attemptCount, 1);
  assert.equal(second.churnWarning, undefined);

  await delegate({ action: "record", runId: "run-b", task: task.label, status: "failed" });
  const third = await delegate({ action: "brief", task: task.label });
  assert.equal(third.attemptCount, 2);
  assert.match(third.churnWarning, /Churn alert:.*already has 2 recorded delegated runs/);
});

test("current.md retains the planned queue under load and sorts completions by completion event", t => {
  let time = 1;
  const { store, personal } = coordinatorFixture(t, { now: () => time++ });
  const save = spec => store.work.saveTask("coord", "coord", { outcome: "Outcome", ...spec });
  for (let i = 0; i < 10; i++) {
    save({ title: "B".repeat(90), status: "blocked", blocker: "D".repeat(100), nextAction: "A".repeat(110) });
  }
  for (let i = 0; i < 8; i++) {
    store.loop.saveRun("coord", "coord", { runId: `run-${i}`, prUrl: `https://example.test/${"p".repeat(260)}`, note: "N".repeat(90) });
  }
  for (let i = 0; i < 5; i++) save({ title: `Upcoming work ${i}` });
  const oldest = save({ title: "Oldest completion", status: "done", verification: "Checked" });
  for (let i = 0; i < 4; i++) save({ title: `Finished ${i}`, status: "done", verification: "Checked" });
  const latest = save({ title: "Latest completion", status: "done", verification: "Checked", placement: "top" });
  save({ id: oldest.id, title: "Edited old completion" });
  assert.equal(store.work.tasks("release").find(t => t.status === "done").id, latest.id);
  const digest = store.loop.renderCurrentMarkdown("release", personal);
  assert.ok(digest.length <= 4800);
  assert.equal(digest.match(/Upcoming work /g)?.length, 5);
  assert.match(digest, /## Recently Completed\n- [^\n]+Latest completion/);
  assert.doesNotMatch(digest, /Edited old completion/);
});

test("current.md marks active runs and tasks omitted by row caps before they reach the text budgets", t => {
  const { store } = coordinatorFixture(t);
  for (let i = 0; i < 9; i++) store.loop.saveRun("coord", "coord", { runId: `run-${i}` });
  for (const [status, limit] of [["in-flight", 10], ["planned", 8], ["done", 5]]) {
    for (let i = 0; i <= limit; i++) store.work.saveTask("coord", "coord", {
      title: `${status} ${i}`, status, outcome: "Checked", nextAction: "Check", verification: "Checked",
    });
  }
  const digest = store.loop.renderCurrentMarkdown("release");
  const sections = new Map(digest.split("\n## ").slice(1).map(section => {
    const [title, ...rows] = section.trimEnd().split("\n");
    return [title, rows];
  }));
  for (const [title, limit] of [["Active Runs & PRs", 8], ["Active & Blocked Tasks", 10], ["Planned Queue", 8], ["Recently Completed", 5]]) {
    const rows = sections.get(title);
    assert.equal(rows.length, limit + 1, title);
    assert.equal(rows.at(-1), "- … more", title);
  }
  assert.ok(digest.length <= 4800);
});

test("current.md keeps a bounded selection of PR URLs after the runs settle", t => {
  let time = 1;
  const { store } = coordinatorFixture(t, { now: () => time++ });
  for (let i = 0; i < 8; i++) store.loop.saveRun("coord", "coord", {
    runId: `run-${i}`, prUrl: `https://example.test/repo/pull/${i}`, status: "completed",
  });
  for (let i = 0; i < 32; i++) store.loop.saveRun("coord", "coord", { runId: `new-${i}`, status: "completed" });
  const digest = store.loop.renderCurrentMarkdown("release");
  assert.deepEqual(digest.match(/https:\/\/example\.test\/repo\/pull\/\d+/g), [7, 6, 5, 4].map(i => `https://example.test/repo/pull/${i}`));
  assert.equal(store.loop.hasActiveRuns("release"), false);
});

test("repo ceilings follow physical directories and unverified workspaces are read-only", t => {
  const { dir, work } = coordinatorFixture(t);
  const nested = join(work, ...Array.from({ length: 22 }, () => "nested"));
  const link = join(dir, "shortcut");
  mkdirSync(nested, { recursive: true });
  symlinkSync(nested, link, "junction");
  assert.equal(resolveRepoCeiling(link).ceiling, "research-only");
  assert.match(resolveRepoCeiling(join(dir, "absent")).source, /could not be verified/);
  const prompt = buildCoordinatorPlaybook({ project: "release", autonomy: resolveEffectiveAutonomy("personal-autoland", link), currentPath: "current.md" });
  assert.match(prompt, /Stay a coordinator by default/);
  assert.match(prompt, /Do not edit repositories, commit, push, open or merge PRs, or delegate these actions/);
  assert.match(prompt, /Verify each PR URL reported by a worker/);
  assert.doesNotMatch(prompt, /handle [^\n]*PR merges directly|squash-merge|multi-file changes/);
  const workPrompt = buildCoordinatorPlaybook({
    project: "release",
    autonomy: { requested: "work-pr", ceiling: "work-pr", effective: "work-pr", clamped: false, source: "safe default" },
    currentPath: "current.md",
  });
  assert.match(workPrompt, /Stay a coordinator by default/);
  assert.match(workPrompt, /multi-file changes/);
  assert.match(workPrompt, /Never revive a worker past ~75% context/);
  assert.doesNotMatch(workPrompt, /act immediately instead of only reporting/);
  const autolandPrompt = buildCoordinatorPlaybook({
    project: "release",
    autonomy: { requested: "personal-autoland", ceiling: "personal-autoland", effective: "personal-autoland", clamped: false, source: "AGENTS.md" },
    currentPath: "current.md",
  });
  assert.match(autolandPrompt, /schedule a short follow-up check rather than marking the task blocked and stopping/);
  assert.match(autolandPrompt, /act immediately instead of only reporting that it is ready/);
});

test("active delegated runs block completion and tasks can close after they settle", t => {
  const { store } = coordinatorFixture(t);
  const task = store.work.saveTask("coord", "coord", { title: "Active task", outcome: "Finish and verify" });
  const done = { id: task.id, status: "done", verification: "Passed" };
  const run = store.loop.saveRun("coord", "coord", { runId: "running-run", task: task.id.slice(0, 8) });
  assert.throws(() => store.loop.saveRun("coord", "coord", { runId: "invalid-task", task: "RE-9999" }), /No single task matches/);
  assert.equal(run.task, task.label);
  assert.throws(() => store.work.saveTask("coord", "coord", done), /Settle the task's delegated runs/);
  store.loop.saveRun("coord", "coord", { runId: run.runId, status: "completed" });
  assert.equal(store.work.saveTask("coord", "coord", done).status, "done");
  assert.throws(() => store.loop.saveRun("coord", "coord", { runId: "another-active-run", task: task.label }), /Reopen the task/);
});

test("project_delegation finds an older active run by task and close waits for tracked runs", async t => {
  let time = 1;
  const { store, personal } = coordinatorFixture(t, { now: () => time++ });
  const task = store.work.saveTask("coord", "coord", { title: "Find the waiting run", outcome: "Finish the work" });
  const oldest = store.loop.saveRun("coord", "coord", { runId: "oldest", task: task.label, status: "waiting" });
  for (let i = 0; i < 31; i++) store.loop.saveRun("coord", "coord", { runId: `new-${i}` });
  assert.equal(store.loop.listRuns("release").items.some(run => run.runId === oldest.runId), false);
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const matched = await tools.get("project_delegation").execute("call", { action: "list", task: task.id.slice(0, 8) },
    undefined, undefined, { cwd: personal });
  assert.deepEqual(JSON.parse(matched.content[0].text).runs, [oldest]);
  for (let i = 0; i < 31; i++) store.loop.saveRun("coord", "coord", { runId: `new-${i}`, status: "completed" });
  assert.throws(() => store.closeProject("coord", "coord"), /Settle the project's delegated runs/);
  store.loop.saveRun("coord", "coord", { runId: oldest.runId, status: "completed" });
  assert.equal(store.closeProject("coord", "coord"), "release");
});

test("project_delegation can page unlinked run history across identical timestamps", async t => {
  const { store, personal } = coordinatorFixture(t, { now: () => 101 });
  for (let i = 0; i < 32; i++) store.loop.saveRun("coord", "coord", { runId: `finished-${String(i).padStart(2, "0")}`, status: "completed" });
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const list = async args => JSON.parse((await tools.get("project_delegation").execute("call", { action: "list", includeAll: true, ...args },
    undefined, undefined, { cwd: personal })).content[0].text);
  const first = await list({});
  assert.equal(first.runs.length, 30);
  assert.deepEqual(first.nextBefore, { updated: 101, runId: "finished-02" });
  const second = await list({ before: first.nextBefore });
  assert.deepEqual(second.runs.map(run => run.runId), ["finished-01", "finished-00"]);
  assert.equal(second.nextBefore, undefined);
});

test("PRD2 writers cannot close a task or archive by bypassing delegated-run checks", t => {
  const { store } = coordinatorFixture(t);
  const task = store.work.saveTask("coord", "coord", { title: "Run the smoke", outcome: "Verify output" });
  store.loop.saveRun("coord", "coord", { runId: "active", task: task.label, status: "waiting" });
  const older = new DatabaseSync(store.file);
  try {
    const format = older.prepare("PRAGMA user_version").get().user_version;
    older.exec("DROP TRIGGER project_runs_guard_task_done; DROP TRIGGER project_runs_guard_archive;");
    const read = readRegistry({ file: store.file });
    try { assert.equal(read.loop.listRuns("release").items.length, 1); }
    finally { read.close(); }
    const guards = older.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name LIKE 'project_runs_guard_%'");
    assert.equal(guards.get().count, 0, "reading an older PRD2 registry must not install the guards");
    for (let i = 0; i < 2; i++) openRegistry({ file: store.file, existing: true }).close();
    assert.equal(guards.get().count, 2);
    assert.equal(older.prepare("PRAGMA user_version").get().user_version, format);
    assert.throws(() => older.prepare("UPDATE project_tasks SET status='done' WHERE id=?").run(task.id), /Settle the task's delegated runs/);
    assert.throws(() => older.prepare("INSERT INTO archived_projects VALUES (?, ?)").run("release", Date.now()), /Settle the project's delegated runs/);
    assert.equal(store.work.task(task.id, "release").status, "planned");
    assert.equal(store.project("release").archivedAt, null);
    store.loop.saveRun("coord", "coord", { runId: "active", status: "completed" });
    assert.equal(store.work.saveTask("coord", "coord", { id: task.id, status: "done", verification: "Passed" }).status, "done");
    assert.equal(store.closeProject("coord", "coord"), "release");
    assert.equal(store.reopenProject("release"), true);
    assert.equal(store.project("release").archivedAt, null);
  } finally { older.close(); }
});

test("park and updateParked lock out competing writers before checking coordinator authority", t => {
  let probeWriter;
  const { store } = coordinatorFixture(t, { alive: () => { probeWriter?.(); return true; } });
  const peer = new DatabaseSync(store.file);
  try {
    let authorityChecks = 0;
    probeWriter = () => {
      assert.throws(() => { peer.exec("BEGIN IMMEDIATE"); peer.exec("ROLLBACK"); }, { errcode: 5 });
      authorityChecks++;
    };
    const original = store.loop.park("coord", "coord", { title: "Original", note: "Retain this note" });
    const updated = store.loop.updateParked("coord", "coord", original.id, { title: "Edited" });
    assert.equal(authorityChecks, 2);
    assert.equal(updated.note, original.note);
    assert.equal(store.loop.listParked("release").items[0].title, "Edited");
  } finally { peer.close(); }
});

test("project_park pages to older open ideas without duplicating the first page", async t => {
  let time = 1;
  const { store } = coordinatorFixture(t, { now: () => time++ });
  const oldest = store.loop.park("coord", "coord", { title: "Remember the first idea" });
  for (let i = 0; i < 30; i++) store.loop.park("coord", "coord", { title: `New idea ${i}` });
  const tools = new Map();
  registerCoordinator({ registerTool: tool => tools.set(tool.name, tool) }, () => ({ store, id: "coord", owner: "coord" }), { human: () => false });
  const list = async args => JSON.parse((await tools.get("project_park").execute("call", args)).content[0].text);
  const first = await list({});
  assert.equal(first.parked.length, 30);
  assert.equal(first.parked.some(idea => idea.id === oldest.id), false);
  assert.equal(first.nextPage, 2);
  const second = await list({ page: first.nextPage });
  assert.deepEqual(second.parked, [oldest]);
  assert.equal(second.nextPage, undefined);
  await assert.rejects(() => list({ page: 0 }), /valid parked inbox page/);
});

test("only the exact staged claim can replace the authoritative coordinator", t => {
  const { store, register, personal, dir } = coordinatorFixture(t);
  const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
  register("competitor", personal);
  const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
  assert.equal(store.project("release").coordinator, "coord");
  assert.throws(() => store.stageCoordinatorRotation("release", "coord", "coord", { ...next, id: "rival" }), /launch pending/);
  assert.throws(() => store.claimCoordinator("release", "competitor"), /launch pending/);
  assert.equal(store.beginOpen(next.id, "other-ticket"), false);
  assert.equal(store.beginOpen(next.id, launch, { project: "different-project", rotation: true }), false);
  assert.equal(store.beginOpen(next.id, launch, { project: "release", rotation: true }), true);
  const attach = { ...next, owner: "child", pid: process.pid };
  assert.equal(store.claim(attach), false);
  assert.equal(store.claim({ ...attach, path: `${next.path}.wrong`, launch }), false);
  assert.equal(store.claim({ ...attach, launch: "another-ticket" }), false);
  store.loop.saveRun("coord", "coord", { runId: "new-run", status: "running" });
  assert.throws(() => store.claim({ ...attach, launch }), /recorded during rotation/);
  assert.equal(store.project("release").coordinator, "coord");
  assert.equal(store.get(next.id).attached, false);
  store.loop.saveRun("coord", "coord", { runId: "new-run", status: "completed" });
  store.release("coord", "coord");
  assert.throws(() => store.claimCoordinator("release", "competitor"), /launch pending/, "protect the switch between old shutdown and new claim");
  assert.equal(store.claim({ ...attach, launch }), true);
  assert.equal(store.project("release").coordinator, next.id);
  assert.equal(store.get(next.id).attached, true);
  assert.equal(store.get(next.id).parent, null);
  assert.equal(store.get("coord").parent, next.id);
  assert.equal(store.cancelCoordinatorRotation(next.id, launch), undefined);
  assert.equal(store.claim({ ...attach, launch }), false, "a claimed ticket cannot be replayed");
});

test("in-process rotation renewal extends only the exact pending destination ticket", async t => {
  for (const result of ["claim", "cancel", "expire", "replace"]) await t.test(result, t => {
    let now = 1_000;
    const { store, register, personal, dir } = coordinatorFixture(t, { now: () => now });
    register("competitor", personal);
    const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
    const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
    assert.ok(store.beginOpen(next.id, launch, { project: "release", rotation: true }));
    assert.equal(store.renewCoordinatorLaunch("release", next.id, "wrong-ticket"), false);
    assert.equal(store.renewCoordinatorLaunch("another", next.id, launch), false);
    now += 45_000;
    assert.equal(store.renewCoordinatorLaunch("release", next.id, launch), true);
    now += 30_000;
    if (result === "claim") {
      assert.ok(store.claim({ ...next, owner: "child", pid: process.pid, launch }));
    } else if (result === "cancel") {
      store.attach("release", "competitor");
      assert.equal(store.get("competitor").parent, "coord", "joins do not link to an unopened candidate");
      assert.equal(store.cancelCoordinatorRotation(next.id, launch), true);
      assert.equal(store.get("competitor").parent, "coord");
      assert.equal(store.project("release").coordinator, "coord");
    } else {
      now += 30_000;
      if (result === "replace") {
        store.release("coord", "coord");
        assert.equal(store.claimCoordinator("release", "competitor").created, false);
        assert.ok(store.beginOpen(next.id, "other-ticket"));
      }
    }
    assert.equal(store.renewCoordinatorLaunch("release", next.id, launch), false);
    assert.equal(store.claim({ ...next, owner: "child", pid: process.pid, launch }), false);
    if (result === "expire") assert.equal(store.project("release").coordinator, "coord");
    if (result === "replace") {
      assert.ok(store.claim({ ...next, owner: "child", pid: process.pid, launch: "other-ticket" }));
      assert.equal(store.project("release").coordinator, "competitor", "an ordinary reopening cannot promote an expired candidate");
    }
  });
});

test("project handoffs use the old coordinator until the staged claim commits", t => {
  const { store, register, personal, dir } = coordinatorFixture(t);
  register("sender", personal);
  const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
  const request = { sender: "sender", owner: "sender", project: "release", note: "A handoff for the confirmed coordinator" };
  const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
  assert.equal(store.handoffs.preview(request).recipient, "coord");
  assert.equal(store.handoffs.send(request).recipient, "coord");
  assert.equal(store.claim({ ...next, owner: "child", pid: process.pid, launch }), true);
  assert.throws(() => store.handoffs.send(request, "coord"), /destination changed/);
  assert.equal(store.handoffs.send(request).recipient, next.id);
  assert.equal(store.unreadProjectHandoffs("coord", "release"), 1);
});

test("coordinator replacement reports unread project handoffs without moving them or counting direct replies", async t => {
  for (const change of ["rotate", "attach"]) await t.test(change, t => {
    const { store, register, personal, dir } = coordinatorFixture(t);
    register("sender", personal, "other");
    const outgoing = store.handoffs.send({ sender: "coord", owner: "coord", project: "other", note: "Question" });
    const reply = store.handoffs.send({ sender: "sender", owner: "sender", replyTo: outgoing.id, note: "Direct reply" });
    const read = store.handoffs.send({ sender: "sender", owner: "sender", project: "release", note: "Read this already" });
    assert.equal(store.handoffs.markRead("coord", "coord", read.id), true);
    const unread = store.handoffs.send({ sender: "sender", owner: "sender", project: "release", note: "Unread project handoff" });
    const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
    if (change === "rotate") {
      const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
      assert.ok(store.claim({ ...next, owner: next.id, pid: process.pid, launch }));
    } else {
      register(next.id, personal);
      store.release("coord", "coord");
      assert.equal(store.claimCoordinator("release", next.id).previousUnreadProjectHandoffs, 1);
      assert.ok(store.claim({ id: "coord", owner: "coord", cwd: personal, path: join(dir, "coord.jsonl"), title: "coord", pid: process.pid }));
    }
    assert.equal(store.unreadProjectHandoffs("coord", "release"), 1);
    assert.deepEqual(store.handoffs.page("coord", "coord").rows.map(row => row.id), [unread.id, read.id, reply.id]);
    assert.equal(store.handoffs.page(next.id, next.id).rows.length, 0);
    assert.equal(store.handoffs.send({ sender: "sender", owner: "sender", project: "release", note: "To the new coordinator" }).recipient, next.id);
  });
});

test("staged rotation cancellation never deletes a replacement that claimed and then released", t => {
  const { store, dir, personal } = coordinatorFixture(t);
  const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
  const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
  assert.ok(store.claim({ ...next, owner: "child", pid: process.pid, launch }));
  store.release(next.id, "child");
  assert.equal(store.cancelCoordinatorRotation(next.id, launch), undefined);
  assert.equal(store.project("release").coordinator, next.id);
});

test("staged rotation cancellation preserves a competing Rex layout lease", t => {
  const { store, dir, personal } = coordinatorFixture(t);
  const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
  const rival = openRegistry({ file: store.file, existing: true });
  try {
    const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
    const layout = rival.work.takeLayout(next.id, process.pid);
    assert.equal(rival.beginOpen(next.id, "rival-ticket"), false);
    assert.equal(store.cancelCoordinatorRotation(next.id, launch), false);
    assert.equal(rival.project("release").coordinator, "coord");
    assert.equal(store.get("coord").parent, null);
    assert.equal(store.get(next.id).parent, "coord");
    assert.equal(rival.beginOpen(next.id, launch, { project: "release", rotation: true }), false);
    assert.throws(() => store.work.takeLayout(next.id, process.pid), /layout change is already in progress/);
    rival.work.releaseLayout(next.id, layout);
    assert.ok(store.beginOpen(next.id, "ordinary-ticket"));
  } finally { rival.close(); }
});

test("a staged rotation cannot promote or delete a candidate that was linked to a task", t => {
  const { store, dir, personal } = coordinatorFixture(t);
  const next = { id: "fresh", cwd: personal, path: join(dir, "fresh.jsonl"), title: "Fresh" };
  const launch = store.stageCoordinatorRotation("release", "coord", "coord", next);
  const task = store.work.saveTask("coord", "coord", { title: "Assign work", outcome: "Record results" });
  store.work.linkChat("coord", "coord", task.id, next.id, task.updated);
  assert.throws(() => store.claim({ ...next, owner: "child", pid: process.pid, launch }), /linked to a task during rotation/);
  assert.equal(store.cancelCoordinatorRotation(next.id, launch), false);
  assert.equal(store.get(next.id).task, task.id);
  assert.equal(store.project("release").coordinator, "coord");
});

test("new coordinator claims respect outstanding launch tickets", t => {
  const { store, personal, register } = coordinatorFixture(t);
  register("replacement", personal);
  store.release("coord", "coord");
  assert.ok(store.beginOpen("coord", "launch-ticket"));
  assert.throws(() => store.claimCoordinator("release", "replacement"), /launch pending/);
  assert.equal(store.project("release").coordinator, "coord");
  store.cancelOpen("coord", "launch-ticket");
  assert.equal(store.claimCoordinator("release", "replacement").created, false);
  store.claim({ id: "coord", owner: "coord", cwd: personal, path: join(personal, "chat.jsonl"), pid: process.pid, title: "Previous" });
  const task = store.work.saveTask("replacement", "replacement", { title: "Assign work", outcome: "Record results" });
  store.work.linkChat("replacement", "replacement", task.id, "coord", task.updated);
  store.release("replacement", "replacement");
  assert.throws(() => store.claimCoordinator("release", "coord"), /assigned to a task/);
  assert.equal(store.project("release").coordinator, "replacement");
  store.detach("coord");
  assert.throws(() => store.claimCoordinator("release", "coord"), /assigned to a task/);
  assert.equal(store.claimCoordinator("next-project", "coord").created, true);
  assert.equal(store.get("coord").task, null);
});

test("registry task writes and reorders export the digest without UI calls", t => {
  const { store } = coordinatorFixture(t);
  const path = store.loop.currentMarkdownPath("release");
  const add = title => store.work.saveTask("coord", "coord", { title, outcome: "Checked" });
  const first = add("First card");
  const second = add("Second card");
  assert.match(readFileSync(path, "utf8"), /First card[\s\S]*Second card/);
  assert.ok(store.work.reorderTask("coord", "coord", first.id, first.updated, first.rank, 1));
  assert.match(readFileSync(path, "utf8"), /Second card[\s\S]*First card/);
  const edited = store.work.saveTask("coord", "coord", { id: second.id, title: "Edited card" });
  assert.match(readFileSync(path, "utf8"), /Edited card[\s\S]*First card/);
  const snapshot = store.loop.currentMarkdownSnapshot("release");
  assert.equal(snapshot.content, readFileSync(path, "utf8"));
  store.work.saveTask("coord", "coord", { id: edited.id, title: edited.title });
  assert.equal(store.loop.currentMarkdownSnapshot("release"), snapshot, "unchanged cards do not rewrite the digest");
  const peer = openRegistry({ file: store.file, existing: true });
  try { peer.work.saveTask("coord", "coord", { id: second.id, title: "Peer card" }); }
  finally { peer.close(); }
  assert.match(readFileSync(path, "utf8"), /Peer card/);
  assert.equal(store.loop.currentMarkdownSnapshot("release"), undefined);
});

test("digest exports rendered content without claiming an unwritable destination was saved", t => {
  const { store } = coordinatorFixture(t);
  const path = store.loop.currentMarkdownPath("release");
  mkdirSync(path, { recursive: true }); // A directory at the destination forces atomic rename to fail.
  const task = store.work.saveTask("coord", "coord", { title: "Still on the board", outcome: "Task survives" });
  const exportResult = store.loop.syncCurrentMarkdown("release");
  assert.equal(exportResult.saved, false);
  assert.match(exportResult.content, /Still on the board/);
  assert.equal(store.loop.currentMarkdownSnapshot("release").content, exportResult.content);
  assert.equal(store.loop.currentMarkdownSnapshot("release").path, undefined, "do not claim an unsaved file");
  assert.equal(store.loop.currentMarkdownSnapshot("other-project"), undefined);
  assert.equal(store.work.task(task.id, "release").title, "Still on the board");
});
