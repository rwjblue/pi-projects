# Use Pi Projects in Rex

Run Pi and the [Rex CLI](https://www.superlogical.com/rex/docs) on the same
host with a local Rex server. No Rex config changes are required.

## A session per project

Use `/project new release` from blank or existing Pi, or launch it directly
with `pi '/project new release'`. The new **release** session has a fresh
**Coordinator** tab; your starting panes stay where they were. To move an
existing chat into the project's Coordinator tab instead, use
`/project create release`. If automatic app selection isn't available,
switch to the named session in Rex.

Use `/project coordinator` from a project chat, or `/project coordinator release`
from another project. On the board, **c** jumps to your Coordinator and
**g** jumps to the selected project’s Coordinator. Both focus a live chat
or restore the saved Coordinator as the first tab.
If the Rex session is gone, it creates the session again.

## Use the project session

| To do this | Use this |
| --- | --- |
| Read a chat report and related task | Select the chat in `/projects` and press **Space** |
| Open a saved project chat | Press **Enter** on the chat to resume it or focus its live tab |
| Open the live Library to the right (or in your browser) | `/project library` or **w** on the board |
| Add a live terminal sidebar to this tab | `/project split` or `/project split all` |
| Finish a project | Quit its other chats, then `/project close` in the Coordinator; use `/project reopen <slug>` to resume |

The sidebar shows blockers, interruptions, results, and in-flight work.
Use Rex's Go to Anything and pane history for already-visible tabs, or
`/projects` for hidden or closed chats.

## Run workers from a Rex pane

Start [`pi-projects launch`](workers.md) in a shell pane. It doesn't use
the existing Pi coordinator tab or open individual worker tabs. Check its
own `/projects` board, or use the local controls from another shell.
Closing the launch's pane detaches it; already admitted workers retain
only their original time and tools. Opening the same launch again is
refused. Ordinary Pi chats still resume by transcript.

## Leaf Library split

The split uses [dipxsy Leaf](https://leaf.dipxsy.app/)'s in-terminal browser,
not its window overlay. It needs macOS 13+ on the Rex **host**; a viewer
connected to that Mac from another device can still see the pane. No Leaf
palette plugin or Rex config reload is needed.

Install Leaf from its [releases](https://github.com/DeepanshuMishraa/leaf/releases)
and confirm the browser support on the Rex host with `leaf browser --check`.

Pi looks for `leaf` on `PATH`, or uses `mise which leaf` if the binary
isn't on `PATH` yet. Use `/reload` to load the updated Projects extension.
If the running Pi can see neither program, start Pi from a shell with mise
active. If Projects was installed from a packaged copy rather than this
checkout, update that copy first. Reopening an existing
Library split after `/reload` keeps the same live page, including filters and
selection. Close it and reopen to start a fresh page. If a stopped Library
pane was left behind by Rex, close that pane before retrying.

Without a usable Leaf or on a non-Mac host, Rex can open the Library in the
viewing device's browser via private localhost forwarding. That fallback
requires Remote Control on the viewing app. Otherwise Pi shows a private link
for use on the host.
