# Pi Projects

**Run a durable coordinator loop in ordinary Pi chats.**

Give Pi a goal, turn it into a plan and tasks, delegate implementation through
`pi-subagents`, park side ideas without derailing active work, and rotate to a
fresh chat whenever context gets heavy—without losing your board, PR watches,
or decisions.

[Install and try it](#install-and-try-it) · [Daily workflow](#daily-workflow) · [Personal vs. work repos](#personal-vs-work-repos)

## Daily workflow

One ordinary Pi chat acts as a project's **coordinator**. Because it's a real
Pi TUI session, it keeps streaming, OAuth, skills, `AGENTS.md`, `pi-subagents`,
Leaf, and Rex—while Projects stores the durable state outside the transcript.

1. **Start or attach a coordinator.** Run `/projects new my-project` (or open a
   Rex tab with `PI_PROJECT_SLUG=my-project pi`, or `/projects attach my-project`
   in an existing saved chat).
2. **Talk naturally; distill onto the board.** Ask Pi to plan a feature, save a
   design draft in Library for review in Leaf, and track active + planned work
   as task cards (`project_task`). Mention a tangent or voice-dump idea? Park it
   with `/projects park <idea>` (or `project_park`) so it doesn't pollute the
   active lane.
3. **Delegate with scoped authority.** Set an autonomy profile
   (`/projects profile work-pr` or `/projects profile personal-autoland`). The
   coordinator generates scoped briefs (`project_delegation`) for `pi-subagents`
   with lane timeouts and `with-lock` serialization, and records active runs and
   PR URLs on the board.
4. **Stay alive across compactions and rotations.** Every mutation refreshes a
   compact `current.md` digest (~30 lines). With bounded compaction, cuts read
   `current.md` in <50ms. With [`agent-pr-alerts`](https://github.com/rwjblue/agent-pr-alerts),
   PR watches bind to `project:<slug>`, so `/projects rotate` opens a clean chat
   tab without dropping a single watch or task.
5. **Check in from anywhere.** Open `/projects` in Pi, run `/projects digest`,
   or run `pi-projects digest [slug]` from any terminal for a morning briefing.

![Pi Projects task board for a CSV export feature, with separate cards for implementation and tests](.github/media/projects/csv-export-tasks.webp)

[**Watch the 16-second feature walkthrough (GIF)**](.github/media/projects/csv-export-flow.gif) ·
[Follow the CSV export walkthrough](packages/projects/guides/board.md#build-a-feature)

## Install and try it

Requires [Pi](https://pi.dev/) 1.7+ and Node.js 22.19+. The board works on
macOS, Linux, and Windows; Rex, Leaf, `pi-subagents`, and `agent-pr-alerts` are
optional and integrate automatically when installed.

```sh
pi install npm:@rwjblue/pi-projects
```

Start Pi in the checkout you want to work in and run:

```text
/projects new csv-export
/projects task Build CSV export
/projects
```

Press **Enter** on a card to see its details. Already have a saved chat you want
to turn into a project coordinator? Run `/projects attach csv-export` (or
`/projects create csv-export`) there instead of `/projects new`.

[Try with a disposable profile](packages/projects/README.md#try-without-changing-your-setup)
· [Upgrade an older PRD1 board](packages/projects/guides/storage.md#upgrade-an-existing-registry)

## Personal vs. work repos

Every project starts on **`work-pr`** (safe default) and respects a **repo-level
ceiling** read from `AGENTS.local.md` → `CLAUDE.local.md` → `AGENTS.md`:

| Profile | Commits & PRs | Merging | Typical use |
| --- | --- | --- | --- |
| `research-only` | Read/draft only | Never | Audits and exploration |
| `work-pr` *(default)* | Single-commit **draft** PRs; autonomous CI & bot-review fixes | **Never auto-lands** (human review + explicit merge) | Work repos & upstream OSS |
| `personal-autoland` | Auto commits, ready PRs, autonomous CI & Codex fixes | Auto squash-merge once CI + exact-head review are green | Personal repos with `commit-message-default: auto` |
| `personal-direct` | Direct verified commits to trunk | Direct push | Generated repos / explicit personal config |

Set `pi-autonomy-ceiling: work-pr` in a repo's `AGENTS.local.md` or `AGENTS.md`
(or omit `commit-message-default: auto`) to guarantee a work or upstream repo
can never be flipped to `personal-autoland`, even accidentally. Releases,
tagging, and email delivery remain human-gated under every profile.

## Pick up where you left off

Open `/projects` (or run `pi-projects digest` in a terminal) to see what's
in-flight, what's blocked (such as a 1Password signing pause), what landed, and
which parked ideas are waiting for triage—without rereading old transcripts.

[**Watch the 13-second blocker walkthrough (GIF)**](.github/media/projects/terminal-flow.gif):
read the [rollout question](.github/media/projects/terminal-workers.webp),
follow it to the [blocked task](.github/media/projects/terminal-tasks.webp),
and find the [accepted checklist](.github/media/projects/terminal-library.webp).

## Guides

| I want to… | Read |
| --- | --- |
| Understand the coordinator loop, `current.md`, and tool bridges | [How the coordinator loop works](packages/projects/guides/how-it-works.md) |
| Set autonomy profiles, delegate with `pi-subagents`, park ideas, and rotate chats | [Delegation, autonomy, and rotation](packages/projects/guides/workers.md) |
| Use the `/projects` TUI (Tasks, Library, Workers) and keyboard shortcuts | [Use the Projects board](packages/projects/guides/board.md) |
| Send a message to another project without interrupting its chat | [Send a handoff](packages/projects/guides/handoffs.md) |
| Run project tabs in Rex and review Library drafts in Leaf | [Use Rex and Leaf](packages/projects/guides/rex.md) |
| Back up, upgrade from PRD1, or inspect local files | [Storage and recovery](packages/projects/guides/storage.md) |

[Changelog](packages/projects/CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md) · [Releasing](RELEASE.md)
