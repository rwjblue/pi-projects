# Pi Projects design

## Durable worker boundary

Native Pi still owns coordinator and manual transcripts. Delegation uses one
local host, with a SQLite writer lock per board and one Durable conversation
store per named worker. Rex only places and focuses terminal clients. It has
no dispatch or resume role in worker execution.

The coordinator and terminal save scoped intent in the board before sending a
command ID over the private socket. The host checks scope, deadline and task
revision, then checks the expected worker revision and run in the Durable
transaction that records the receipt. Answers and tool decisions also bind the
parked question ID and the exact decision data. A replay of the same ID reads
its receipt rather than resuming work. The board is a projection; it is not
proof that a command or tool ran.

Durable's built-in steer inbox can move an unanswered steer across a final
answer into a new run. Projects instead adds a steer only at the targeted
run's post-tool boundary and expires it if the run ends first. Explicit
follow-ups can start a successor. Admission, Stop and successor launch use the
same host lane, so Stop cannot abort a successor. Opening a recovered store
never arms its scheduler.

Before running an approved write, edit or shell call, the tool commits an
effect marker. If the host dies without a committed tool result, the marker
blocks resuming that effect. This is not an exactly-once guarantee for the
external system; the operator reconciles it before discarding the run.
See [the worker guide](guides/workers.md) for setup and recovery.

## Coordinator inbox

The worker host projects the board and its typed inbox references in one
registry transaction. A Durable result must name the input submission that
settled successfully, not just the report tool task. A blocker must still be
parked on its original question; requests undergoing a granted review stay
with that reviewer until resolution or escalation. Native workers publish
only a successful final tool report. The source receipt deduplicates
publication. Legacy reports stay passive; older completion-review tables
are left alone.

Only the attached native coordinator starts a turn. After publication,
the writer replaces an empty marker in the private registry directory.
The coordinator subscribes before checking its inbox on attach. Directory
watch events coalesce; the existing lease heartbeat reconciles at most
once a minute in case a hint was lost. The database, not the marker, is the
source of truth. The host skips unchanged projections, and an inbox check
does not start the host or reopen Pi.

The coordinator claims a bounded batch against its active lease, current
worker references and branch receipts. A matching native custom trigger reads
the batch again at turn start. The marker has no worker text and is filtered
from model requests. A claim fences one automatic attempt, even after a crash
or abort. A branch receipt records only that context was delivered, not that
inference finished or that the operator saw or approved it. The board and
ordinary user turns remain available.

While processing an inbox update, the coordinator can reason over the
authorized task and use a scoped read-only overview. Neither a worker update
nor an addressed handoff grants tool or dispatch authority. The inbox adds
no route back to a worker; human decisions and existing scoped grants still
use their saved intents and exact receipts.
