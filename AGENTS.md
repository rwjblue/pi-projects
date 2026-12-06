# Pi Projects

commit-message-default: auto

Install the pinned toolchain with `mise install --locked` from this
workspace root. Use `mise exec -- npm ci --ignore-scripts`, `mise exec -- npm run typecheck`, and
`mise exec -- npm test`. Verify packed installs with the README's
[Pi and Rex fixture commands](README.md#develop). Use disposable profiles
and registries; don't touch live Pi settings or worker histories for tests.
Use Node's bundled npm. When changing a Node pin, refresh the corresponding
lock with `mise lock` or `mise -E node22 lock`.

Projects and its worker release in lockstep. See [RELEASE.md](RELEASE.md).
For user-visible changes, add an Unreleased changelog bullet from the user's
point of view, with a link to the PR. Do not push a release tag or publish
without approval.
