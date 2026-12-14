# Pi Projects

**A durable multi-project coordinator board, standalone Rust CLI, unified stdio MCP server, and thin Pi adapter.**

Give an agent a goal, turn it into a plan and tasks, delegate implementation to
isolated workers with repository-clamped autonomy ceilings, park side ideas
without derailing active work, and rotate or switch hosts (Pi, Codex, Claude
Code, Claude Desktop, ChatGPT Desktop, Antigravity) while sharing one local
SQLite board (`durable-board.sqlite`) and auto-rendered `current.md` digest.

[Install & host setup](#install--host-setup) · [Daily workflow](#daily-workflow) · [Personal vs. work repos](#personal-vs-work-repos)

## Install & host setup

### 1. Standalone `projects` CLI (macOS arm64 & Linux x64)

Install the single Rust binary from GitHub Releases with [`mise`](https://mise.jdx.dev/):

```sh
mise use -g github:rwjblue/pi-projects
projects --version
```

Or build from source with Rust 1.100+:

```sh
cargo install --path . --bin projects
```

### 2. Pi (native TUI + dynamic prompt/tools + Rex/Leaf + PR alerts bridge)

Requires the `projects` binary on `PATH` (or `PROJECTS_BIN=/abs/path/to/projects`),
[Pi](https://pi.dev/) 1.7+, and Node.js 22.19+:

```sh
pi install npm:@rwjblue/pi-projects
```

Start Pi in any checkout and run `/projects new csv-export`, `/projects task Build CSV export`, and `/projects`.

### 3. Codex, Claude Code, and Antigravity (CLI + version-matched skill or MCP)

Install the tiny discoverable `SKILL.md` stub into `~/.agents/skills/projects/SKILL.md`
(and `~/.claude/skills/projects/SKILL.md` when `~/.claude` exists):

```sh
projects skill install
```

Agents automatically read the exact version-matched operational guide via
`projects skill show`, or connect over stdio MCP (`projects mcp`, or
`projects mcp --read-only` for read-only inspection).

Example Claude Code / Codex MCP entry:

```json
{
  "mcpServers": {
    "projects": {
      "command": "projects",
      "args": ["mcp"]
    }
  }
}
```

### 4. Claude Desktop & ChatGPT Desktop (stdio MCP + `current.md` resources)

Add `projects mcp` to your desktop app's MCP configuration (`claude_desktop_config.json`
or ChatGPT Desktop MCP settings). Use `["mcp", "--read-only"]` when you want
safe read-only dashboard access without write tools:

```json
{
  "mcpServers": {
    "projects": {
      "command": "/abs/path/to/projects",
      "args": ["mcp"]
    }
  }
}
```

The MCP server exposes tools (`project_list`, `project_overview`,
`project_digest`, `project_profile`, `project_delegation`, `project_library`,
`project_task`, `project_park`) and read-only resources (`projects://projects`
and `projects://{slug}/current.md`), with zero filesystem side effects on
discovery.

## Daily workflow

1. **Start or attach a project.** In Pi, run `/projects new my-project` (or
   `/projects attach my-project` in an existing saved chat). From any shell or
   non-Pi host, run `projects project new my-project` or call `project_list`
   via MCP.
2. **Track active + planned work and park tangents.** Keep 3–5 upcoming items
   as `planned` tasks (`project_task` / `projects task add`) so `current.md`
   preserves your queue across rotations. Park side thoughts with
   `/projects park <idea>` or `project_park`.
3. **Delegate with repository-clamped authority.** Prepare every worker brief
   with `project_delegation` (`action: "brief"`) or `projects run brief`.
   Briefs enforce the repo autonomy ceiling, set lane timeouts (`fast`: 15m,
   `heavy`: 45m), include anti-churn rules (official checks only, 2-round review
   cap), and surface `churnWarning` once a task reaches 2 recorded runs.
4. **Stay alive across compactions and rotations.** Every board mutation
   refreshes `<state>/projects/<slug>/current.md` (~30 lines). In Pi,
   `/projects rotate` opens a clean replacement coordinator while preserving
   tasks, Library revisions, `current.md`, and `project:<slug>` PR alert
   routing.
5. **Check in from anywhere.** Open `/projects` in Pi, run `projects digest <slug>`
   in a terminal, or read `projects://<slug>/current.md` from any MCP client.

![Pi Projects task board for a CSV export feature, with separate cards for implementation and tests](.github/media/projects/csv-export-tasks.webp)

[**Watch the 16-second feature walkthrough (GIF)**](.github/media/projects/csv-export-flow.gif) ·
[Follow the CSV export walkthrough](packages/projects/guides/board.md#build-a-feature)

## Personal vs. work repos

Every project starts on **`work-pr`** (safe default) and respects a **repo-level
ceiling** read from `AGENTS.local.md` → `CLAUDE.local.md` → `AGENTS.md` (with
primary-checkout enforcement across linked Git worktrees and `jj` workspaces):

| Profile | Commits & PRs | Merging | Typical use |
| --- | --- | --- | --- |
| `research-only` | Read/draft only | Never | Audits and exploration |
| `work-pr` *(default)* | Single-commit **draft** PRs; autonomous CI & bot-review fixes | **Never auto-lands** (human review + explicit merge) | Work repos & upstream OSS |
| `personal-autoland` | Auto commits, ready PRs, autonomous CI & review fixes | Auto squash-merge once CI + exact-head review are green | Personal repos opting in via `pi-autonomy-ceiling: personal-autoland` |
| `personal-direct` | Direct verified commits to trunk | Direct push | Generated repos / explicit personal config |

Recommended setup across machines:
- **Work & upstream repos:** leave the default `work-pr` ceiling in place (or
  explicitly pin `pi-autonomy-ceiling: work-pr` in `AGENTS.local.md`). Even if
  a project requests `personal-autoland`, the CLI and MCP server clamp
  `effective` down to `work-pr`.
- **Personal repos:** add `pi-autonomy-ceiling: personal-autoland` to the repo's
  `AGENTS.md` or `AGENTS.local.md` when you want authorized PRs to auto-merge
  after green CI and clean review.
- **Always human-gated:** release tags, npm/crates/GitHub Releases, Fastmail
  sending, and external upstream PRs remain human-gated under every profile.

## Pick up where you left off

Open `/projects` (or run `projects digest <slug>` / `pi-projects digest` in a
terminal) to see what's in-flight, what's blocked (such as a 1Password signing
pause), what landed, and which parked ideas are waiting for triage—without
rereading old transcripts.

[**Watch the 13-second blocker walkthrough (GIF)**](.github/media/projects/terminal-flow.gif):
read the [rollout question](.github/media/projects/terminal-workers.webp),
follow it to the [blocked task](.github/media/projects/terminal-tasks.webp),
and find the [accepted checklist](.github/media/projects/terminal-library.webp).

## Guides

| I want to… | Read |
| --- | --- |
| Read the version-matched agent guide (same text printed by `projects skill show`) | [Agent Guide](docs/agent-guide.md) |
| Understand the coordinator loop, `current.md`, and tool bridges | [How the coordinator loop works](packages/projects/guides/how-it-works.md) |
| Set autonomy profiles, delegate with `pi-subagents`, park ideas, and rotate chats | [Delegation, autonomy, and rotation](packages/projects/guides/workers.md) |
| Use the `/projects` TUI (Tasks, Library, Workers) and keyboard shortcuts | [Use the Projects board](packages/projects/guides/board.md) |
| Send a message to another project without interrupting its chat | [Send a handoff](packages/projects/guides/handoffs.md) |
| Run project tabs in Rex and review Library drafts in Leaf | [Use Rex and Leaf](packages/projects/guides/rex.md) |
| Back up, upgrade from PRD1, or inspect local files | [Storage and recovery](packages/projects/guides/storage.md) |

[Changelog](packages/projects/CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md) · [Releasing](RELEASE.md)
