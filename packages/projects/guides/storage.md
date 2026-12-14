# Storage and recovery

Projects has no hosted service or synchronization. Ordinary project registries
and verified launch stores are local records and are not inputs to one another.

## Ordinary project registry

| System | Default path |
| --- | --- |
| macOS and Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/pi-projects-durable/durable-board.sqlite` |
| Windows | `%LOCALAPPDATA%\pi-projects-durable\durable-board.sqlite` |

Set `PI_PROJECTS_DIR` to an absolute, private local directory. Use the same
location for this board's Pi processes. Opening `/projects` reads existing
records without initializing the registry. Explicit creation starts a new one.
Keep live state outside a repo, shared drive, or sync folder.

SQLite holds task IDs, order, history, handoffs, saved chat links, and all
Library revisions and metadata. The sibling `documents/` directory holds
private viewer copies; they can be removed when no panes use them and are
not required for backup. Pi transcript paths are stored in the registry;
the transcripts themselves are separate. If a transcript is gone, Projects
will not create a replacement.

- **Resume:** `/projects coordinator release` from a blank Pi or a project chat.
- **Archive:** `/projects close` keeps saved records; `/projects --archived`
  browses them. Use `/projects reopen release` before editing or resuming.
- **Unresolved retired assignment:** The task can't be closed by treating a
  dropped legacy worker from the view as finished. Keep the old evidence for
  reconciliation. Don't resume, re-deliver or import the old assignment into a
  new launch to clear the task. A new task can track independently verified work.

## Upgrade an existing registry

This procedure is for ordinary boards in the old **PRD1** format. New
boards use **PRD2** and don't need this upgrade. If the board tells you an
offline upgrade is required, follow these steps instead of opening it in
another process.

1. **Stop every old Pi process and Projects sidecar that uses this board**,
   including standalone terminal watchers and browser dashboards. Stop and
   reconcile any old worker host using it. The format marker only blocks new
   opens; it cannot evict an already-open old writer. Quit the new Pi as well.
2. Take a private, matching backup of the old board (including any `-wal` and
   `-shm` sidecars), linked Pi transcripts, old worker histories and receipts.
   Keep them together. Restoring one file alone can't undo a tool effect or send.
3. With the new version installed and `PI_PROJECTS_DIR` still pointing at the
   ordinary board, run:

   ```sh
   pi-projects upgrade --offline --backup /private/backups/projects-prd1.sqlite
   ```

   Use a new filename in an existing private directory. This writes a consistent
   SQLite backup and performs one transactional PRD1 → PRD2 upgrade. It keeps
   UUIDs, timestamps, archived records, and dormant associations; imported
   history starts at a snapshot, not invented events. The command never updates
   a managed launch store or unrelated database. Browsing never performs it.
4. Open `/projects` in the new version. If the upgrade failed before commit, the
   original format remains in place. After cutover prefer rolling forward. To
   roll back, stop all writers again, restore the coordinated backup and
   reconcile any IDs or effects exposed since it before writing again. Old
   versions refuse to open PRD2.

If `pi-projects` isn't on your PATH, use `npm exec --package @rwjblue/pi-projects -- pi-projects`
in place of `pi-projects` for the published package.

### Replaced commands

Before upgrading, replace `/project` with `/projects` in saved commands and
macros. Pi may treat unknown commands as prompts, so don't use old shortcuts
for private text.

Use `/projects` in Pi in place of the old sidebar (`--watch` or `--web`) and
`/projects library` for saved files. `pi-projects --json` and single-shot
terminal inspection are still available.

A writable open of a PRD2 registry installs SQLite guards that prevent even
older writers from closing a task or archiving a project with tracked active
runs. Read-only views do not install the guards or change the registry format.

## Existing managed worker stores

The retired `pi-projects launch` command stored its private authority ledger,
per-worker SQLite files, and local socket separately from `PI_PROJECTS_DIR`.
Use `pi-projects status --store DIR` or `/projects workers --store DIR`
to inspect one saved ledger. This doesn't read the worker database or prove a
live run has settled. The coordinator's conversation isn't saved to Pi history.

Treat a launch backup as an archive, not a runnable session. After host loss,
use [cleanup and reconciliation](workers.md#close-or-recover) on that store.
Old authority is never implicitly restored.

## Uninstall

Revoke and reconcile any active launch, then shut down its host. Run
`pi remove npm:@rwjblue/pi-projects`. This leaves your project registry,
worker histories, and Pi transcripts in place.
