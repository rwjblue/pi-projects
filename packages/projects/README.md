# Pi Projects

**Build and track software with Pi.**

Give Pi a goal, turn it into a plan and tasks, and keep the decisions and
test results with the work—not buried in a chat. A local `/projects` board
keeps a feature, migration, or release together across conversations.

## Install

Requires [Pi](https://pi.dev/) 1.7+ and Node.js 22.19+. The board works on
macOS, Linux, and Windows without Rex or Leaf.

```sh
pi install npm:@rwjblue/pi-projects
```

Install only Projects: the matching worker runtime comes with it. If you're
replacing a local-path install, remove that package entry first so Pi
doesn't load Projects twice. If your board uses the older PRD1 format,
follow the [offline upgrade instructions](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/storage.md#upgrade-an-existing-registry)
before opening it with the new version.

## Create your first project

Start Pi in the checkout you want to work in, with session saving enabled.
Run these commands in Pi, one at a time:

```text
/projects new csv-export
/projects task Build CSV export
/projects
```

The first command opens a fresh saved chat called the **coordinator**. It
owns the project's task list and Library. The second adds a Planned card.
Press **Enter** on the card to read it. No model prompt or worker is needed.

Already working in a saved chat? Use `/projects create csv-export` there
instead of `/projects new csv-export` to make that chat the coordinator.

## Go from a goal to tested code

With a model configured in Pi, ask the coordinator to plan a CSV export
for search results, track implementation and tests, and save the draft
before changing code. Review and accept the exact draft revision in
Library, then ask Pi to build it, run the tests, and record what passed
on the task cards.

[Watch the feature walkthrough](https://github.com/rwjblue/pi-projects#from-a-goal-to-tested-code)
or [follow it in your own checkout](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/board.md#build-a-feature).

## See which chat needs you

Use Pi's `/resume` to switch to another saved chat (a blank chat without a
saved transcript won't join). Run `/projects join csv-export`, then
`/projects needs Should the export include hidden columns?` Open `/projects`.
The question appears under **Blocked** in the **Workers** tab. Press
**Enter** to read it. From a different chat, **o** can resume the saved
transcript or focus its Rex tab.

Close the board and run `/projects coordinator csv-export` to get back
to the project's main chat. If it's already open in another ordinary
terminal, switch to that terminal instead.

The ordinary Workers tab shows project chats and task blockers, not every
Pi session on your machine. Joining a project doesn't switch the chat's
checkout. Opening the board doesn't prompt anyone or start a worker.

## Try without changing your setup

In a macOS or Linux terminal, use a temporary Pi profile and board.
This downloads the package. The project and card commands above need no
credentials, so you can ignore Pi's “No models available” warning. Copy the
printed path if you want to remove the trial directory after quitting Pi.

```sh
(
  trial=$(mktemp -d) || exit 1
  cd "$trial" || exit 1
  printf 'Trial files: %s\n' "$trial"
  export PI_CODING_AGENT_DIR="$trial/pi" PI_PROJECTS_DIR="$trial/projects"
  export PI_CODING_AGENT_SESSION_DIR="$trial/sessions"
  unset REX_BLOCK REX_SERVER PI_PROJECTS_LAUNCH
  pi install npm:@rwjblue/pi-projects && pi --offline
)
```

On Windows, set `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, and
`PI_PROJECTS_DIR` to separate fresh absolute paths under your temp directory
before installing and starting Pi.

## Where to go next

- [Pick up where you left off: see the blocker walkthrough](https://github.com/rwjblue/pi-projects#pick-up-where-you-left-off).
- [Use Tasks, Library, and Workers](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/board.md).
- [Send a handoff to another project](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/handoffs.md).
- [Use Rex and Leaf](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/rex.md).
- [Delegate execution with a separate worker assignment](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/workers.md) (macOS/Linux).
- [Back up, upgrade, or recover your board](https://github.com/rwjblue/pi-projects/blob/main/packages/projects/guides/storage.md).
