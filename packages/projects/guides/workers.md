# Delegate work from Pi

For new work, run `/projects attach <slug>` in a saved Pi chat or
`/projects new <slug>` to start fresh. Set the project's autonomy with
`/projects profile`, then ask the coordinator to prepare a `project_delegation`
brief. Put the returned `preamble` at the start of the `pi-subagents` task,
set the run's `timeoutMs`, verify the worker's tools against the permitted
capabilities, and apply the suggested `with-lock`.
Projects does not launch or sandbox workers or enforce their deadlines. Without
an explicit `pi-autonomy-ceiling` in repository policy, the ceiling is `work-pr`.
Write the ceiling as an unindented declaration outside Markdown or HTML code examples. Conflicting
or invalid declarations in one file fail closed to `research-only`.
`commit-message-default` controls commit wording, not repository authority.

Record progress back on the project board. Before calling `agent_pr_watch` for
a verified PR URL, confirm that Agent PR Alerts is using `project:<slug>`.
If attaching changes the active consumer, reconcile the previous inbox's
watches and unread deliveries. If the active inbox differs or rotation reports
a saved consumer, reconcile it, then run `/agent-pr-alerts consumer default`
in that chat. Projects does not copy watches between inboxes. After changing
consumers, a matching name or a fresh turn may not restore alert tools or
wakes. Follow the Alerts recovery notice, reopen the session if required,
and verify the inbox before relying on watches. A successful read-only
Alerts inbox tool call in the correct binding confirms the agent tool can
access that inbox. When the tool is not verified, use the explicit
`/agent-pr-alerts` commands or ask the operator.

Settle tracked runs before rotating, and check untracked workers yourself:
replacing an ordinary Pi chat can stop work owned by that chat. If a handoff reports
an unconfirmed coordinator launch, retry after the coordinator opens. For older
run history, pass `nextBefore` from `project_delegation` list as `before`
with the same filters. `current.md` retains recent PR links even after the
worker runs settle. After rotation, verify the selected project inbox
and run `/agent-pr-alerts inbox`; already-unread updates may not wake the new chat.

Run `/projects park` to review parked ideas, then use the displayed
`/projects park --page N` command for older ideas. `project_park` returns
`nextPage` when another page is available.

To replace the transcript summary with `current.md` when using bounded
compaction, start Pi with `PI_PROJECTS_COMPACTION_SESSION_ID` set to the exact
saved coordinator session ID. The provider uses the latest pre-rendered digest,
refreshed by Projects outside compaction. Other sessions keep normal transcript compaction,
including the fresh chat after `/projects rotate`. Do not use bounded-compaction's
separate file fallback for this: that fallback survives session switches.

## Recover an existing managed worker store

The standalone `pi-projects launch` command is retired. The commands below
inspect or recover an existing managed store on macOS or Linux; they cannot
start a new assignment. If `pi-projects` is not on your PATH, use
`npm exec --package @rwjblue/pi-projects -- pi-projects` in place of the binary.

### Check work or intervene

The launch's `/projects` board shows the operator objective, checkout,
model destination, tool ceiling, expiry, and worker status. `/stop WORKER_ID`
closes one worker's authority; `/revoke` closes the whole launch. This
blocks the **next** tool call or model send; it can't undo an already
admitted effect. `needs-you` shows a parked question. A `ready` or `done`
report is a draft until its matching run settles successfully. Only
successfully settled reports reach the coordinator, and an automatic
summary cannot launch work or invoke native tools.

Use the local CLI from another terminal. Copy the full worker, question, and
run IDs from status or inspect:

```sh
pi-projects status --store "$store"
pi-projects inspect --store "$store" --worker "$worker"
pi-projects narrow --store "$store" --tools read
pi-projects answer --store "$store" --worker "$worker" \
  --question "$question" --text 'Use the preview environment.'
pi-projects steer --store "$store" --worker "$worker" \
  --run "$run" --text 'Include the exact check output.'
```

Narrowing closes workers whose original tools no longer fit. Steering can
reach the exact live run at a post-tool boundary; it won't turn into a new
prompt after the run ends. There is no Send or queued Follow-up. One
managed worker with mutation tools or Bash can hold the checkout's writer
slot on this host. Inspectors can work alongside it. This doesn't
arbitrate with coordinator edits, separate launches, or other processes.

### Close or recover

Admitted workers can finish after their old coordinator exits, until the
original expiry. Answers and steering don't extend it. You cannot resume
that coordinator in Pi or import its history, reports, or handoffs into an
ordinary project.

If the host exits unexpectedly, use `pi-projects cleanup --store "$store"`.
It can inspect and settle interrupted runs, never re-arm them. Check
`status` before acting on any unconfirmed result; don't repeat an unconfirmed
dispatch. An unsettled tool or model send holds its slot. Stop the run,
inspect possible effects, then acknowledge the exact operation with
`pi-projects discard --store "$store" --worker "$worker" --marker "$marker"`.
This releases its slot, not the effect, and does not replay it.
Use `pi-projects shutdown --store "$store"` when no work remains.

Stop any older host with its matching install before sharing its checkout.
