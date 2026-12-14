# Pi Projects

**Thin Pi adapter for the standalone Rust `projects` CLI and coordinator board.**

Keep a feature, migration, or multi-PR effort organized across conversations:
one ordinary Pi chat acts as the project's **coordinator**, backed by the
shared Rust `projects` SQLite registry (`durable-board.sqlite`), an
auto-rendered `current.md` digest, per-project autonomy profiles,
`pi-subagents` delegation, and project-scoped GitHub PR alerts.

## Install

Requires the standalone `projects` binary on `PATH` (or `PROJECTS_BIN` set to
its absolute path), [Pi](https://pi.dev/) 1.7+, and Node.js 22.19+. Works on
macOS, Linux, and Windows. Rex, Leaf, `pi-subagents`, and `agent-pr-alerts` are
optional and connect automatically when installed.

```sh
mise use -g github:rwjblue/pi-projects
pi install npm:@rwjblue/pi-projects
```

If you're replacing an older local-path install, remove the old package entry
first so Pi doesn't load Projects twice. If your board uses the older PRD1
format, run `projects upgrade --offline --backup <new-private-sqlite-file>`
first (see [Storage and recovery](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/storage.md#upgrade-an-existing-registry)).

## Quickstart (5 commands)

Start Pi in the checkout you want to work in (with session saving enabled):

```text
/projects new csv-export
/projects profile work-pr
/projects task Build CSV export
/projects park Support TSV later
/projects digest
```

- `/projects new <slug>` opens a fresh saved **coordinator** chat (or use
  `/projects attach <slug>` in an existing saved chat, or start a terminal with
  `PI_PROJECT_SLUG=<slug> pi`).
- `/projects profile <level>` sets the autonomy profile (`research-only`,
  `work-pr` default, `personal-autoland`, or `personal-direct`), clamped by the
  repo's ceiling in `AGENTS.local.md` / `CLAUDE.local.md` / `AGENTS.md`.
- `/projects task <outcome>` adds a Planned task card; `/projects` opens the
  interactive board (**1** Tasks, **2** Library, **3** Workers).
- `/projects park <idea>` captures a side thought in the Parked Ideas inbox
  without derailing active work.
- `/projects digest` refreshes and shows `current.md` (from any terminal, run
  `projects digest <slug>` or `pi-projects digest [slug]`).

When a long-running coordinator chat gets heavy, run **`/projects rotate`** to
open a clean replacement tab attached to the same project—your tasks, Library
revisions, `current.md`, and `project:<slug>` PR watches carry straight over.

## Day-to-day commands

| Command | What it does |
| --- | --- |
| `/projects` | Open the board (Tasks in a coordinator; Workers elsewhere) |
| `/projects new <slug>` | Create a new project and open a fresh coordinator |
| `/projects attach <slug>` | Attach the current saved chat as coordinator for `<slug>` |
| `/projects profile [level]` | Show or set autonomy profile (clamped by repo ceiling) |
| `/projects park [idea]` | List parked ideas or capture a new side idea |
| `/projects digest` | Refresh and display `current.md` |
| `/projects rotate` | Rotate to a fresh coordinator chat while keeping all project state |
| `/projects task <outcome>` | Add a Planned card to the current project |
| `/projects coordinator [slug]` | Focus or resume the project's coordinator |
| `/projects close` / `reopen <slug>` | Archive or restore a project |
| `projects digest <slug>` / `projects mcp` | Terminal briefing or stdio MCP server for Codex, Claude, and other hosts |

## Try without changing your setup

In a macOS or Linux terminal, use a temporary Pi profile and board:

```sh
(
  trial=$(mktemp -d) || exit 1
  cd "$trial" || exit 1
  printf 'Trial files: %s\n' "$trial"
  export PI_CODING_AGENT_DIR="$trial/pi" PI_PROJECTS_DIR="$trial/projects"
  export PI_CODING_AGENT_SESSION_DIR="$trial/sessions"
  unset REX_BLOCK REX_SERVER PI_PROJECTS_LAUNCH PI_PROJECT_SLUG
  pi install npm:@rwjblue/pi-projects && pi --offline
)
```

On Windows, set `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, and
`PI_PROJECTS_DIR` to separate fresh absolute paths under your temp directory
before installing and starting Pi.

## Guides

- [Agent guide (`projects skill show`)](https://github.com/rwjblue/pi-projects/blob/main/docs/agent-guide.md)
- [How the coordinator loop works](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/how-it-works.md)
- [Delegation, autonomy profiles, and rotation](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/workers.md)
- [Use the Projects board (Tasks, Library, Workers)](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/board.md)
- [Send a handoff to another project](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/handoffs.md)
- [Use Rex and Leaf](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/rex.md)
- [Storage, `current.md`, and PRD1 upgrades](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/storage.md)
