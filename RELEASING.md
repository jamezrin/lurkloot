# Releasing Lurkloot

Label a pull request into `main`, inspect the candidate, and merge that pull request normally. A
generated release pull request carrying the version bump then opens against `main`; merging it starts
publication automatically, pausing for approval on the `production` environment. Do not create or
move tags by hand.

## Before you start: write the changelog

Release notes are rendered only from `packages/site/src/changelog.json`. Add the entry for the new
version to the branch being released before applying the label. Put it at the top and omit `date`;
Prepare release stamps it:

```json
{ "version": "1.6.0", "changes": [
  { "kind": "new", "text": "Added a feature." }
] }
```

For a release introduction, add an optional `"description"` string alongside `version` and
`changes`. Separate paragraphs with `\n\n`. The site, GitHub release and Firefox Add-ons notes
show it before the changes. Use plain text, GitHub handles like `@username` and full HTTPS links.
Omit the field for a changes-only release. Blank descriptions are ignored.

Firefox Add-ons accepts at most 3,000 characters of release notes. For a longer entry, add a
`"shortDescription"` string. It replaces the full notes there, followed by a link to the version on
the changelog page, and appears nowhere else. `pnpm release:check` fails when the Firefox
notes of the current version or an undated entry are over the limit.

Valid change kinds are `new`, `improved`, and `fixed`. If no entry exists, preparation creates an
empty entry. That intentionally permits build-only releases, but produces an empty release body.

## Normal release flow

1. Open the intended source pull request into `main`. For a normal release this is the `develop` to
   `main` promotion pull request.
2. Apply exactly one of `release/patch`, `release/minor`, or `release/major`. The label validates the
   version and builds a candidate. It does not modify the pull request it is applied to.
3. Review the exact candidate SHA and signing workflow before approving the
   `android-alpha` job for each candidate that includes Android, including the
   generated release branch. Candidate automation verifies the labelled head, publishes the signed extension artifacts and the
   standalone CLI archives, signed Android Alpha APK and unsigned desktop installers as the mutable `vX.Y.Z` GitHub **prerelease**, pushes GHCR `vX.Y.Z-rc` and `latest-rc`, and deploys the site to
   `next.lurkloot.pages.dev`.
4. Review and merge that pull request normally, with a **merge commit**.
5. Prepare release then cuts `release/X.Y.Z` from the resulting merge commit on `main`, commits the
   version in the root `package.json` (the only manifest that declares the application version),
   dates the changelog,
   opens a generated pull request into `main`, copies the release label to it, and rebuilds the
   candidate from the release branch. The
   generated pull request's diff is only the version bump and changelog date.
6. Review and merge the generated `release/X.Y.Z` pull request with a **merge commit**. Squash and
   rebase are blocked on `main`; the original `develop` commit SHAs remain in `main` history.
7. Release automatically checks out the merged `main` commit. Approve its `production` publication job. It promotes
   the `vX.Y.Z` prerelease to the latest release, publishing the extension artifacts it already
   carries rather than rebuilding them, retags the verified `vX.Y.Z-rc` GHCR manifest by
   digest, then publishes the Chrome Web Store, Firefox Add-ons and the production site.
8. A separate `sync` job then merges `main` directly into `develop` with the dedicated
   synchronization App, after the read-only `verify-sync` job checks the merged tree. It is also gated on `production`, so it
   asks for a second approval. That separation is deliberate: it verifies a tree that is not the one
   being released, and a failure there must leave a completed release plus one retryable job rather
   than wedge publication.

**Release** listens for closed pull requests into `main` using `pull_request_target`.
Only a merged same-repository `release/` pull request starts automatic publication.
[GitHub evaluates the deployment policy against the default branch](https://github.blog/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/),
so review the workflow on `develop` and the merge commit on `main` before approval.
Keep `develop` and `main` allowed on `production` for automatic runs and recovery.
Never allow `refs/pull/*/merge`. Both publication and sync use the resolved merge commit.

`workflow_dispatch` remains on **Release** only for idempotent recovery. A successful release does
not require a manual dispatch.

## Label lifecycle

- No recognized label means ordinary pull-request behavior.
- More than one recognized release label blocks preparation and posts an explanatory comment.
- Removing one label while another remains prepares the remaining selection.
- Removing the final release label comments that merging will no longer cut a release. Any candidate
  already published is left in place, because it may already be under review.
- The release branch is cut only when a labelled pull request merges. Closing one unmerged cuts
  nothing.
- Generated `release/*` pull requests carry their release label for promotion validation but are
  ignored as new preparation sources.
- Fork pull requests cannot prepare releases. In this public repository, native GitHub roles limit
  label application to users with triage-or-higher access; currently only `jamezrin` has that access.

## Candidate behavior

Candidate pointers are deliberately mutable:

- GitHub tag/release: `vX.Y.Z`, published as a prerelease
- GHCR image: `vX.Y.Z-rc`, also tagged `latest-rc`
- Site: `https://next.lurkloot.pages.dev`

Every push to a labelled head rebuilds and refreshes those targets, as does every generated
release-branch push, so the candidate always describes the commit that would be released rather
than whichever commit was current when the label went on. Ownership metadata binds
the candidate release to its pull request. While the candidate release object still exists, its tag
is moved to the commit being built — that is what makes the candidate mutable. A tag left behind
with no release object is recovered only when it points at the exact commit being published; at any
other commit it is rejected. Automation never modifies a stable release through the candidate path:
promotion clears the prerelease flag, and every later candidate build against that tag fails.

Only a generated release PR can supply the candidate for stable promotion.
Its successful `release candidate / ready` status links to the build run with
a `#reviewed=` fragment holding the SHA-256 of the attested file manifest,
the image digest and the ID of the image backup artifact. The read-only verification job checks the candidate's
asset policy. The publisher reads its changelog as JSON, uses trusted tooling
and checks the staged files against the attestation job's digest before upload.

Until promotion, Release reads that status from the merge commit's second parent.
Immediately before promotion it saves both digests and the backup ID in a separate
`release / verified assets` status on the merge commit. Once stable, a fresh dispatch
reads only that record, even if a candidate rerun has since failed.

The tag must still point to the reviewed head and the prerelease marker must
identify the merged PR. Release verifies the downloaded files and checks GitHub's
asset digests again before promotion. A different preview or a replaced manifest
stops promotion. Investigate the mismatch. Never move a tag manually.

While the release is still a prerelease, check the latest `release candidate / ready`
status on the exact release head. Restore the original reviewed artifacts only
if that status is successful and its digests match those artifacts. Restoring
files cannot clear a failed status. If the candidate run failed, fix the cause
and rerun the original candidate workflow for that head until it succeeds.

A rerun can produce different bytes even at the same commit. Treat a rebuild as
a new candidate.
Before merging the release PR or dispatching **Release** again, review the rebuilt
APK and its signing certificate, verify its checksum against `SHA256SUMS`, and
compare the manifest and image digests with the new successful
`release candidate / ready` record. Signing approval alone does not cover this
review. Once stable, use **Release** recovery without rebuilding the candidate.

The candidate pipeline writes all five required contexts directly to the generated release PR head:
the four build/verification contexts plus `release candidate / ready`. This is necessary because
GitHub intentionally suppresses new workflow events caused by the `GITHUB_TOKEN` that opens the PR.

Only the most recently completed site candidate matters. Concurrent candidates therefore share the
`next` deployment and the last successful deployment wins. The `latest-rc` image tag works the same
way.

## CLI image tags

These are the only tags to point people at on `ghcr.io/jamezrin/lurkloot-cli`:

| Tag | Moves when | Set by |
| --- | --- | --- |
| `latest`, `main` | a release is published | `release.yml`, after `production` approval |
| `vX.Y`, `vX` | a release in that minor or major line is published | `release.yml`, after `production` approval |
| `vX.Y.Z` | never | `release.yml`, after `production` approval |
| `latest-rc` | any candidate is built | `build-release-candidate.yml` |
| `vX.Y.Z-rc` | that version's candidate is rebuilt | `build-release-candidate.yml` |
| `develop` | `develop` is pushed to | `develop-image.yml` |

Each multi-arch image also has `-amd64` and `-arm64` tags, which `ghcr-retention.yml` needs: it
deletes untagged versions, and an image's per-arch manifests would otherwise be among them.
Releases before 2.0.0 used `X.Y.Z`, `X.Y`, `X` and `candidate-X.Y.Z`. Those tags stay in the
registry and no longer move.

## Parallel hotfix and normal candidates

Different versions may be prepared concurrently. For example, with `1.5.0` stable:

```text
release/1.5.1  <- patch candidate from a hotfix branch based on main
release/1.6.0  <- minor candidate from a develop snapshot
```

If `1.5.1` publishes first, `1.6.0` remains the correct minor version, but its old candidate does
not contain the hotfix. Merge the updated `main` into `release/1.6.0`, resolve manifest or changelog
conflicts by keeping version `1.6.0` and both changelog entries, and push. Do not rebase: merging
preserves the original development commit SHAs. The push rebuilds the candidate before it can merge.

If `1.6.0` publishes first, a pending `1.5.1` is invalid because releases cannot go backwards.
Re-prepare the hotfix as `1.6.1`.

Two pull requests may not own the same candidate version. The second preparation fails instead of
force-pushing over the first release branch.

## Stable publication

Stable publication operates on the exact merged commit and is idempotent:

- `vX.Y.Z` is created once and is never moved.
- The signed CRX, Chrome ZIP, Firefox ZIP, Firefox source ZIP, the five standalone CLI archives
  (`lurkloot-cli-X.Y.Z-<target>`, see below), the eight desktop installers
  (`lurkloot-desktop-X.Y.Z-<target>…`, see below), the signed Android Alpha APK and checksums are uploaded to the stable GitHub
  release.
- The GHCR `vX.Y.Z-rc` manifest built during candidacy is promoted by digest: the approved
  production job retags that exact manifest as `vX.Y.Z`, `vX.Y`, `vX`, `latest` and `main`, so the published
  image is the one the required checks passed against. Nothing is rebuilt on the normal path, and an
  existing `vX.Y.Z` digest is never replaced.
- Generated candidates archive all image platforms for 90 days in GitHub Actions.
  Release checks availability by digest before promoting GitHub. If missing, it
  restores the recorded artifact with digest preservation under a recovery tag and
  checks the reviewed digest again before publishing. If both copies are gone, stop.
  Before promotion, refresh the generated candidate and review it again. After
  promotion, restore the exact image from an independent backup before retrying.
  Only releases predating the recorded digests can rebuild OCI archives.
- Candidate publication waits for successful build attestations for the signed extension assets,
  CLI image digest and each included CLI archive, Android APK and desktop installer.
  Stable publication ships those same bytes. Verify a downloaded asset with
  `gh attestation verify <file> --repo jamezrin/lurkloot`, and the image with
  `gh attestation verify oci://ghcr.io/jamezrin/lurkloot-cli:vX.Y.Z --repo jamezrin/lurkloot`.
- Chrome Web Store receives the Chrome ZIP with `DEFAULT_PUBLISH`; Google publishes it automatically
  after review approval.
- Firefox Add-ons receives the Firefox ZIP on the listed channel, with the Firefox source ZIP, the
  reviewer notes in `packages/extension/amo/reviewer-notes.txt`, the changelog entry (or its
  `shortDescription`) as release notes, and desktop Firefox as its only application. Mozilla signs and publishes it after its own
  review (`scripts/amo.mjs`). A version that already exists is left in place and only its notes are
  refreshed (a refused refresh is a warning, not a failure), so a rerun is safe; a version number taken by an unlisted upload stops the step.
- The production site deploys to `https://lurkloot.jamezrin.com`.
- **Release** promotes the existing GitHub prerelease in place by clearing the prerelease flag
  and marking it latest. The release and its `vX.Y.Z` tag stay in place.
- `main` is merged directly into `develop` after local `pnpm verify` succeeds, in the separate
  `sync` job. The release is complete before it runs; nothing it does can unpublish anything.

Firefox Add-ons publication skips, with a log line, until `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`
exist on `production`. The listing has to be created by hand once before that; see "First
submission" in [docs/store-readiness.md](docs/store-readiness.md). Then generate the key under
**Tools -> Manage API Keys** on the Add-on Developer Hub, signed in as an author of the listing:

```sh
gh secret set AMO_JWT_ISSUER --env production --body "user:12345:67"
gh secret set AMO_JWT_SECRET --env production
```

### macOS runner capacity

On pushes to same-repository PRs into `main` with exactly one recognized release label,
`native-handoff.yml` compares the proposed merge tree with the candidate head tree. When
they match, it allows one minute for the candidate to report admission for that PR, push
and label after checking version ownership. Otherwise the direct CLI and installer matrices
run as usual. Missing or unavailable evidence also falls back to direct builds. Opening or
reopening a PR still runs the matching matrices. Rust tests run separately.

New pushes cancel superseded CLI builds. Labelled pushes can supersede earlier previews
for that PR, including retries. The final prerelease write can finish under its version lock
during normal cancellation. Forced termination can still require a manual rerun. Removing the last label leaves a running preview free to finish and report its result.
Release cuts and their generated candidates stay serialized in the `prepare-release` group.
Candidates for the same version queue across PRs. A source preview checks before building
and before publishing that no open or merged release PR has claimed the version.

`retry-macos.yml` uses the default branch's policy and an Actions write token to request failed-job
reruns. It waits one minute after the first attempt and two minutes if GitHub delivers another
completion event for the second attempt. It retries unassigned `macos-latest` and
`macos-15-intel` jobs together or separately. Each must have GitHub's hosted-runner
acquisition error. Any other failure except the dependent candidate gate
stops retries. It checks the open PR head again after the delay. A candidate needs the same single release
label and version recorded by its gate under current release policy, and a failed status pointing to that run. GitHub does not atomically
check the head when accepting a retry, so a push immediately after the final check can still
race the request. Forks, manual builds and production releases are
excluded. The policy allows at most two retries. If no further retry starts, check runner
availability before manually rerunning failed jobs.

### Standalone CLI executables

The candidate builds the standalone `lurkloot` executable (#1022) natively on each target.
The `cli` job runs `.github/workflows/build-cli-executables.yml` for Linux and Windows.
On both Macs the desktop job builds and smoke-tests the archive, uploads it under the same
`candidate-cli-<version>-<target>` name and copies the same build into the app with
`sidecar --skip-build`. Older trees without that option use the CLI job for all five targets.

The runners are `linux-x64` (`ubuntu-latest`),
`linux-arm64` (`ubuntu-24.04-arm`), `macos-arm64` (`macos-latest`), `macos-x64`
(`macos-15-intel`) and `windows-x64` (`windows-latest`). Each runner overlays the candidate
version, runs `pnpm --filter @lurkloot/cli build:executable`, smoke-tests the archive with
`packages/cli/scripts/smokeExecutable.mjs` (no Node on `PATH`: `serve` must answer `/v1/accounts`
and `/`, a Kick request through each of the shipped `impit/` and `cycletls/` is a warning when
Kick challenges the runner, and with either folder moved away `serve` on that library must stop
naming it while `serve` on the other still starts, and `cycletls/` must hold only CycleTLS's Go
binary, its `LICENSE` and `NOTICE`), and uploads it. The build itself fails if third-party GPL JavaScript is
in the executable's bundle or beside it (#1031). The executable is a copy of the runner's Node 24 binary, ad-hoc signed on
macOS and unsigned on Windows.

`attest` attests the archives, and `publish` adds them to the extension's assets and rebuilds
`SHA256SUMS` over all of them, so the stable release promotes them like any other asset and
`assert-assets` requires all five. Their names come from `cliExecutableTargets` in
`scripts/release/pipeline.mjs`, which the build script also reads.

`publish` adds only the archives that the trusted ref's `expectedReleaseAssets` lists. A label-time
candidate built against a `main` from before the archives existed therefore publishes without them,
with a warning if the archives were built. Its release branch candidate uses the merged `main`,
which expects all five once standalone CLI support has landed there.

A hotfix based on `main` can use the newer workflow from the default branch while its checkout
still predates `packages/cli/scripts/buildExecutable.mjs`. In that case the `cli` job succeeds
without building or uploading archives, and `attest` and `publish` skip their CLI downloads. The
candidate and the prepared release branch can publish as long as the trusted asset list expects no
CLI archives. If it expects any, missing archives still fail publication.

The standalone CLI workflow runs on pull requests that touch `packages/cli`, `packages/core`,
`packages/shared`, `packages/locales`, `packages/app-ui`, `packages/ui`, the lockfile, the
asset list or the workflow itself, so a change that breaks one target shows up before release.

### Android Alpha

The candidate calls `build-android.yml` at the candidate SHA with the release
version. A separate signing job without a checkout checks the package ID,
version name and code, signs the aligned APK and pins the certificate. Restrict
`android-alpha` to the default branch (`develop`) with `jamezrin` as required
reviewer. The release PR must target `main` in the same repository.
[GitHub evaluates the workflow ref and environment policy](https://blog.github.com/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/)
against the default branch for `pull_request_target`. Update the environment
rule if the default branch changes. Never allow PR merge refs. Approve only
after reviewing the candidate source and workflow. This approval is separate
from stable publication.

The `android-test` environment allows `refs/pull/*/merge`, `develop` and `main` for PR
and manual builds. It has its own key and package ID. Treat its key as
accessible to first-party PR authors. Never put Alpha credentials there or
in repository secrets. Each environment stores a base64 PKCS#12 and password.

Keep the two Alpha secret names declared and forwarded through both reusable
workflow calls, just like `CRX_PRIVATE_KEY`. The caller has no Alpha values.
Only the approved `android-alpha` signing job resolves them. A successful
direct Test build does not exercise this path.
See [Android signing](packages/android/README.md#signing-for-maintainers) for
the certificate and backup requirements. The key must stay the same for
in-place updates from signed Alpha builds.

The reviewed asset is `lurkloot-android-X.Y.Z.apk`. Both release stages require
it and the stable job verifies its checksum before promoting it unchanged.
Candidate publication and stable promotion use the same per-version concurrency
group from download or ownership check through the last asset change. Keep the
two group names in sync. Test APKs from pull requests stay separate.

The pending job reads the trusted checkout’s expected asset list before
requesting Alpha signing. When that list excludes Android (a pre-Android
hotfix or the first source preview against an older `main`), the workflow
skips APK production, approval, downloads and attestation even if the source
already has the package.

The generated release PR opens only after the source PR merges into `main`.
Its first build uses that merge commit for the trusted asset list. A corrective
push uses the generated PR's base on `main`, which already includes that merge.
Both therefore require the APK for the first Android release. If `main` advances,
check the updated base policy before refreshing. The release head cannot opt
out of signing. When the list requires Android, a missing package
or failed signature blocks publication. The release branch’s own asset list
must also accept the final set. Before merging the generated
release PR, confirm its prerelease includes the signed APK and matching checksum.

Test upgrades on a disposable emulator or spare device with test accounts.
Install an older signed Alpha, set a preference and take a snapshot before
installing the candidate. Verify that both the accounts and preference survive.
A candidate shares Alpha’s private data. If it never ships, Android can refuse
a downgrade and the checker offers only newer stable releases. Restore the
snapshot or install a corrected Alpha with the same or higher version code.
Uninstalling deletes local accounts and settings.

Release selection checks the Android version code before starting the build.
Minor and patch components must each fit in three digits. After `1.2.999`,
choose `release/minor` for `1.3.0`. After `1.999.999`, choose `release/major`
for `2.0.0`. The policy never changes a requested bump automatically. The
highest supported version is `2100.0.0` (code 2,100,000,000).

### Desktop installers

The candidate's `desktop` job calls `.github/workflows/build-desktop-installers.yml` (#1025). Each
runner overlays the candidate version, builds the standalone CLI for its own machine as the app's
sidecar (`pnpm --filter @lurkloot/desktop sidecar`), bundles it with `tauri build`, and renames the
installers with `packages/desktop/scripts/collectInstallers.mjs`:

| Target | Runner | Installers |
| --- | --- | --- |
| `windows-x64` | `windows-latest` | `-setup.exe` (NSIS), `.msi` and the `-portable.zip` |
| `macos-arm64` | `macos-latest` | `.dmg`, plus the `.app.tar.gz` update |
| `macos-x64` | `macos-15-intel` | `.dmg`, plus the `.app.tar.gz` update |
| `linux-x64` | `ubuntu-22.04` | `.AppImage` and `.deb` |
| `linux-arm64` | `ubuntu-22.04-arm` | `.AppImage` and `.deb` |

Linux builds on Ubuntu 22.04 because an AppImage needs at least its build machine's glibc, and the
`.deb` its WebKitGTK. Each leg then checks the sidecar is inside its installers: in the `.deb` and
the extracted AppImage with its executable bit, in the mounted `.dmg` with `codesign --verify`, and
in an administrative extraction of the `.msi`, the 7-Zip listing of the NSIS `-setup.exe` and the
extracted `-portable.zip` (with its `portable.txt` marker), and in the listing of the macOS `.app.tar.gz` (with no `._` files). A leg takes about 10 to 20 minutes, most of it the
Rust release build and the CLI build, and the legs run in parallel with the `cli` job.

The installers are **unsigned**. macOS builds are ad-hoc signed (`signingIdentity: "-"` in
`tauri.conf.json`), which Apple silicon needs to run them at all, but Gatekeeper still asks the user to
allow the first launch under System Settings → Privacy & Security, and Windows SmartScreen asks once
too. The user guide's "Install the desktop app" page walks through both.

The macOS app is in beta. After uploading the installers, each Mac installs its own `.dmg` and
runs `packages/desktop/scripts/smokeMacos.mjs` (start, close and reopen the window, launch at
startup, quit). On direct PR and manual builds this test is required and has a 20-minute limit.
Candidates allow four minutes and warn on failure. Review the `desktop-smoke-<target>` logs
before release. Older candidate trees without the smoke script skip this step.

The names come from `desktopInstallerTargets` in `scripts/release/pipeline.mjs`. `publish` adds them
under the same trusted-asset rule as the CLI archives, `attest` attests them, and `assert-assets`
requires all eleven (the eight installers, the Windows portable zip and the two macOS updates).

The portable zip is no Tauri bundle. `collectInstallers.mjs` packs the `lurkloot-desktop.exe` that
`tauri build` compiled, as `Lurkloot\Lurkloot.exe`, with the `sidecar\` folder beside it (an
uninstalled executable's resource folder is its own) and `portable.txt`. That marker turns the app's
updater off, so the zip is never an update and has no `latest.json` entry. A checkout without `collectInstallers.mjs` builds nothing, like the CLI job.

A release branch's candidate (`release_branch: true`, from Prepare release and from pushes to
`release/*`) must publish the asset list of its own tree, not only the trusted one, because
Release checks the merged tree's list. A release branch that picked up new assets while `main`
still expects the old set therefore fails its candidate instead of passing and then failing at
Release. A label-time candidate keeps the warning-only behavior. Prepare release stages the
desktop Cargo files only when the checkout has them, so a hotfix cut from a `main` older than the
desktop app still works.

The release PR's bump includes the desktop version. `tauri.conf.json` reads it from the root
`package.json` by path, and `scripts/release.mjs prepare` also writes it into
`packages/desktop/src-tauri/Cargo.toml` and that crate's `Cargo.lock` entry, which Prepare release
commits with the rest. `scripts/release.mjs check` fails when either differs from the root or
`tauri.conf.json` stops pointing at it.

The installer workflow runs on pull requests that touch `packages/desktop`, the asset list or the
workflow itself.

### Desktop updates

The desktop app updates itself from GitHub releases with Tauri's updater (#1028). It reads
`https://github.com/jamezrin/lurkloot/releases/latest/download/latest.json`. GitHub's latest
release is never a prerelease, so a candidate never feeds the updater. Each update is one of the
reviewed assets: the AppImages, the `.deb`s, the `.msi`, the NSIS `-setup.exe` and the macOS
`.app.tar.gz`, never the Windows portable zip, which does not update itself. The app takes only the kind it was installed with, so its `latest.json` entry is
`{os}-{arch}-{kind}`, never the bare `{os}-{arch}`.

The approved `publish` job signs them. After `assert-assets` it installs the Tauri CLI
(`pnpm install --filter @lurkloot/desktop`) and runs
`scripts/release/cli.mjs updater-assets`. That signs a copy of each update with
`tauri signer sign --app-version X.Y.Z`, binding the signature to its version, and writes
`latest.json`. The `.sig` files and `latest.json` go up with `gh release upload --clobber` before
promotion, so `latest.json` is in place the moment the release becomes latest. These files are the
only assets the stable release carries beyond the candidate's.

A rerun strips them from the downloaded release (`strip-updater-assets`) before checking the
reviewed set. It signs again only while the release is still a prerelease, which nothing reads
yet. Once the release is stable its `latest.json` is live, so a rerun keeps the published files. A
stable release without `latest.json` is the one exception, and gets signed then. A recovery of a
release older than the updater (no `scripts/release/updater.mjs` in its tree) skips these steps.

The app checks the signature on every download, against `plugins.updater.pubkey` in
`tauri.conf.json`. With `requireSignedVersion` it also refuses a signature made for another
version, so a forged `latest.json` cannot pair a newer version number with an older signed
release. A tampered file fails verification and nothing is installed. The signature covers a
file and its version, not the manifest's platform keys: a forged manifest could still point one
installer kind's key at another kind's signed file of the same version. Tauri installs whatever kind
the downloaded bytes are, so that file would install the same, genuine version.
`packages/desktop/src-tauri/tests/updater_key.rs` checks that the configured public key verifies a
fixture signed with the release key, so a wrong key fails CI rather than every install.

The key pair is minisign, made with `pnpm --filter @lurkloot/desktop tauri signer generate`. The
private key and its password are the `production` secrets `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Keep an offline backup. If the private key is lost, no
installed app can update again until its user reinstalls by hand.

To rotate the key:

1. Generate the new pair. Put the new public key in `tauri.conf.json`, sign a new
   `tests/fixtures/updater-key-check.txt.sig` with the new private key, and release that version
   still signed with the **old** key, which installed apps trust.
2. Once that release has been out long enough for most installs to take it, replace the two
   `production` secrets with the new private key and password. Every later release is signed with
   the new key.

An app that skipped the rotation release cannot verify updates signed with the new key; its user
installs the new version by hand once.

## Branch model

- Ordinary feature and fix pull requests into `develop` use squash merge.
- After reviewing an ordinary `develop` pull request, maintainers may queue a squash merge with
  `gh pr merge <number> --auto --squash`. GitHub merges it when the required checks pass. If the
  checks have already passed, the command merges immediately. GitHub's auto-merge switch applies
  repository-wide, so do not queue release or hotfix pull requests into `main`; merge those manually
  after reviewing the candidate and version bump.
- Release and hotfix pull requests into `main` use merge commits.
- Rebase merging is disabled repository-wide.
- Force pushes and deletions remain blocked on both protected branches.
- The dedicated synchronization App may bypass only the `develop` pull-request requirement so it
  can fast-forward or merge `main` directly after publication.
- The general GitHub Actions App is not a bypass actor.

The direct synchronization is a fast-forward when `develop` has not advanced. When it has advanced,
the sync creates a merge commit, verifies the combined tree, and pushes it. A conflict aborts before
any remote update.

## Environments and credentials

The release workflows use these environments.

| Environment | Approval | Credentials and purpose |
| --- | --- | --- |
| `android-test` | none | `ANDROID_TEST_KEYSTORE` and `ANDROID_TEST_PASSWORD` for Test only |
| `android-alpha` | `jamezrin` | `ANDROID_ALPHA_KEYSTORE` and `ANDROID_ALPHA_PASSWORD` for the signed Android Alpha |
| `preview` | none | `CRX_PRIVATE_KEY`; candidate signing, candidate GHCR, preview site |
| `production` | `jamezrin` | CWS, AMO and sync App credentials; stable publication and the `develop` synchronization, approved separately |

Restrict both `preview` and `production` to `main` and `develop`. GitHub evaluates
[`pull_request_target` deployments against the default branch](https://github.blog/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/),
so candidate signing needs `develop` even for a release PR into `main`. Only approve reviewed workflow
commits. The stable release runs from `main`; recovery fixes can run from `develop`.
Keep `CWS_PUBLISHER_ID` and `CWS_EXTENSION_ID` as repository variables.

Store `CRX_PRIVATE_KEY` only in `preview` and `CWS_SERVICE_ACCOUNT_JSON` only in
`production`. Back up the original CRX key. Replacing it changes the extension ID.
Before migrating, compare its public key with the CRX header from the latest release,
check the service account against the live Web Store listing, and confirm both environment
secret names before removing repository copies.

Cloudflare migration: `CLOUDFLARE_ACCOUNT_ID` identifies the account. The shared repository
`CLOUDFLARE_API_TOKEN` remains a temporary fallback. Set a distinct `CLOUDFLARE_API_TOKEN`
in each environment. Environment secrets take precedence. Verify both deployments, then
remove the repository token and revoke it at Cloudflare. Separate tokens allow independent
rotation. Both branches use the same Pages project, so separate tokens alone cannot
guarantee that preview credentials cannot write production. Use separate projects with
independently restricted access for that guarantee.

The production environment additionally requires:

- `RELEASE_SYNC_APP_ID`
- `RELEASE_SYNC_APP_PRIVATE_KEY`
- `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`, once the Firefox Add-ons listing exists (optional until then)
- `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, the desktop updater's signing key (see "Desktop updates")

## One-time dedicated App setup

The settings template is `docs/github-apps/release-sync-manifest.json`. GitHub requires the owner to
authorize App registration; a workflow cannot create this identity for itself.

1. In GitHub, open **Settings -> Developer settings -> GitHub Apps -> New GitHub App**.
2. Use the template name and URL, disable the webhook, keep the App private, grant repository
   `Contents: Read and write`, and subscribe to no events.
3. Install the App only on `jamezrin/lurkloot`.
4. Record the numeric App ID and generate one private key PEM.
5. Store them on the protected environment:

   ```sh
   gh secret set RELEASE_SYNC_APP_ID --env production --body "APP_ID"
   gh secret set RELEASE_SYNC_APP_PRIVATE_KEY --env production < release-sync.private-key.pem
   ```

6. Preview the ruleset migration, then apply it using the App ID:

   ```sh
   export GITHUB_REPOSITORY=jamezrin/lurkloot
   export GH_TOKEN="$(gh auth token)"
   node scripts/release/cli.mjs configure-repository --sync-app-id "APP_ID"
   node scripts/release/cli.mjs configure-repository --sync-app-id "APP_ID" --apply true
   ```

Apply mode checks preview deployment policies first. Remove any legacy `release/*` or
`hotfix/*` grants before applying. Once the preview allowlist is verified, setup
enables merge+squash, disables rebase, creates and reads back both active rulesets, and
only then removes the conflicting classic protections. It refuses to run without a positive App ID.

## Repository policy after migration

`main release history` targets `main` and requires:

- pull requests merged with `merge` only;
- `verify`, `extension / build`, and both Docker architecture checks;
- `release candidate / ready`, reported against the PR head by trusted workflow code;
- branches up to date with `main` before merge;
- no deletion or force push;
- no bypass actors.

`develop squash history` targets `develop` and requires:

- pull requests merged with `squash` only for ordinary actors;
- the four ordinary validation/build checks and strict up-to-date policy;
- no deletion or force push;
- only the Lurkloot Release Sync App as an always-allowed bypass actor.

Keep secret scanning, push protection and Dependabot alerts enabled. The repository
default workflow token remains read-only. GitHub combines PR creation and approval in
one setting. Release preparation needs creation for its generated PR. No workflow
should approve PRs.

Pin every external action, including GitHub-owned actions, to a full commit SHA with the
version in a trailing comment. Renovate updates the pins.

## Recovery

- Preparation failure: fix the cause and remove/reapply the release label.
- Candidate failure: rerun the failed workflow or push the corrected release branch.
  Review the rebuilt artifacts and digests again before promotion.
- Stable failure after merge: fix the external/configuration problem and manually dispatch
  **Release**. Matching completed steps are no-ops. When the workflow YAML itself needs a fix,
  merge the workflow fix into `develop` and dispatch from there; publication still resolves the merged release commit.
  A Chrome Web Store `does not meet the requirements` rejection after new permissions usually means
  the Developer Dashboard Privacy tab is stale — paste the current justifications from
  `docs/store-readiness.md`, save, then re-dispatch.
- Release merged but never approved, then re-cut: dispatch **Release**, do not re-apply a release
  label. `main` already carries the bump, so preparation has an empty commit and no pull request to
  open; it detects that and comments with this instruction. The tag is fine — a still-prerelease tag
  is moved rather than rejected — and a dispatch resolves the merged release commit and publishes
  from it.
- Existing stable tag at another SHA: stop and prepare a new version. Never move it.
- Sync failure: publication is complete. If verification failed or a branch moved,
  rerun `verify-sync` and its dependent `sync` job. If only authentication failed and
  the branches are unchanged, rerun `sync` alone. If the push reached `develop` but the job stopped
  before finishing, rerun both jobs: `sync` alone rejects the moved branch, while a fresh
  `verify-sync` records that `develop` already contains `main`. The push requires production approval.
- Sync conflict: merge `main` into `develop` locally, run `pnpm verify`, and push with the dedicated
  App credential; alternatively use a one-off reviewed synchronization PR. Do not disable branch
  protection.
- Missing App configuration: the credential check is the first step of publication, so the job
  fails before anything is published. Add the two production secrets and rerun Release.

- Firefox Add-ons failure: the step runs after the Chrome Web Store and before the site deploy, so
  an AMO outage or rejection leaves the site on the previous version. Rerun the `publish` job; every
  earlier step is idempotent, and AMO keeps a version that was already created. A validation error
  names the file and line; fix it in a new patch release, since a version number cannot be reused.

The Chrome Web Store intentionally trails the GitHub release while Google reviews the submission.
There is no polling, cancellation, or rollback workflow.
