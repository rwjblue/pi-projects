# Pi Projects

A local project board for Pi coding-agent sessions. Give a coordinator an
outcome, delegate work, and keep track of workers, decisions, and results.
The worker host and Pi extension live here together and release in lockstep.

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
`mise exec -- node packages/projects/board.ts --web`. The checkout dashboard
strips its two browser modules in memory; Node may print an experimental
warning. No development build is needed.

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
`mise exec -- npm run pack:release -- dist`. On a supported host, add the absolute path to
Rex as a second argument to run the worker lifecycle smoke against that
same packaged install, with a disposable Rex server and scripted local
model. CI also runs the package smoke against Pi 1.7 on Node 22.19 using
`mise -E node22`, and checks the board on Windows, where the Unix-socket
worker host is not available.
