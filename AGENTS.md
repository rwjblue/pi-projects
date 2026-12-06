# Pi Projects

commit-message-default: auto

Use `npm ci --ignore-scripts` and `npm test` from this workspace root. Verify
packed installs with `npm run test:package`; see [the README](README.md) for
Pi and Rex fixture commands. Use disposable profiles and registries; don't
touch live Pi settings or worker histories for tests.

Projects and its worker release in lockstep. See [RELEASE.md](RELEASE.md).
For user-visible changes, add an Unreleased changelog bullet from the user's
point of view, with a link to the PR. Do not push a release tag or publish
without approval.
