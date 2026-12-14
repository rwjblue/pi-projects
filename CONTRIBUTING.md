# Contributing to Pi Projects

## Develop

Install [mise](https://mise.jdx.dev/getting-started.html), then run from the
repo root with the pinned Rust and Node.js toolchain:

```sh
mise install --locked
mise run setup
mise tasks validate
mise run check
mise run test
```

Node runs checkout TypeScript directly, for example
`mise exec -- node packages/projects/board.ts --json` (with `projects` built
via `mise run build` or available via `PROJECTS_BIN`). To stage the standalone
native release archive (`dist/projects-vX.Y.Z-<platform>.tar.gz`) and run the
extracted binary CLI/skill/MCP smoke test, run:

```sh
mise run release:stage
```

Try the extension in a separate Pi profile and use a separate
`PI_PROJECTS_DIR` for its registry. Do not use your live profile or databases
for tests.

To test the actual packed `@rwjblue/pi-projects` npm artifact, install the Pi
CLI separately from the workspace and pass its CLI JS file to the package
smoke:

```sh
mise exec -- npm install --prefix .pi-cli --ignore-scripts --no-package-lock @earendil-works/pi-coding-agent@1.8.0
mise exec -- npm run test:package -- .pi-cli/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
```

The smoke stages `@rwjblue/pi-projects` (including the bundled
`skills/projects/SKILL.md` stub) as JavaScript with declarations, serves its
tarball on a loopback npm registry, and installs it in a fresh Pi profile. To
stage the tarball without installing it, use
`mise exec -- npm run pack:release -- dist`. Pass the absolute path to Rex as
a second argument to drive the Projects screen and publication in disposable
Rex panes; pass Leaf as a third argument to check Markdown and HTML viewing in
the reader. CI also checks Pi 1.7 on Node 22.19 using `mise -E node22`,
Windows compatibility, and extracted-binary CLI/skill/MCP discovery across all
three platforms.
