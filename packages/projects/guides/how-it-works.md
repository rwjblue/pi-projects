# Project chats and delegated work

| If you want to… | Use… | Where it lands |
| --- | --- | --- |
| Track tasks, read completed work, or save a decision | The ordinary [Projects board](board.md) in Pi | Tasks, Library, or Workers in your local registry |
| Ask another project's coordinator for a decision without starting its chat | An addressed [handoff](handoffs.md) | The coordinator's inbox and next human turn |
| Delegate new execution or verification | [A separate `pi-subagents` worker](workers.md) | The coordinator records progress in the ordinary project |

## Ordinary project chats

Pi owns saved chats. Projects brings task cards, immutable Library file
revisions, chat reports, and addressed handoffs together in a local registry.
The three views and single-shot CLI inspect existing records, without
claiming sessions or starting models. Rex owns pane placement and focus,
not membership, history, or worker authority.

The attached coordinator maintains the project's tasks and publishes
requested Library files. Tasks outlive individual chats. To close one,
supply verification and resolve its linked ordinary chat work. Reporting
or marking a result read changes attention, not the task lane. Accepting
an exact plan revision is a user decision, separate from saving a file.
[Handoffs](handoffs.md) can come from other projects or standalone chats.
They reach the recipient on its next human turn, not by waking it.

## Worker assignments

Prepare an advisory brief with `project_delegation`, launch the worker through
[`pi-subagents`](workers.md) with the allowed tools and deadline, and record
its run on the board. Projects does not dispatch or sandbox workers. Tracked
active runs must settle before you archive the project.

[Managed-store recovery](workers.md#recover-an-existing-managed-worker-store)
is only for existing managed stores. It does not start new work or import old
worker state into ordinary Pi.
