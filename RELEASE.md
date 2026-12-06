# Release Pi Projects

Push a protected version tag to publish. That tag is the release approval.
The release workflow tests the tagged commit, stages both workspaces as
JavaScript with declarations, and checks the resulting tarballs. The publish
job uploads those exact tarballs to npm with provenance; it doesn't compile.
The GitHub release comes from the changelog. To stage tarballs locally, run
`npm run pack:release -- dist` rather than packing the private source workspaces.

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
A single user-visible change can link to more than one PR.

Example syntax:

```markdown
- Reopen a saved worker without starting a new conversation. ([#123](https://github.com/example/repo/pull/123))
```

CI checks for a PR link on each bullet. Review the wording and check that
the links point to the PRs that made the change.

1. From a clean checkout, run `mise install --locked`, then
   `mise exec -- npm run release:prepare -- X.Y.Z`. Use the default
   [mise toolchain](mise.toml) and its bundled npm; the Node 22 environment
   is for compatibility testing only.
   It moves Unreleased into a dated entry, updates the compare links, and
   updates the package versions, exact worker pin,
   and lockfile. Use a stable SemVer version. Review the wording; edit the
   generated date if the release shifts to another day.
2. Open a PR for the changelog and version bump. Merge after CI passes.
3. When ready to publish, tag the merged commit on `main` as `vX.Y.Z` and push
   **just that tag**. For example, after fetching, check that `main@origin`
   is your release commit, then run:

   ```sh
   jj tag set --revision main@origin vX.Y.Z
   jj git push --remote origin --tag vX.Y.Z
   ```

   Check the **Release** workflow in Actions. It publishes the worker first, confirms its exact version and integrity are public, then publishes Projects.
4. Verify [npm provenance](https://docs.npmjs.com/generating-provenance-statements/)
   against the tag and test a clean public-registry install before changing
   any live defaults. The GitHub release notes come from that version's
   changelog entry; they aren't generated from commit subjects.

## One-time setup after bootstrap

- Protect `main`. For tags matching `v[0-9]*`, let the repository owner and
  collaborators with write access create tags. These personal repositories
  have no separate Maintain role; grant write access only to people trusted
  to release. Keep a separate update/deletion ruleset with no bypass actors,
  so release tags cannot be moved or deleted.
- Restrict the GitHub `npm-release` environment to release tags only, not
  branches, and remove its required reviewers. A maintainer's tag push
  is the only approval. Keep the environment restriction: GitHub OIDC is
  trusted only for this environment and this workflow.
- In [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/), configure
  both packages for `rwjblue/pi-projects`, workflow `release.yml`,
  environment `npm-release`. Enable **npm publish**; dist-tag management
  is not needed. Keep npm's token access restricted and, once bootstrap
  is done, revoke the token and remove `NPM_BOOTSTRAP_TOKEN`.

## Retry safely

Rerun the failed GitHub workflow on the **same tag**; never move the tag or
try to replace a published version. The workflow skips an already published
artifact only if its registry integrity matches the checked tarball. If the
bytes differ, stop and investigate. If the worker is already public, a rerun will continue to Projects after verifying the worker.
