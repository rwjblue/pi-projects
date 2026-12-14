# Use Pi Projects in Rex

Run Pi and the [Rex CLI](https://www.superlogical.com/rex/docs) on the same
host with a local Rex server. No Rex config changes are required.

## A tab or session per project

You have three ways to start a project coordinator in Rex:

- **Inside Pi:** run `/projects new release` (opens a dedicated **release**
  session with a fresh **Coordinator** tab), or `/projects attach release` /
  `/projects create release` in your current saved chat.
- **From any shell or Rex command:** pass `PI_PROJECT_SLUG`:

```sh
rex window new --env PI_PROJECT_SLUG=release "Release Coordinator" -- pi
```

  On startup, Pi automatically attaches to `release`, registers `current.md`
  with bounded compaction, and binds `agent-pr-alerts` to `project:release`.
- **Rotating an active tab:** run `/projects rotate` in the coordinator.
  Projects refreshes `current.md`, opens a brand-new Pi tab attached to the
  same project with `PI_PROJECT_SLUG` and `PI_COMPACTION_HANDOFF_FILE` set,
  and lets you close the old tab cleanly.

`/projects coordinator release` and **Actions → Open Coordinator** open or
focus the saved coordinator. In Workers, **Enter** reads a chat's report and
links; **o** focuses its Rex tab or resumes the saved transcript. If the tab
was parked, Projects exposes it first.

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
is viewing, so this version opens Leaf only on explicit request. If Leaf is
unavailable, the same revision is readable in Pi (HTML uses its saved text
fallback). The reference returned by the coordinator works across restarts.
There is no system browser or aggregate web view.
