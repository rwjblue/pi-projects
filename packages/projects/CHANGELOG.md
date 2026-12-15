# Changelog

Notable changes are grouped according to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-15

### Added

- Manage the same local board from the standalone `projects` CLI, Pi, or
  any stdio MCP client. Run `projects skill show` for the version-matched
  guide or `projects mcp --read-only` to inspect boards without changing them.
  Download the CLI for macOS arm64 or Linux x64 from GitHub Releases.
  ([#24](https://github.com/rwjblue/projects/pull/24), [#25](https://github.com/rwjblue/projects/pull/25), [#27](https://github.com/rwjblue/projects/pull/27))

- Attach or rotate a coordinator from an ordinary Pi chat with `/projects`.
  Set a project autonomy profile, park and page through side ideas, and inspect
  or resume from a bounded `current.md` digest. The digest flags omitted items,
  and compaction keeps the transcript if the saved snapshot is stale. Delegation
  briefs default to a `work-pr` ceiling and require explicit repository policy
  for higher autonomy, including in linked worktrees. Settle tracked runs before rotation; recent PR
  links remain in the digest. The old chat stays coordinator until the fresh
  chat attaches, and Projects warns if unread project handoffs are left behind.
  Verify the project PR alerts inbox so watches can follow the new coordinator,
  and check its inbox for alerts that arrived during the switch.
  ([#21](https://github.com/rwjblue/projects/pull/21))

### Changed

- **Before upgrading `@rwjblue/pi-projects`, install the matching CLI** with
  `mise use -g github:rwjblue/projects@0.4.0` or build it from source. Pi needs
  `projects` on `PATH` or `PROJECTS_BIN` set to its absolute path. The extension
  no longer installs `@rwjblue/pi-projects-worker`. Existing PRD2 boards need
  no offline upgrade. For older boards, follow the
  [PRD1 backup and upgrade steps](https://github.com/rwjblue/projects/blob/v0.4.0/packages/projects/guides/storage.md#upgrade-an-existing-registry).
  ([#26](https://github.com/rwjblue/projects/pull/26), [#28](https://github.com/rwjblue/projects/pull/28))

- Tighten delegated lane timeout presets (`fast`: 15m, `heavy`: 45m), add
  anti-churn rules to worker briefs and the coordinator playbook, and surface
  `attemptCount` and `churnWarning` from `project_delegation` once a task hits
  two recorded runs.
  ([#23](https://github.com/rwjblue/projects/pull/23))

- Ordinary chats keep transcript compaction by default. Set
  `PI_PROJECTS_COMPACTION_SESSION_ID` to the exact saved coordinator session ID
  to opt into replacing its transcript summary with `current.md`. Do not use
  bounded-compaction's separate file fallback for this: it is process-wide
  and can replace the summary after switching chats.
  ([#21](https://github.com/rwjblue/projects/pull/21))

### Removed

- The deprecated `/project` alias is gone. Update saved commands and macros to
  use `/projects` before upgrading. Pi may treat unknown commands as prompts.
  Projects subcommands are unchanged.
  ([#15](https://github.com/rwjblue/projects/pull/15))

- The standalone `pi-projects launch` command is retired. Use
  `/projects attach <slug>` in a saved Pi chat or `/projects new <slug>`
  for a fresh chat, then delegate through `pi-subagents`. ([#21](https://github.com/rwjblue/projects/pull/21))

## [0.3.1] - 2026-12-07

### Added

- See settled worker reports automatically in an open launch coordinator.
  If you close it, it can't be resumed; use `pi-projects status --store DIR`
  to check results and any pending blockers.
  ([#8](https://github.com/rwjblue/projects/pull/8), [#9](https://github.com/rwjblue/projects/pull/9))

### Changed

- Open Tasks, Library, and Workers from one `/projects` screen. Prioritize
  cards with stable IDs, review saved file revisions, and read Markdown or
  static HTML in Leaf without running a dashboard. For an existing ordinary
  registry, stop all old Projects sessions and sidecars, then follow the
  [offline upgrade and backup steps](https://github.com/rwjblue/projects/blob/v0.3.1/packages/projects/guides/storage.md#upgrade-an-existing-registry).
  `/project` remains a deprecated alias.
  ([#11](https://github.com/rwjblue/projects/pull/11))

- If you run workers from an ordinary project chat today, start a coordinator
  with `pi-projects launch` instead. Choose Local tools for edits and shell
  commands or Inspect for read-only work; workers no longer ask for routine
  approvals. Previous worker histories stay on disk and aren't imported.
  ([#9](https://github.com/rwjblue/projects/pull/9))

The `v0.3.0` tag did not publish. This is the first npm release after `0.2.0`.

## [0.2.0] - 2026-12-06

### Added

- Get type checking and editor completions when importing the worker's
  registry, work records, or host protocol into TypeScript tools.
  ([#6](https://github.com/rwjblue/projects/pull/6))

## [0.1.1] - 2026-12-06

### Added

- Check what changed before upgrading in the GitHub release notes, or in
  `CHANGELOG.md` shipped with the Projects npm package. The worker still
  installs automatically; no separate upgrade or migration is needed. ([#3](https://github.com/rwjblue/projects/pull/3))

## [0.1.0] - 2026-12-06

### Added

- Open `/projects` to see tasks, blockers, decisions, and worker updates without
  opening every conversation. ([#1](https://github.com/rwjblue/projects/pull/1))
- Let a coordinator delegate work to local Durable workers. You can reconnect
  to a running worker without interrupting it or sending a new prompt. ([#1](https://github.com/rwjblue/projects/pull/1))
- Install just Projects; npm installs the matching worker automatically.
  Opening the board to check status doesn't start the worker host. ([#1](https://github.com/rwjblue/projects/pull/1))
- Use the board and manual chats on Windows. To delegate to local workers, run
  Pi on macOS or Linux. ([#1](https://github.com/rwjblue/projects/pull/1))

[unreleased]: https://github.com/rwjblue/projects/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/rwjblue/projects/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/rwjblue/projects/compare/v0.2.0...v0.3.1
[0.2.0]: https://github.com/rwjblue/projects/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/rwjblue/projects/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rwjblue/projects/tree/v0.1.0
