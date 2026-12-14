# Pi Projects design

## Separate entry points

The Pi extension tracks ordinary saved chats, work records, and handoffs.
Coordinators can prepare advisory delegation briefs for `pi-subagents`; the
extension doesn't dispatch workers or start a host. Its PRD2 registry
uses SQLite transactions for task IDs, lane ranks and history, and Library
revisions. The read model filters retired rows. The write-side Done check
doesn't treat the absence of a retired row from the view as proof that it
settled. There is no standalone worker attachment client, dashboard, or
legacy approval engine in the installed package.

The Workers tab can open one explicitly selected managed ledger for
read-only status. This does not mix ordinary task IDs with synthetic
assignment IDs, pin Library revisions into grants, or look up a Durable
transcript. Managed launches and their controls stay separate. A future
cross-store link would need explicit provenance and reconciliation of
partial writes; the board must never invent it from a task title or a
path found in a report.

The remaining managed-store tools inspect and recover stores created by the
retired `pi-projects launch` entry point. A launch used to bind a private
SQLite store and Unix socket to the operator objective, canonical checkout
identity, coordinator, task, tool ceiling, expiry, and model destination.
The coordinator is an in-memory Pi session constructed with a fixed
resource loader and certified executors; there is no attach, reload, or
resume path. The worker host starts a fresh Durable conversation for each
run, with the pinned objective above the delegated brief. The verified
native tools in both sessions share executors. They are not an OS sandbox.
See the [worker guide](guides/workers.md) for the trust model.

## Admission and recovery

The host holds the store's SQLite writer lock for its lifetime; the
coordinator reserves immutable worker scopes and dispatch commands in the
authority ledger. The socket applies a reservation by exact worker and
dispatch IDs. After claiming preparation, the host checks Durable's
admission receipt against the saved command before recording start. A
receipt alone, including one observed after a lost reply, can't arm a
run. The worker waits for live start before it can send its first request.

Run start, closure, and the next native tool or model send are ordered by
ledger transactions. The live ceiling intersects the launch maximum, the
installed tools, and the originally requested worker subset. Narrowing
closes incompatible runs. Admitted operations retain a marker until
return; closure cannot undo their side effects. One writer slot per
launch checkout is reserved for managed workers, not coordinator or
external edits. A restart opens in cleanup mode only; the host never
replays an interrupted dispatch, tool, or send. If the operation can't be
confirmed, the operator can reconcile and discard the exact marker.

An answer matches the run and sleeping question revision and does not
renew expiry. Steering appends only at a post-tool boundary of the
targeted run. Unlike Durable's generic steer queue, it can't become an
input to a later run. There is no Send or Follow-up route.

## Model and report boundary

The last handoff uses one direct Chat Completions transport with an exact
URL and model, literal credentials, and no redirects or provider fallback.
It checks the advertised tools and live grant before making the request.
No automatic or project-tool path imports context from another launch.

`needs-you` is projected while the matching question is parked. A
`ready` or `done` handback is a draft until the same Durable submission
settles successfully and the host confirms it under the open run fence.
The local board, overview, bounded wait, and coordinator updates share that
projection. An idle attached coordinator may summarize a settled report
once using only the overview tool. An automatic summary is not
authorization to invoke native tools or dispatch again.

Ordinary handoffs remain human-addressed, passive messages. The next user
turn can include unread context by receipt without waking the receiving
chat. No legacy worker inbox is read.
