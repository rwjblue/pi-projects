# Release Pi Projects

Only release with maintainer approval. Release Projects and its worker at the
same version, always **worker first**. GitHub stages the verified tarball;
it does not make it installable. A maintainer approves each stage on npm
with 2FA.

1. With Node 24 (at least 24.15) and npm 12.2.3, set both package versions to
   `X.Y.Z` and set Projects' dependency on `@rwjblue/pi-projects-worker`
   to exactly `X.Y.Z` (no range). Run `npm install --package-lock-only --ignore-scripts`
   at the root. Commit both manifests and the root lockfile. Run the
   [workspace and packed Rex checks](README.md#develop).
2. Merge via PR. Protect `main` and configure the GitHub `npm-release`
   environment for that branch only with a required maintainer reviewer. For
   each existing npm package configure [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
   for `rwjblue/pi-projects`, workflow `release.yml` and environment
   `npm-release`. Allow staging only, not direct publishing or dist-tag
   management.
3. After approval, tag the main commit as `vX.Y.Z` and push the tag. While
   that tag matches the tip, dispatch **npm release** from **main** with the
   tag and `mode: validate`. Review the workflow's release tarballs. This
   mode needs no npm credentials and does not stage anything.
4. With separate approval, dispatch from the same commit with
   `mode: stage`, `package: worker` and `bootstrap: false` (see below for
   first releases). Approve the environment deployment. In an interactive
   npm CLI session, find the matching stage with
   `npm stage list @rwjblue/pi-projects-worker`. Inspect it with
   `npm stage view <stage-id>` and check it against the workflow artifact;
   then run `npm stage approve <stage-id>` with 2FA. Check that
   `npm view @rwjblue/pi-projects-worker@X.Y.Z version` resolves from the public
   registry and verify that release's provenance.
5. Repeat with `package: projects`. The workflow verifies the worker's exact
   version is available before it stages Projects. **To resume** after a
   successful worker release, skip the worker dispatch and verify its version
   and provenance. If Projects is already staged, inspect and approve the
   existing stage instead of creating a second one. If `main` moved, don't
   move the tag or substitute a different worker under the same version;
   release the pair under a fresh lockstep version.
6. Check both exact versions' [provenance](https://docs.npmjs.com/generating-provenance-statements/)
   on npm: each source commit and workflow must match. Install only
   `pi install npm:@rwjblue/pi-projects@X.Y.Z` in a clean disposable Pi
   profile from the public registry and confirm the exact worker resolves.
   Local loopback tests cannot prove registry provenance. Do not change
   live settings until the released artifacts have been verified.

## First releases

Check both names with `npm view <package> version --registry=https://registry.npmjs.org`.
An unpublished name cannot have an npm trusted publisher yet. With separate
approval, create a short-lived granular npm token with the narrowest write
scope that can create the package under `@rwjblue`, **without** 2FA bypass.
Store it as `NPM_BOOTSTRAP_TOKEN` only in the protected GitHub environment.
Stage from that same workflow with `bootstrap: true`; it requests public
access and provenance. Approve each stage interactively with 2FA, still
worker first. Once the package exists, configure its stage-only trusted
publisher. Remove the temporary secret and revoke its token when done.
