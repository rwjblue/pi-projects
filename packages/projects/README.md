# Pi Projects

Track outcomes, save decisions, and see which chats need you without leaving
Pi's terminal. For execution and verification by workers, start a separate
[verified launch](guides/workers.md).

## Install or upgrade

Requires [Pi](https://pi.dev/) 1.7 or later and Node.js 22.19 or later.

```sh
pi install npm:@rwjblue/pi-projects
```

Remove an older local-path install first to avoid loading Projects twice.
Installing Projects also installs the matching worker runtime. Existing
ordinary registries require an [offline upgrade](guides/storage.md#upgrade-an-existing-registry).
Opening a board or resuming an ordinary chat does not start any workers.

## One screen: Tasks, Library, Workers

Run `/projects` from any Pi chat, including an empty terminal. It opens
**Tasks** in the attached coordinator and **Workers · All active projects**
everywhere else. `/projects open release` opens the named project. Use
**s** for the searchable project picker, including archived projects;
**b** jumps to active blockers without losing your place.

| View | What to do |
| --- | --- |
| **1 Tasks** | Left/Right to change lanes. **Enter** reads a card and its work history. **n** creates a task in the coordinator. Use **Actions → Move** or Shift+Left/Right to change lanes; Shift+Up/Down changes priority within a lane. Moving a card never dispatches work. Blocked needs a reason and unblock action; Done needs verification and settled linked work. |
| **2 Library** | Highlight a file to preview at wide widths. **Enter** reads Markdown/text or toggles a folder. On a saved `.html` file it's labeled **View HTML in Leaf**. **o** opens the saved revision in Leaf, with a Pi reader fallback. |
| **3 Workers** | Blockers and running work stay at the top. **Enter** inspects the selected record; it never opens or wakes a chat. **o** resumes a saved chat or focuses its Rex tab when it can be opened here. Use **Actions → Mark result read** to clear a finished turn or report. **Inspect a managed store** in Actions views a verified launch separately. |

**/** finds records (including folded matches), then **Enter** keeps the
filter. **l** opens Links in details or the reader. **m** shows Actions,
**?** shows keys, and **Esc** goes back or closes the screen. At wide widths
**Tab** moves focus between the list and preview. Pi's remaps take precedence;
Actions supplies alternatives when a shortcut is taken.

## Create and maintain a project

1. Run `/projects new release` to start with a fresh coordinator, or
   `/projects create release` to make the current saved chat its coordinator.
   In Rex the coordinator gets the first tab of the named project session;
   outside Rex, Pi opens its transcript. Neither action grants worker authority.
2. Use `/projects join release` from another saved chat. You can link the
   ordinary chat to a task in that task's Actions. Questions and reports
   badge linked work without moving the task lane. `/projects inbox` opens
   your addressed handoffs.
3. Ask the coordinator for a plan, status, or report. It saves the requested
   output to the Library by default and returns the exact revision reference.
   Plan drafts are not accepted just because they were saved. Use
   **Actions → Accept this revision** to review the exact file and optional
   replacement. Earlier revisions remain readable.
4. Quit the other project chats, then `/projects close` in the coordinator.
   This archives the project and quits the chat. Browse it with
   `/projects --archived` or restore it with `/projects reopen release`.

`/projects coordinator release` explicitly resumes or focuses the saved
coordinator. The launcher may be untracked. `/project` is a deprecated alias
for the grace release. `/project library` now opens the terminal Library;
`split`, `--watch`, and `--web` have been retired. `pi-projects --json` and
single-shot terminal inspection remain available.

## Inspect a verified assignment

Run `pi-projects launch --help` on macOS or Linux. If `pi-projects` isn't on
your PATH, use `npm exec --package @rwjblue/pi-projects -- pi-projects launch --help`
for the published package. **Local tools grants unsandboxed Bash as your account**;
choose Inspect for read-only native tooling.

Open `/projects workers --store /absolute/path` in ordinary Pi to see that
assignment's saved briefs, access, blockers, and reports. It doesn't start the
host, acknowledge a handback, attach to a worker conversation, or link ordinary
Library revisions into the launch. Use the [launch controls](guides/workers.md)
for live status, answers, steering, and cleanup.

- [Use Pi Projects in Rex](guides/rex.md)
- [How Pi Projects works](guides/how-it-works.md)
- [Send a handoff to another project](guides/handoffs.md)
- [Storage, upgrade, and recovery](guides/storage.md)
