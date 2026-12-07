# Pi Projects

**Build and track software with Pi.**

Give Pi a goal, turn it into a plan and tasks, and keep the decisions and
test results with the work—not buried in a chat. Pi Projects gives a feature,
migration, or release its own local workspace, even when it takes more than
one conversation to finish.

[Install and try it](#install-and-try-it) · [See the workflow](#from-a-goal-to-tested-code)

## From a goal to tested code

![Pi Projects task board for a CSV export feature, with separate cards for implementation and tests](.github/media/projects/csv-export-tasks.webp)

[**Watch the 16-second walkthrough (GIF)**](.github/media/projects/csv-export-flow.gif)
captured in Pi with a scripted model and a sample checkout. The verification
comes from a real `node --test` run.

1. **Start with what you want to build.** Ask Pi to plan a CSV export for
   search results. It can save the plan and create implementation and test cards.
2. **Review the plan before building.** Read and accept the exact revision in
   the Library. When you're ready, ask Pi to implement it and run the tests.
3. **Track how you know it's done.** Pi builds the export, runs the tests,
   and records `node --test: 3 passed, 0 failed` on the Done cards in the demo.
   That evidence and the task history stay on the board after the chat closes.

[Follow the CSV export walkthrough](packages/projects/guides/board.md#build-a-feature)

## Install and try it

Requires [Pi](https://pi.dev/) 1.7+ and Node.js 22.19+. The board works on
macOS, Linux, and Windows; you don't need Rex or Leaf.

```sh
pi install npm:@rwjblue/pi-projects
```

Start Pi in the checkout you want to work in. Run these in Pi, one at a time:

```text
/projects new csv-export
/projects task Build CSV export
/projects
```

Press **Enter** on the card to see its details. These steps don't need a
model prompt or start any workers. Already have a saved chat you want to use?
Run `/projects create csv-export` there **instead of** `/projects new csv-export`.

[Try with a disposable profile](packages/projects/README.md#try-without-changing-your-setup)
· [Upgrade an older board](packages/projects/guides/storage.md#upgrade-an-existing-registry)

## Pick up where you left off

Open `/projects` to find out what's blocked, see which chats have results,
and reopen the plan you agreed to. You don't need to reread every transcript.
In ordinary Pi, **Workers** is the attention list for project chats and task
blockers, not a launcher.

[**Watch the 13-second blocker walkthrough (GIF)**](.github/media/projects/terminal-flow.gif):
read the [rollout question](.github/media/projects/terminal-workers.webp),
follow it to the [blocked task](.github/media/projects/terminal-tasks.webp),
and find the [accepted checklist](.github/media/projects/terminal-library.webp).

## What do you want to do?

| I want to… | Start here |
| --- | --- |
| Pick up an existing chat, link it to a card, or save a plan | [Use the board](packages/projects/guides/board.md) |
| Ask another project a question without interrupting its chat | [Send a handoff](packages/projects/guides/handoffs.md) |
| Open projects in their own Rex session or read a Library file in Leaf | [Use Rex and Leaf](packages/projects/guides/rex.md) |
| Delegate implementation or verification | [Run a separate worker assignment](packages/projects/guides/workers.md) (macOS/Linux) |
| Back up, upgrade, or uninstall without losing my records | [Storage and recovery](packages/projects/guides/storage.md) |

Projects stores the board locally. Pi keeps the chat transcripts separately.
There's no hosted dashboard or synchronization. Worker assignments have their
own store and don't automatically update the project's tasks or Library.
See [how the two workflows differ](packages/projects/guides/how-it-works.md).

[Changelog](packages/projects/CHANGELOG.md) ·
[Contributing](CONTRIBUTING.md) · [Releasing](RELEASE.md)
