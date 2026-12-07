# Pi Projects

Track tasks, decisions, and handoffs in ordinary Pi chats. When you want
workers to execute and verify an assignment, start a separate
[verified launch](guides/workers.md).

## Install

Requires [Pi](https://pi.dev/) 1.7 or later and Node.js 22.19 or later.

```sh
pi install npm:@rwjblue/pi-projects
```

Remove an older local-path install first to avoid loading Projects twice.
Installing Projects also installs the matching worker runtime. Installing,
opening a board, or resuming a Pi chat does not start any workers.

## Run a worker assignment

On macOS or Linux, start `pi-projects launch --help` in a terminal. If
`pi-projects` isn't on your PATH, use
`npm exec --package @rwjblue/pi-projects -- pi-projects launch --help`
for the published package.

[Choose Local tools or Inspect](guides/workers.md), set a pinned model
destination, and submit your objective. A fresh coordinator can give a
worker a smaller tool set, never a larger one. Workers execute, check their
work, and report without routine dispatch or tool approvals. Use the launch's
board and local controls to see results, answer questions, steer, or stop.
**Local tools grants unsandboxed Bash access as your account.**

## Organize ordinary Pi chats

1. Run `/project new release` to start a fresh project chat, or
   `/project create release` to make your current saved chat its coordinator.
   Neither gives Pi worker authority. In Rex, the coordinator gets the first
   tab of the named project session; outside Rex, Pi switches to its transcript.
2. Open another saved Pi chat and use `/project join release` to link it.
   Use `/project task <outcome>` in the coordinator to track work. Ask it
   to draft notes in the Library; use `/project accept <entry-id>` to adopt
   a draft.
3. Run `/projects` for the board. **b** shows blockers, **r** shows
   reports, and **Space** shows details. **2** opens Tasks, **3** opens
   Library, **Tab** picks a project, and **m** shows available actions.
   `/project inbox` opens your addressed handoffs.
4. Quit other project chats, then run `/project close` from the coordinator.
   This archives the project and quits the chat. Find it with
   `/projects --archived` or restore it with `/project reopen release`.

### Resume a saved project chat

Use `/project coordinator release` in Pi or run
`pi '/project coordinator release'` from a shell. The launcher can be
blank or untracked. In Rex, Projects focuses or restores the Coordinator tab.
Outside Rex, Pi switches to the saved chat if it isn't already open.
Return to the live terminal instead of starting a duplicate.

### Browse in a browser

Use `/project library` for a private link to the live ordinary project
library. In Rex, it's available on the viewing device over local port
forwarding. Run `pi-projects --web` to keep the dashboard available
independently of Pi. Use the project selector to see tasks, notes, and
reports from active or archived projects.

- [How Pi Projects works](guides/how-it-works.md)
- [Use Pi Projects in Rex](guides/rex.md)
- [Browse tasks and decisions](guides/dashboard.md)
- [Send a handoff to another project](guides/handoffs.md)
- [Storage, recovery, and uninstall](guides/storage.md)
