# Pi Projects

commit-message-default: auto

Install the pinned toolchain with `mise install --locked` from this workspace
root. Run `mise tasks validate`, `mise run check`, `mise run test`, and
`mise run release:stage` for packaging changes. Verify packed Pi installs with
the [Pi and Rex fixture commands](CONTRIBUTING.md#develop). Use disposable
profiles and registries; don't touch live Pi settings or project state for
tests. Use Node's bundled npm. When changing a Node or Rust pin, refresh the
corresponding lock with `mise lock` or `mise -E node22 lock`.

The standalone Rust `projects` binary and thin `@rwjblue/pi-projects` package
release in lockstep. See [RELEASE.md](RELEASE.md). For user-visible changes,
add an Unreleased changelog bullet in `packages/projects/CHANGELOG.md` from
the user's point of view, with a full link to the PR. Do not push a release tag
or publish without approval.
