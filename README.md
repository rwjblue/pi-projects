# Pi Projects

A local board for Pi tasks, decisions, and handoffs. Start a separate
[verified launch](packages/projects/guides/workers.md) to delegate execution
and verification. The worker host and Pi extension release in lockstep.

- [Pi Projects extension and user guide](packages/projects/README.md)
- [Worker runtime](packages/projects-worker/)
- [Changelog](packages/projects/CHANGELOG.md)
- [Release checklist](RELEASE.md)

## Develop

Install [mise](https://mise.jdx.dev/getting-started.html), then run from the
repo root with the pinned Node.js and its bundled npm:

```sh
mise install --locked
mise exec -- npm ci --ignore-scripts
mise exec -- npm test
mise exec -- npm run typecheck
```

Node runs checkout TypeScript directly, for example
`mise exec -- node packages/projects/board.ts --json`. No development build
is needed.

npm links the local worker workspace to Projects. After `npm ci`, link the
board into another npm project with `npm link /path/to/pi-projects/packages/projects`.
Keep the symlink: copying the raw package into `node_modules` is not the same
as linking it. TypeScript consumers of raw source links can enable
`allowImportingTsExtensions` in their no-emit config. Published installs use
JavaScript and declarations without special Node or TypeScript flags.

Try the extension in a separate Pi profile and use a separate
`PI_PROJECTS_DIR` for its registry. Do not use your live profile or databases
for tests.

To test the actual npm artifacts, install the Pi CLI separately from the
workspace. Pass its CLI JS file to the package smoke:

```sh
mise exec -- npm install --prefix .pi-cli --ignore-scripts --no-package-lock @earendil-works/pi-coding-agent@1.8.0
mise exec -- npm run test:package -- .pi-cli/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js
```

The smoke stages both workspaces as JavaScript with declarations, serves
their tarballs on a loopback npm registry, and installs only Projects in a
fresh profile. To stage tarballs without installing them, use
`mise exec -- npm run pack:release -- dist`. The smoke checks ordinary
project creation, handoffs, coordinator resume, and refusal of retired
worker routes. On macOS and Linux it also runs both verified presets against
two loopback model endpoints. Pass the absolute path to Rex as a second
argument to exercise both presets in disposable Rex panes, refuse a used
launch, and drive the ordinary Projects screen and publication against a
loopback fixture. Pass the absolute path to Leaf as a third argument to
check real Markdown and static HTML in the reader; without it the Rex
fixture checks the Pi fallback. CI also checks Pi 1.7 on Node 22.19 using
`mise -E node22`, and ordinary Projects on Windows, where the worker host
is unavailable.
