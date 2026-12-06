# Pi Projects

commit-message-default: auto

Use `npm ci --ignore-scripts` and `npm test` from this workspace root. Verify
packed installs with `npm run test:package`; see [the README](README.md) for
Pi and Rex fixture commands. Use disposable profiles and registries; don't
touch live Pi settings or worker histories for tests.

Projects and its worker release in lockstep. See [RELEASE.md](RELEASE.md).
Do not stage or publish without approval.
