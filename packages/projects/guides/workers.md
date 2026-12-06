# Local Durable workers

The worker host owns execution and each worker’s SQLite history. The standalone
terminal client uses `pi-tui` over a private Unix socket. The native Pi extension
still owns coordinators, manual chats, the board, and Rex layout. There is no
native worker fallback, transcript import, ambient extension or MCP loading,
remote worker transport, or automatic supervisor.

## Start the host

On macOS or Linux, Projects starts the host automatically on the first
dispatch, worker attach, or direct coordinator action on a worker. Installing
Projects, opening the coordinator, and browsing the board do not start it.
One host serves each local registry and stays up when you close Pi or Rex.
After a crash, the next worker interaction can start a host, but interrupted
turns still need explicit recovery.

The host uses the Pi profile of the process that started it. Models must be
configured in Pi's normal model settings; extension providers are not loaded.
Use the same profile and `PI_PROJECTS_DIR` for each Pi process that works on a
shared board. If you use a custom registry, use that directory for dashboards
too. If a socket path is too long, choose a shorter private local directory.
Windows supports the native board and chats, not the Unix-socket worker host.

The private `worker-host.log` next to the registry records startup errors and
the host PID. To stop the host for backup, upgrades, or changed model settings,
verify the current PID and command with `ps -p PID -o command=`, then send
`kill -TERM PID`. Projects won't stop an older host for you: it may still be
serving workers. The next direct worker interaction starts the installed
version. No restart changes the registry or moves histories.

## Choose access at dispatch

| `project_delegate` access | Behavior |
| --- | --- |
| `read-only` (default) | Read and report without writable tools. |
| `write` | Ask a person about each exact writable tool call. Existing grants stay in this mode. |
| `reviewed` | A separate, tool-free coordinator model request reviews each exact writable call against the approved brief and `reviewInstructions`. Escalations wait for a person. |
| `full` | The exact dispatch confirmation grants the listed tools for this assignment without another prompt on each call. |

`reviewed` and `full` are explicit choices, including for batches. The whole
brief, review instructions, and tools are shown before consent. The native
coordinator's active `read`, `write`, `edit` and `bash` tools bound the worker's
built-in tool list at dispatch. This is not inheritance of native extension
hooks, shell restrictions, or a sandbox. If you rely on such restrictions,
use read-only or manual review, not an unsandboxed grant. Later permission
changes do not rewrite existing grants; stop the assigned run if needed.

Only a parked permission request starts a background review, not a normal
report or a worker's question for a person. With the host running, review can
proceed without the coordinator tab. It sends the approved brief, review
instructions, checkout, and exact tool arguments to the assigned model; it
never sends the coordinator transcript or grants it tools. The decision and
reason appear in `/projects` details without adding a chat turn. Failed or
interrupted reviews are not retried automatically. A person can review or deny
the current exact request from the worker's **Actions** menu in `/projects`.
A still-actionable escalation goes to the same
[coordinator inbox](dashboard.md#automatic-worker-updates) as worker questions
and results. This inbox does not decide parked requests; the original human
approval or dispatch grant still controls them. When upgrading, restart an
older host explicitly.

## Research over captured text

Research is currently exercised only by test fixtures. The standard host
does not advertise or accept it.

In a fixture, the coordinator can propose `project_delegate_research` for one worker. Supply
one to four named literal text inputs, not paths. Open **Inspect** and read the
exact brief, the text, and the model provider, API, and base URL before approving.
Approve only text you are willing to send to that model and retain in the
private Projects databases. The worker cannot pick new sources. Use an in-flight
task: editing the task, archiving its project, replacing its checkout, or changing
the model destination prevents further use of that grant. Stop and discard remain
available for an interrupted run.

The model sees `codemode` and `project_report`. A script can call
`await tools.research_text({ id: "notes" })` over an approved input, but can't
read a path, run shell, write files, use another model, report directly, or use
MCP. Script output is text-only and bounded; script stores and images aren't
saved. These restrictions apply to the research profile, not to the host
account or ordinary workers. MCP is not available in this profile.

## Commands and recovery

- **Enter** in `/projects` opens the saved worker’s terminal in Rex. Inspection
  and reconnect only read state and history.
- Enter sends a turn. `/steer TEXT` targets the current run at its next tool
  boundary; if that run ends first the receipt says **expired; not sent**.
  `/follow-up TEXT` explicitly starts a new turn after the active one, or now
  if idle. Steers never turn into follow-ups on their own.
- `/answer TEXT`, `/allow` and `/deny` preview the exact pending decision.
  The coordinator can also ask for exact approval and relay an answer or tool
  decision without opening a pane. Use PgDn to review long previews; the client
  enables confirmation only after the complete preview has been displayed in
  the current layout. A competing or expired decision is rejected.
- `/stop` targets the current run; `/detach`, Ctrl+D and closing or parking the
  Rex pane do not stop it. PgUp/PgDn scroll the transcript or approval details.
- For a lost reply, check the original command ID with `/receipt ID` (client) or
  `/project receipt ID` (coordinator). `/deliver ID` or `/project deliver ID`
  explicitly re-delivers only the original saved intent, subject to its deadline,
  revision and authority; an existing receipt never restarts execution.
- On restart, interrupted workers are opened paused. `/recover` explicitly
  resumes the original run; an unanswered parked question can be answered
  directly. If a write, edit or shell call may already have happened, inspect
  the checkout/external state before `/discard`. Recovery will not repeat such
  an effect automatically. Stop and discard cannot undo completed effects or
  guarantee that an external subprocess stopped.

The worker's checkout is **not a sandbox**. Ordinary read-only exposes only
`read` and `project_report`. Writable tools run with the host account's access, not
filesystem or network isolation. In `reviewed` mode a model is a reviewer,
not a security boundary. Keep the registry private: its history, tool output,
review decisions and saved intents can contain sensitive data.

## Test

```sh
npm test --workspace @rwjblue/pi-projects-worker
npm run test:package -- /absolute/path/to/pi/dist/bundle/cli.js /absolute/path/to/rex
```

The unit/integration tests use scratch data and a faux provider. The Rex smoke
uses a real disposable server, Unix endpoint, PTYs and a scripted loopback model;
it does not need live credentials. The host crash test kills the actual writer
while parked, after accepting an answer before acknowledgment, and after an
approved scratch effect before its result, then checks restart and deduplication.
