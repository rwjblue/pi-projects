# How Pi Projects works

## Ordinary project chats

Pi owns saved chats. Projects brings their tasks, reports, library notes,
and addressed handoffs together in a local registry. The Pi board, Rex
sidebar, and web dashboard read the same records. They don't start any model
calls or grant authority to run workers. In Rex, projects have their own
named session; Rex owns pane placement and focus, not membership or history.

The coordinator is a saved Pi chat that can maintain the project's tasks and
draft library notes. Tasks outlive individual chats and need verification
before they can be closed. **Ready to read** is chat activity; marking a
report seen does not erase it or mark a task done.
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
