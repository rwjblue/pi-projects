# How the Coordinator Loop Works

Pi Projects separates **durable project identity and state** from **disposable
Pi chat transcripts**, so you get full interactive Pi (TUI, streaming, OAuth,
skills, `AGENTS.md`, Leaf, Rex) without losing state when a chat compacts or
rotates.

## Four decoupled pieces

| Piece | Owns | Lives in |
| --- | --- | --- |
| **Coordinator chat** | Talking to you, distilling requests, triaging PRs, dispatching workers | Any ordinary Pi TUI session (disposable via `/projects rotate`) |
| **Project board + `current.md`** | Tasks, immutable Library revisions, autonomy profile, active runs, parked ideas, compact digest | Local SQLite (`durable-board.sqlite`) + `projects/<slug>/current.md` |
| **Execution (`pi-subagents` + `with-lock`)** | Isolated worker runs in colocated `jj` workspaces + OS `flock` serialization for shared tools | Detached subagent runs + local lock files |
| **External wakes (`agent-pr-alerts` + Leaf)** | GitHub CI/review/comment wakes + interactive plan/diff review | `agent-pr-alerts` daemon (`--consumer project:<slug>`) + `leaf` |

## What happens when a chat attaches to a project

Attaching a saved Pi chat to `<slug>` (`/projects new <slug>`,
`/projects attach <slug>`, or starting Pi with `PI_PROJECT_SLUG=<slug>`) wires
four things automatically:

1. **Coordinator tools unlock.** Pi activates `project_overview`,
   `project_task`, `project_park`, `project_delegation`, `project_profile`,
   `project_digest`, `project_library`, and `project_publish`, and injects a
   live coordinator playbook containing the project's effective autonomy
   profile, repo ceiling, `current.md` path, and PR alerts consumer.
2. **Auto-rendered `current.md`.** Every task, run, parked-idea, or profile
   mutation atomically rewrites `<registryDir>/projects/<slug>/current.md`
   (bounded to ~4,800 chars: active/blocked tasks, active runs with short IDs
   and task labels, planned queue, parked ideas, and recent completions).
3. **<50ms bounded compaction bridge.** Projects registers a live handoff
   provider on `Symbol.for("pi.bounded-compaction.handoff.v1")` (and passes
   `PI_COMPACTION_HANDOFF_FILE` when opening Rex tabs). When a bounded
   compaction hook runs, it compacts straight from `current.md` in <50ms with
   zero LLM tokens. Keep 3–5 upcoming items as `planned` tasks so `current.md`
   always preserves your queue across cuts.
4. **Project-scoped PR alerts bridge.** Projects calls
   `Symbol.for("pi.agent-pr-alerts.bridge.v1")` (and sets
   `Symbol.for("pi.agent-pr-alerts.consumer.v1")`) to bind `agent-pr-alerts` to
   **`project:<slug>`** instead of `pi:<sessionId>`. When you run
   `/projects rotate`, the fresh coordinator immediately inherits every open PR
   watch and unread delivery.

## What stays separate

- **No hosted service or sync.** Everything is local SQLite + Markdown.
- **Accepting plans is explicit.** Saving a draft with `project_library` or
  `project_publish` never accepts it—you review and accept the exact revision
  in `/projects` (or Leaf).
- **Handoffs are passive across projects.** Messages sent with `/projects send`
  or `project_handoff` arrive on the recipient's next human turn; they never
  wake an idle project on their own.
- **Retired standalone REPL.** The old `pi-projects launch` bare REPL host is
  retired. Use ordinary Pi chats attached to Projects with `pi-subagents`
  instead.
