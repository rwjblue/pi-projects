# Release Pi Projects

Push a protected version tag (`vX.Y.Z`) to publish. That tag is the release
approval. The release workflow builds and smoke-tests standalone native
`projects` archives for macOS arm64 (`projects-vX.Y.Z-macos-arm64.tar.gz`) and
Linux x64 (`projects-vX.Y.Z-linux-x64.tar.gz`) alongside the thin
`@rwjblue/pi-projects` npm tarball (which also bundles the discoverable
`skills/projects/SKILL.md` stub), attests build provenance, publishes the
GitHub Release + `SHA256SUMS.txt`, and publishes `@rwjblue/pi-projects` to npm
with Trusted Publishing.

To stage artifacts locally without publishing:

- Standalone binary archive + extracted CLI/skill/MCP smoke:
  `mise run release:stage`
- Thin Pi npm tarball:
  `mise exec -- npm run pack:release -- dist`

## Prepare a release

Add noteworthy changes to **Unreleased** in the [changelog](packages/projects/CHANGELOG.md).
Write for someone who uses Projects, not someone reviewing the code.
Start each bullet with what users can do now, what behaves differently, or
what no longer goes wrong. If upgrading requires action, say who is affected
and what they should do in that same bullet. Skip refactors and other
internal changes with no user-visible effect.

Use the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) headings
Added, Changed, Deprecated, Removed, Fixed, and Security; omit empty headings.
End each bullet with a full Markdown link to the PR that made the change,
so the link works outside GitHub too. Add the link once the PR has a number.

1. From a clean checkout on `main`, run:
   ```sh
   mise install --locked
   mise tasks validate
   mise run check
   mise run test
   mise run release:stage
   ```
2. Bump the Rust CLI (`Cargo.toml` / `Cargo.lock`), `@rwjblue/pi-projects`
   (`packages/projects/package.json` / `package-lock.json`), and changelog in
   lockstep:
   ```sh
   mise exec -- npm run release:prepare -- X.Y.Z
   ```
   Review `packages/projects/CHANGELOG.md` and `Cargo.toml` / `package.json`.
3. Open a PR for the changelog and version bump. Wait for all CI checks to pass
   and merge to `main`.
4. Only after explicit human approval to release, tag the merged commit on
   `main` as `vX.Y.Z` and push **just that tag**:
   ```sh
   jj tag set --revision main@origin vX.Y.Z
   jj git push --remote origin --tag vX.Y.Z
   ```
   Check the **Release** workflow in GitHub Actions. It stages and verifies the
   Linux x64 and macOS arm64 binary archives + `@rwjblue/pi-projects` tarball,
   creates the GitHub Release (for `mise` installs), and then publishes
   `@rwjblue/pi-projects` to npm. The job ends when npm accepts the publish.
   The version may take a few minutes to appear; don't rerun just for that delay.
5. Verify the GitHub Release assets (`projects-vX.Y.Z-macos-arm64.tar.gz`,
   `projects-vX.Y.Z-linux-x64.tar.gz`, `SHA256SUMS.txt`). Once the version is
   public, verify the npm tarball matches the tested artifact and check
   [npm provenance](https://docs.npmjs.com/generating-provenance-statements/)
   before updating live installs.

## One-time setup after bootstrap

- Protect `main`. For tags matching `v[0-9]*`, allow only the repository owner
  and trusted maintainers to create tags, with a separate ruleset preventing
  tag updates or deletion.
- Restrict the GitHub `npm-release` environment to release tags only, not
  branches.
- In [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/),
  configure `@rwjblue/pi-projects` for `rwjblue/projects`, workflow
  `release.yml`, environment `npm-release`.

## Retry safely

Rerun the failed GitHub workflow on the **same tag**; never move the tag or
try to replace a published version. The workflow checks SHA-256 digests and
skips already-published artifacts only if registry integrity matches.
