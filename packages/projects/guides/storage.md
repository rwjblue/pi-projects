# Storage and recovery

Projects has no hosted service or synchronization. All project state lives in a
local SQLite registry and sibling per-project `current.md` digest files.

## Ordinary project registry

| System | Default path |
| --- | --- |
| macOS and Linux | `${XDG_STATE_HOME:-$HOME/.local/state}/pi-projects-durable/durable-board.sqlite` |
| Windows | `%LOCALAPPDATA%\pi-projects-durable\durable-board.sqlite` |

Set `PI_PROJECTS_DIR` to an absolute, private local directory. Use the same
location for this board's Pi processes. Opening `/projects` reads existing
records without initializing the registry. Explicit creation starts a new one.
Keep live state outside a repo, shared drive, or sync folder.

SQLite holds task IDs, order, history, handoffs, saved chat links, Library
revisions, autonomy settings (`project_settings`), delegated run records
(`project_runs`), and parked ideas (`project_parked`). Existing PRD2 registries
add the three coordinator-loop tables automatically on first write—no offline
upgrade is required.

Sibling directories under `<registryDir>`:

- `projects/<slug>/current.md` — atomically rendered digest (~4,800 chars max)
  updated on every mutation; used by bounded compaction (<50ms fast-path) and
  `pi-projects digest [slug]`. Safe to regenerate at any time from SQLite.
- `documents/` — private Leaf viewer copies; can be removed when no panes use
  them and are not required for backup.

Pi transcript paths are stored in the registry; the transcripts themselves are
separate. If a transcript is gone, Projects will not create a replacement.

- **Resume:** `/projects coordinator release` from a blank Pi or a project chat,
  or `/projects attach release` to claim coordination from a new saved chat when
  no previous coordinator is live.
- **Rotate:** `/projects rotate` hands project ownership to a fresh saved chat
  while keeping the old transcript intact.
- **Archive:** `/projects close` keeps saved records; `/projects --archived`
  browses them. Use `/projects reopen release` before editing or resuming.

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

### Replaced and retired commands

- Before upgrading, replace `/project` with `/projects` in saved commands and
  macros. Pi may treat unknown commands as prompts, so don’t use old shortcuts
  for private text.
- Use `/projects` in Pi in place of the old sidebar (`--watch` or `--web`) and
  `/projects library` for saved files.
- `pi-projects digest [<slug>]` prints rendered `current.md` briefings in any
  shell; `pi-projects --json` and single-shot terminal inspection remain
  available.
- `pi-projects launch` (the standalone bare REPL host) is retired in favor of
  ordinary Pi chats attached to Projects with `pi-subagents`.

## Legacy verified launch stores (retired)

Older versions created standalone launch directories with `pi-projects launch --store DIR`.
New launches are retired; treat existing launch directories as archives.
`pi-projects status --store DIR`, `pi-projects cleanup --store DIR`, and
`/projects workers --store DIR` remain available for inspecting or cleaning up
archived stores.

## Uninstall

Run `pi remove npm:@rwjblue/pi-projects`. This leaves your project registry,
rendered `current.md` files, and Pi transcripts in place.
