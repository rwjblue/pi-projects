# Use Pi Projects in Rex

Run Pi and the [Rex CLI](https://www.superlogical.com/rex/docs) on the same
host with a local Rex server. No Rex config changes are required.

## A session per project

Use `/projects new release` in Pi, or `pi '/projects new release'`.
The new **release** session has a fresh **Coordinator** tab; your starting
panes stay where they were. Use `/projects create release` to adopt your
current saved chat instead. If automatic app selection isn't available,
switch to the named session in Rex.

`/projects coordinator release` and **Actions → Open Coordinator** open or
focus that saved coordinator. In Workers, **Enter** reads an ordinary chat's
report and links; **o** explicitly focuses its Rex tab or resumes the saved
transcript. If the chat's tab is parked, Projects exposes it first. Opening
an ordinary chat doesn't restart work and doesn't require opening the
coordinator first. If Rex can't confirm a launch, check the existing pane
before retrying.

Verified assignments (`pi-projects launch`) are separate from Rex Pi tabs.
Reopening a used launch is refused. Inspect its saved ledger with
`/projects workers --store /absolute/directory` or use the
[launch's own controls](workers.md) for live actions.

## Open a saved Library file in Leaf

Install [Leaf](https://leaf.dipxsy.app/) on the Rex host. Pi looks for
`leaf` on `PATH` and can also resolve a mise installation. Projects uses
`leaf open` on a single saved file in a non-focusing split. It doesn't need
WebKit or a Leaf palette plugin. A saved `.html` can contain text, tables,
and simple formatting tags, but not scripts, forms, attributes, or external
assets. Ask the coordinator for Markdown if the document needs richer
rendering in the terminal.

In the Library, press **o** for **View in Leaf**, or **Enter** on a selected
HTML file. The coordinator saves requested output before returning the exact
reference. Rex's server-side pane focus doesn't verify which session the app
is viewing, so this version opens Leaf only on explicit request. If Leaf is unavailable, the same revision is readable in Pi (HTML uses its
saved text fallback). The reference returned by the coordinator works
across restarts. There is no system browser or aggregate web view.
