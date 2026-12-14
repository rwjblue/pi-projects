# Changelog

Notable changes are grouped according to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Removed

- The deprecated `/project` alias is gone. Update saved commands and macros to
  use `/projects` before upgrading. Pi may treat unknown commands as prompts.
  Projects subcommands are unchanged.
  ([#15](https://github.com/rwjblue/pi-projects/pull/15))

## [0.3.1] - 2026-12-07

### Added

- See settled worker reports automatically in an open launch coordinator.
  If you close it, it can't be resumed; use `pi-projects status --store DIR`
  to check results and any pending blockers.
  ([#8](https://github.com/rwjblue/pi-projects/pull/8), [#9](https://github.com/rwjblue/pi-projects/pull/9))

### Changed

- Open Tasks, Library, and Workers from one `/projects` screen. Prioritize
  cards with stable IDs, review saved file revisions, and read Markdown or
  static HTML in Leaf without running a dashboard. For an existing ordinary
  registry, stop all old Projects sessions and sidecars, then follow the
  [offline upgrade and backup steps](https://github.com/rwjblue/pi-projects/blob/v0.3.1/packages/projects/guides/storage.md#upgrade-an-existing-registry).
  `/project` remains a deprecated alias.
  ([#11](https://github.com/rwjblue/pi-projects/pull/11))

- If you run workers from an ordinary project chat today, start a coordinator
  with `pi-projects launch` instead. Choose Local tools for edits and shell
  commands or Inspect for read-only work; workers no longer ask for routine
  approvals. Previous worker histories stay on disk and aren't imported.
  ([#9](https://github.com/rwjblue/pi-projects/pull/9))

The `v0.3.0` tag did not publish. This is the first npm release after `0.2.0`.

## [0.2.0] - 2026-12-06

### Added

- Get type checking and editor completions when importing the worker's
  registry, work records, or host protocol into TypeScript tools.
  ([#6](https://github.com/rwjblue/pi-projects/pull/6))

## [0.1.1] - 2026-12-06

### Added

- Check what changed before upgrading in the GitHub release notes, or in
  `CHANGELOG.md` shipped with the Projects npm package. The worker still
  installs automatically; no separate upgrade or migration is needed. ([#3](https://github.com/rwjblue/pi-projects/pull/3))

## [0.1.0] - 2026-12-06

### Added

- Open `/projects` to see tasks, blockers, decisions, and worker updates without
  opening every conversation. ([#1](https://github.com/rwjblue/pi-projects/pull/1))
- Let a coordinator delegate work to local Durable workers. You can reconnect
  to a running worker without interrupting it or sending a new prompt. ([#1](https://github.com/rwjblue/pi-projects/pull/1))
- Install just Projects; npm installs the matching worker automatically.
  Opening the board to check status doesn't start the worker host. ([#1](https://github.com/rwjblue/pi-projects/pull/1))
- Use the board and manual chats on Windows. To delegate to local workers, run
  Pi on macOS or Linux. ([#1](https://github.com/rwjblue/pi-projects/pull/1))

[unreleased]: https://github.com/rwjblue/pi-projects/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/rwjblue/pi-projects/compare/v0.2.0...v0.3.1
[0.2.0]: https://github.com/rwjblue/pi-projects/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/rwjblue/pi-projects/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rwjblue/pi-projects/tree/v0.1.0
