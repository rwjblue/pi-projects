# Storage and recovery

Projects has no hosted service or synchronization. There are two kinds of
local records, and they are not inputs to one another.

## Ordinary project registry

| System | Default path |
| --- | --- |
| macOS and Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/pi-projects-durable/durable-board.sqlite` |
| Windows | `%LOCALAPPDATA%\pi-projects-durable\durable-board.sqlite` |

Set `PI_PROJECTS_DIR` to an absolute, private local directory to select a
different board. Use the same directory for all its Pi processes and
dashboards. The registry holds project and chat links, task records, reports,
library notes, Rex home IDs, and handoffs. It stores paths to Pi transcripts,
not the transcripts themselves.

Stop Pi and the dashboard before backing up this database and any SQLite
sidecars. Back up the linked Pi transcripts separately. Keep your copies
private; don't use a shared or synced folder for the live files. Restore
transcripts to their saved paths and use the same registry when reopening a
project. If a transcript is missing, Projects won't create a replacement.

- **Resume:** Run `pi '/project coordinator release'` or the same
  `/project coordinator release` command in Pi. In Rex it focuses or restores
  the saved coordinator; outside Rex it switches to the transcript unless it
  is already attached.
- **Archive:** `/project close` keeps work records and histories. View
  `/projects --archived` or run `/project reopen release`.
- **Chat missing:** Confirm that it was started with saving enabled and
  that Pi loaded Projects with the intended registry.

Supported ordinary records are retained when upgrading. Previous worker
rows, old intents, and associated databases stay on disk but are not
executed or included in the ordinary board. Projects refuses unrelated
SQLite formats. Leave a rejected file intact and select a fresh directory.

## Verified launch stores

Each `pi-projects launch --store DIR` creates its own private directory
with an authority ledger, per-worker SQLite files, and a local host socket.
`PI_PROJECTS_DIR` does not select a launch. The ordinary board cannot read
a launch store; use `pi-projects status --store DIR` instead. The
coordinator's conversation is in memory and is not saved to Pi's history.

Treat a backup of a launch as an archive, not a runnable session. After
host loss, use [cleanup and reconciliation](workers.md#close-or-recover)
on the local store. Old authority is never implicitly restored, and
restoring files cannot undo a tool effect or model send.

## Uninstall

Revoke and reconcile any active launch, then shut down its host. Run
`pi remove npm:@rwjblue/pi-projects`. Uninstalling leaves local registry,
worker, and Pi transcript files in place.
