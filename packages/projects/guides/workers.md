# Delegate work with a verified launch

Use a launch when you want new work done, such as checking a preview
configuration and reporting the evidence. If you just want to track or
reopen an existing Pi chat, [use the ordinary board](board.md) instead.

A launch fixes the objective, checkout, model destination, time limit,
and maximum tool access before it sends anything. That's what “verified”
refers to: it doesn't certify the result or sandbox the worker. The
coordinator can give each worker fewer tools, but can't broaden the launch's
permissions. Workers act within those permissions without per-tool approval;
questions about what to do still come to you.

## Launch

Run `pi-projects launch --help` in a shell on macOS or Linux, not inside an
ordinary Pi chat. Rex is optional. If the binary isn't on your PATH, use
`npm exec --package @rwjblue/pi-projects -- pi-projects` in place of
`pi-projects` in the commands below.

Start with **Inspect** if you don't need checkout edits or shell commands.
Inspect can still read text outside the checkout and send data to your
chosen model. **Local tools** can run Bash with your account's access;
use it only if you intend to grant that access.

```sh
pi-projects launch \
  --store "$HOME/.local/state/preview-check" \
  --cwd "$PWD" --preset inspect --minutes 45 \
  --url 'https://model.example.com/v1/chat/completions' --model example-model \
  --objective 'Check the preview configuration and report what still needs a decision.'
```

Replace the example URL and model with your own. The store must be a new
directory path outside the checkout, with an existing parent and a short
enough path for a Unix socket. Use a trusted,
exact Chat Completions URL and model ID. Requests are text-only and
non-streaming; HTTP is accepted only for loopback IPs. If the endpoint
requires authentication, set `PI_PROJECTS_MANAGED_KEY` to a literal value
in the launch environment. No Pi profile, extensions, hooks, MCP, OAuth,
executable auth, or alternate model routes are loaded. Failed sends aren't
silently retried, and redirects are refused.

| Choose | What the coordinator and workers can use |
| --- | --- |
| **Inspect** (`--preset inspect`) | Bounded regular UTF-8 text reads and in-scope project tools. It does **not** restrict reads to the checkout. |
| **Local tools** (`--preset local`) | `read`, `edit`, `write`, and `bash`, plus project tools. **Not a sandbox.** Bash has your account's access. It can change Projects state, use local credentials, and send data. Use it only for work you trust with that access. |
| `--tools read,edit` | A smaller native subset of the chosen preset. `--tools=''` leaves project controls but no native tools. `edit` itself reads the file; excluding `read` does not prevent all reads. |
| `--no-tools` | No model-facing tools, including dispatch and automatic worker updates. |

Native edit and write use bounded text files inside the checkout; new
files go into existing directories. They reject special files, final
symlinks, hard-link aliases, and managed, profile, dependency, and VCS
state. These checks assume trusted same-account code, not hostile processes
racing filesystem operations. Neither the checkout nor a worktree confines
Bash. Keep pushes, publishes, and sends as separate operator decisions.

## Check work or intervene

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

## Close or recover

Quit with `/quit` or close the terminal. Admitted workers can finish while
detached until their original expiry. Answers and steering don't extend it.
The coordinator is in memory: there is no Rex reopen, Pi resume, reload, or
`/projects create` path back in. To change the assignment or destination,
revoke the old launch and use a new store. Projects won't load old context,
worker reports, or handoffs into that session. This doesn't stop you from
re-entering text or prevent tool reads or shell egress.

If the host exits unexpectedly, use `pi-projects cleanup --store "$store"`.
It can inspect and settle interrupted runs, never re-arm them. Check
`status` before acting on any unconfirmed result; don't repeat an unconfirmed
dispatch. An unsettled tool or model send holds its slot. Stop the run,
inspect possible effects, then acknowledge the exact operation with
`pi-projects discard --store "$store" --worker "$worker" --marker "$marker"`.
This releases its slot, not the effect, and does not replay it.
Use `pi-projects shutdown --store "$store"` when no work remains.

This is the only way to run workers. Ordinary project chats, tasks, library,
and handoffs remain available. Old worker tabs, grants, approvals, and
captured-text research are not reopened or imported. Stop any older host
with its matching install before sharing its checkout.
