# Releasing Streamix

Streamix publishes **one** npm package, `@epikodelabs/streamix`. The Angular,
React, and Vue integrations are secondary entry points of that package, not
separate npm packages.

Releases use npm **staged publishing**. GitHub Actions builds and stages a
release, but the package is not public until a maintainer reviews and approves
it on npm with 2FA. Direct `npm publish` is intentionally not enabled, and the
workflow does not need an `NPM_TOKEN` secret.

The pipeline has two workflows:

1. [`.github/workflows/release.yml`](https://github.com/epikodelabs/streamix/blob/main/.github/workflows/release.yml)
   runs on a release tag. It builds, tests, packs, attests, and runs
   `npm stage publish`.
2. [`.github/workflows/finalize-release.yml`](https://github.com/epikodelabs/streamix/blob/main/.github/workflows/finalize-release.yml)
   is run manually after the staged version is approved. It verifies the live
   registry bytes, registry signatures, npm provenance, and GitHub artifact
   attestation, then creates the GitHub Release.

```
tag push ──> release.yml ──> npm stage ──> maintainer approves on npm
                                                   │
                                                   v
                              finalize-release.yml ──> GitHub Release
```

npm only generates provenance when the GitHub repository is public and the
published package is public. The workflow checks the repository and stages
with `--access public --provenance`.

## What a release produces

- A tarball built by GitHub Actions from the tagged commit.
- npm provenance (Sigstore), requested explicitly when staging.
- A GitHub artifact attestation (SLSA build provenance) for the tarball.
- A staged npm release that a maintainer approves with 2FA.
- After approval, a GitHub Release containing the tarball, `SHA256SUMS`, and
  the Sigstore attestation bundle.
- No long-lived npm automation token.

## One-time setup

### 1. Configure npm Trusted Publishing

On npmjs.com, open the settings for `@epikodelabs/streamix` and add a GitHub
Actions trusted publisher:

| Field | Value |
| --- | --- |
| Organization | `epikodelabs` |
| Repository | `streamix` |
| Workflow filename | `release.yml` |
| Environment | `npm-publish` |

The workflow filename must include the extension and must match exactly. The
environment is optional; if you leave it blank in npm, remove
`environment: npm-publish` from the stage job. If you set it, create the GitHub
environment with the same name.

Leave **direct `npm publish` unchecked**. `npm stage publish` is always allowed
for a trusted publisher, so no direct-publish opt-in is needed. The workflow
uses only `npm stage publish`.

Notes:

- A new trusted publisher configuration must be used within two days of
  creation.
- Existing configurations cannot be edited; delete and recreate one if the
  repository, workflow, or environment needs to change.
- Do not create an `NPM_TOKEN` secret for releases.
- After the first staged release works, disallow token-based publishing in the
  package settings and revoke unused automation tokens.

### 2. Protect the release environment and tags

1. In **Settings → Environments**, optionally create `npm-publish` and add
   required reviewers. This gates who may stage a release. Publication is
   still gated separately by npm's staged approval.
2. Add a tag ruleset that prevents release tags from being deleted or
   force-pushed. Only maintainers should be able to create `<version>` tags.
3. Enable **immutable releases** in the repository settings, if available, so
   release assets and tags cannot be modified after publication.
4. Ensure Actions are allowed to request `contents: write` so
   `finalize-release.yml` can create the GitHub Release, and `actions: read` so
   it can download the staging run's artifacts.
5. Keep workflow artifacts for at least as long as approval may take. The
   staging workflows retain them for 30 days.

### 3. Keep the repository URL exact

`projects/libraries/streamix/package.json` must declare:

```json
"repository": {
  "type": "git",
  "url": "https://github.com/epikodelabs/streamix.git"
}
```

npm matches this against the publishing repository. The release workflow also
checks it before building.

## Cutting a release

1. Update the version in **both** places and keep them identical:
   - `package.json`
   - `projects/libraries/streamix/package.json`
2. Update `projects/libraries/streamix/CHANGELOG.md`: replace
   `## Unreleased` with `## <version> - YYYY-MM-DD`. The workflow refuses to
   package a version that has no changelog heading.
3. Run `npm install --package-lock-only` so `package-lock.json` records the new
   root version, and commit the lockfile.
4. Open a pull request, let CI pass, and merge to `main`.
5. Tag the merged commit and push the tag:

   ```bash
   git checkout main
   git pull
   git tag <version>
   git push origin <version>
   ```

   Tags without a `v` prefix are the repository convention. The workflow also
   accepts `v<version>`.

6. If the `npm-publish` environment has required reviewers, approve the staging
   job.

The staging workflow runs lint, typecheck, the package build, the browser test
suite, and the full adapter infrastructure suite (Angular, React, and Vue
compilers, builders, Vite plugins, editors, and SSR). It packs `dist/streamix`,
verifies every export and builder target, checks the changelog heading,
generates the GitHub build attestation, and stages the tarball with npm.

### Approving the staged release

After the staging workflow succeeds, review the staged package:

- On npmjs.com, open the package's **Staged Packages** tab.
- Or use the npm CLI (requires npm CLI 11.15.0+ and Node 22.14.0+, which the
  workflow pins; 2FA is required only for approval/rejection):

  ```bash
  npm stage list
  npm stage view <stage-id>
  npm stage download <stage-id>
  npm stage approve <stage-id>
  ```

The `npm stage publish` output in the workflow run summary may include the
stage ID. Approval is disabled while npm is still validating the package
(including malware scanning). The dist-tag chosen at staging (`latest` or
`next`) is fixed; changing it requires rejecting and restaging.

### Creating the GitHub Release

After npm publishes the approved version, run the finalize workflow with the
tag and the staging run ID. The run ID is in the staging run URL and in the
workflow summary:

```bash
gh workflow run finalize-release.yml \
  -f tag=<version> \
  -f run_id=<staging-run-id>
```

The finalize workflow checks out the tag, downloads the original tarball,
checksums, and attestation bundle from the staging run, verifies that the
published registry bytes are identical to the release artifact, checks the
registry signatures and npm provenance, verifies the GitHub build attestation,
and creates the GitHub Release.

## Dry runs and retries

- Run the staging workflow manually on a branch to rehearse everything except
  staging:

  ```bash
  gh workflow run release.yml --ref main
  ```

  The build/verify job still packages and uploads the tarball as a workflow
  artifact. Dispatching on a tag with `stage=true` runs the staging path:

  ```bash
  gh workflow run release.yml --ref <tag> -f stage=true
  ```

- If staging fails, fix the cause and re-run the workflow. If a version is
  already staged, approve or reject the existing stage first, or bump the
  version.
- If the version is already published, the stage job detects it and skips
  `npm stage publish`; the finalize workflow can still create the GitHub
  Release.
- If finalization runs before npm approval, `verify-registry` waits up to 10
  minutes and then fails. Re-run the finalize workflow after approval.
- Never move a published tag to another commit. Bump the version instead.

## Verifying a release

For a published version:

```bash
# Registry integrity and npm provenance metadata
npm view @epikodelabs/streamix@<version> dist.integrity dist.attestations

# Registry signatures and provenance for an installed copy
npm audit signatures

# GitHub build attestation for the release tarball
gh attestation verify epikodelabs-streamix-<version>.tgz \
  --repo epikodelabs/streamix
```

The finalize workflow performs the same registry byte comparison, signature
check, provenance check, and GitHub attestation verification before creating
the release.

## Reproducibility

The workflow pins Node `22.22.3` and npm `12.2.3`, installs from the committed
lockfile with `npm ci`, disables dependency caching, and sets
`SOURCE_DATE_EPOCH` to the tagged commit time. These controls make the build
inputs reproducible; they do not guarantee byte-for-byte reproducible output
from ng-packagr.

The workflows use first-party GitHub actions at stable major versions. If your
policy requires commit-SHA pinning for actions, pin those `uses:` lines and let
Dependabot update them.

Provenance proves which repository, commit, and workflow produced the tarball;
it does not prove that the source is safe or that the build is reproducible.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `ENEEDAUTH` | Trusted publisher fields do not match the workflow. Check organization, repository, workflow filename, and environment. They are case-sensitive. |
| Staging says validation is pending | npm is still scanning the package. Approval stays disabled until validation completes. |
| `npm stage publish` rejects the version | The version is already published or already staged. Approve/reject the existing stage or bump the version. |
| Finalize cannot find the version | The staged version has not been approved yet, or the registry is still propagating. Re-run finalize after approval. |
| Finalize reports no npm provenance | The package was staged without `--provenance` or published outside the staged workflow. Reject/restage or bump the version. |
| Finalize cannot download artifacts | The staging run's artifacts expired (30 days) or the run ID is wrong. Artifacts cannot be recreated from a later build without changing the release artifact. |
| Registry integrity does not match the release artifact | The tag was reused after a rebuild. Bump the version. |
| GitHub Release job receives 403 | Workflow permissions are read-only. Allow `contents: write` or use a GitHub App token. |
