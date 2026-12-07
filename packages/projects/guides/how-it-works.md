# Project chats vs. worker assignments

| If you want to… | Use… | Where it lands |
| --- | --- | --- |
| Track tasks, read completed work, or save a decision | The ordinary [Projects board](board.md) in Pi | Tasks, Library, or Workers in your local registry |
| Ask another project's coordinator for a decision without starting its chat | An addressed [handoff](handoffs.md) | The coordinator's inbox and next human turn |
| Delegate new execution or verification | A separate [worker assignment](workers.md) | Its own launch board and store; not your ordinary project |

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

[Start a verified launch](workers.md) separately from ordinary Pi. The
operator objective, checkout, model destination, expiry, and tool ceiling
are bound before the coordinator sends anything. The coordinator decomposes
work into worker briefs, reviews the evidence, and surfaces decisions. It
can narrow a worker's tools but cannot add authority or change the pinned
objective.

Workers run in a dedicated local Durable host. They should make the change,
run the relevant checks, and record where to review the diff and what remains
unresolved. The operator answers specific blockers and decides whether to
publish. Closing the coordinator leaves already admitted work running
under its original time limit; closing a grant stops the next action.
Only successful, settled handbacks can reach the coordinator or its
automatic summary. Neither a report nor an answer grants new authority.

The launch has its own terminal board and local controls. It doesn't import
the ordinary registry, prior worker context, or Pi transcripts.
