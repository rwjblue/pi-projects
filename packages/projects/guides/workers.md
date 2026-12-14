# Delegation, Autonomy Profiles, and Rotation

Pi Projects delegates work directly from an ordinary attached coordinator chat
using `pi-subagents` and `with-lock`, bounded by an explicit **autonomy
profile** and a **repo-level ceiling**.

## 1. Choose an autonomy profile (Personal vs. Work)

Every project defaults to **`work-pr`**—safe for employer and upstream OSS
repositories—until you explicitly change it with `/projects profile <level>` or
`project_profile`:

| Profile | Commits & PRs | CI & Bot Reviews | Merging / Landing |
| --- | --- | --- | --- |
| `research-only` | No commits or PRs | N/A | Never |
| `work-pr` *(default)* | Single-commit **draft** PRs | Autonomously fix CI + bot review findings | **Never auto-lands.** Stop at green PR for human review + explicit merge. |
| `personal-autoland` | Auto commits, **ready** PRs | Autonomously fix CI + Codex findings | Auto squash-merge once CI + exact-head review are green. |
| `personal-direct` | Direct commits to trunk | Run local checks before push | Direct push to `main` (generated repos / authorized personal config). |

Tagging/publishing releases, Fastmail delivery, live registry migrations, and
external upstream PRs remain human-gated under **every** profile.

### Repo-level ceilings (why work repos stay safe)

Projects resolves a hard ceiling by walking up from the project's `repoCwd` to
the `.jj` / `.git` root and checking `AGENTS.local.md` → `CLAUDE.local.md` →
`AGENTS.md`:

1. If any file declares `pi-autonomy-ceiling: <profile>` (or
   `autonomy-ceiling: <profile>`), that is the maximum allowed profile.
2. Otherwise, if a file declares `commit-message-default: auto`, the ceiling is
   `personal-autoland`.
3. Otherwise, the ceiling is **`work-pr`**.

If you run `/projects profile personal-autoland` inside a work repo whose
ceiling is `work-pr`, Projects saves your request but **clamps the effective
profile to `work-pr`** and warns you.

```markdown
<!-- In a work or upstream repo's AGENTS.local.md -->
pi-autonomy-ceiling: work-pr
```

```markdown
<!-- In a generated personal repo's AGENTS.md -->
pi-autonomy-ceiling: personal-direct
```

## 2. Delegate workers with `project_delegation` + `pi-subagents`

When the coordinator dispatches a worker via `pi-subagents`:

1. **Generate the authority preamble** with
   `project_delegation({ action: "brief", lane: "fast" | "heavy", lockName?: "..." })`:
   - `fast` lane: 20-minute timeout preset (routine PRs, TS migrations, small fixes).
   - `heavy` lane: 90-minute timeout preset (Ghidra probes, heavy test suites).
   - Injects the exact authority rules for the effective autonomy profile so
     workers don't pause unnecessarily on routine commits/PRs—and never
     overstep `work-pr`.
   - Includes `with-lock <name> -- <cmd>` instructions for shared local
     resources (such as `with-lock ghidra -- ...` or
     `with-lock repo-check:my-repo -- mise run check`), eliminating manual
     coordinator mutex round-trips.
2. **Record the run on the board** with
   `project_delegation({ action: "record", runId, task, lane, workspace, prUrl, status, note })`.
   Task UUIDs automatically normalize to their short board labels (`FD-9`,
   `FT-18`), and `current.md` updates immediately.
3. **Keep a planned backlog.** Maintain 3–5 upcoming items in `project_task`
   with `status: "planned"` so `current.md` preserves the queue across
   fast-path compactions.

## 3. Park side ideas without derailing active lanes

When you drop a tangent, voice-dump note, or follow-up thought mid-stream:

- From chat: `/projects park Check 60m SWR scan later` (or `/projects park` to
  list open parked ideas).
- From the model: `project_park({ title, note })`,
  `project_park({ action: "list" })`, or
  `project_park({ action: "update", id, status: "promoted" | "dismissed" })`.

Parked items appear in `## Parked Ideas (Inbox)` inside `current.md` until you
promote or dismiss them.

## 4. Check status and morning briefings

- **Inside Pi:** `/projects` (full TUI) or `/projects digest` (refreshes and
  prints `current.md`).
- **From any terminal:**

```sh
pi-projects digest            # all active projects
pi-projects digest ft891-dsp  # one project
```

## 5. GitHub PR alerts and green-CI timing

While attached to `<slug>`, `agent-pr-alerts` automatically binds to consumer
**`project:<slug>`**:

- Call `agent_pr_inbox({})` (no arguments) to list unread deliveries, then
  `agent_pr_ack({ all: true })` (or `delivery_ids`) once handled.
- Use `agent_pr_unwatch({ target })` to clean up finished landing-commit
  watches so they stop polling GitHub.
- `agent-pr-alerts` wakes on failures, recoveries, reviews, and comments—not on
  initial `pending → green` CI. When waiting only for initial green CI on an
  already-reviewed PR, schedule a short check (`gh pr checks`) instead of
  waiting passively.

## 6. Rotate to a fresh coordinator chat

When a long-lived coordinator chat gets cluttered or approaches high context:

```text
/projects rotate
```

Projects writes a fresh `current.md`, creates a new saved Pi session, atomically
moves `projects.coordinator` to it, and opens it in Rex (or switches to it
outside Rex) with `PI_PROJECT_SLUG=<slug>` and `PI_COMPACTION_HANDOFF_FILE`
already set. All tasks, Library revisions, parked ideas, active run records,
and `project:<slug>` PR watches carry over cleanly.

## 7. Unattended 1Password signing lockouts

If SSH/1Password commit signing expires overnight or while you're on iPad:

- Workers and coordinators stop retrying signing/pushing immediately and mark
  the affected task/run `blocked` (`signing-required`) without pushing unsigned
  commits.
- If non-overlapping local work remains, the coordinator may queue up to 3–5
  validated local working copies, then pause cleanly with a summary table.
- Once you unlock 1Password, tell the coordinator signing is restored to sign,
  push, and land the queued work.

## Retired `pi-projects launch`

The standalone `pi-projects launch` bare REPL host is retired. Running
`pi-projects launch` exits with a pointer to `/projects new <slug>` /
`/projects attach <slug>`. If you still have an archived store from an older
version, `pi-projects status --store <dir>` and `pi-projects cleanup --store <dir>`
remain available for offline inspection and cleanup.
