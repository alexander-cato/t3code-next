# Release Runbook

## Personal fork desktop releases

In `alexander-cato/t3code-next`, set the repository variable `FORK_RELEASE_ENABLED=true` to build candidates (a signed Apple Silicon app and a Linux x64 CLI archive) alongside push CI on protected `main` and check for promotion at 17 and 47 minutes past each hour (UTC). Removing the variable or setting it to `false` pauses new automatic builds and promotions. Manual candidate builds, promotion, and rollback remain available. Both release paths honor the `fork-release` environment's protection rules.

**Fork nightly desktop** starts on CI's `workflow_run.requested` event. It pins the verified main tip at planning time. A newer merge can start its own build without cancelling one already planned. After both builds finish, the `candidate` job checks the latest push CI for that exact commit and triggering run ID, waiting up to ten more minutes if needed. Only success allows attestation and candidate upload. The early-build job accepts only a successful automatic run's matching attempt. Promotion checks push CI again after soak.

Automatic builds skip changes limited to CI, documentation, tests and known development tools. The planner compares against the latest public nightly and a newer successful automatic candidate on the same main history. A candidate can cover pending changes only while its artifact is available and its notes still match the current public baseline. If an older build is running and only internal files changed since its source, the Linux planner waits up to twenty minutes and checks again. A shipping change starts packaging without waiting. Release notes always start at the public release.

Every successful CI completion, including the first attempt, waits for any packaging of the same commit to finish. It starts a recovery build only if the commit is still current and still needs a candidate. This covers delayed CI metadata, a first success after the ten-minute wait, and successful reruns. A manual candidate requires passing CI even with `force=true`.

Each scheduled check first resumes pending verification of the current public nightly. Otherwise it chooses the newest eligible CI-built candidate after its six-hour soak. For new publications it skips expired artifacts, published tags, withdrawn versions and their source commits, and candidates whose notes describe a different release baseline. If two candidates share a baseline, promoting one makes the other stale. The next eligible push builds against the new baseline. To release the current source without waiting for another push, dispatch `operation=candidate` on `main` and promote that run after its soak. Manually staged candidates only publish through manual promotion. Set `force=true` on a candidate dispatch to rebuild the currently released source or include workflow-only changes.

The Mac and Linux builds run side by side. A failed Mac build withholds the candidate. A failed Linux build shows as a failed job, and the candidate goes ahead with the Mac files only, without `SHA256SUMS`. Pull requests that change how the Linux archive is built run that build too. A release with the archive carries it as `t3-<version>-linux-x64.tar.gz` with `SHA256SUMS`, the names `scripts/install.sh` requests. `SHA256SUMS.txt` has the same content for existing consumers. Installers still default to upstream's releases; to install a fork nightly, set `T3CODE_RELEASE_BASE_URL=https://github.com/alexander-cato/t3code-next/releases/download` and `T3CODE_VERSION` to the exact version.

Download the candidate from its Actions run. Try the DMG and review `release-notes.md` before promoting. The workflow launches both the signed DMG and the ZIP against the migration fixture, then attests the source, release notes, and payload checksums in `source.json`. Use a `Release-Note: <user-facing change>` trailer to prioritize a highlight or `Release-Note: none` to omit a commit.

To promote manually after six hours, pass the exact candidate run ID. Artifacts are available for 14 days.

```sh
gh workflow run fork-nightly-desktop.yml -R alexander-cato/t3code-next --ref main \
  -f operation=promote -f run_id="$CANDIDATE_RUN_ID"
```

Promotion checks the attestation and notes baseline, then stages a GitHub draft and checks each upload against its verified digest before publishing. Publication records pending feed verification in a hidden release-note comment bound to the release ID, source, candidate run and attempt, and asset digests. The workflow marks it verified after checking the public Atom feed, manifest, and download sizes. If those checks fail, the scheduler retries them on the same release without downloading the original build or changing its uploads. It can also recover a release published before verification records existed if its exact CI candidate is still available. To retry a specific interrupted draft or repeat public checks manually, dispatch promotion with the original candidate ID.

A Mac can take candidates before their soak ends. CCode Nightly treats `early-builds` in its CCode home (`~/.t3-fork` by default) as an update feed and offers any newer build there through the normal update button. A job outside this repository fills the folder; it must verify the candidate's attestation, then write the ZIP before `nightly-mac.yml`. Add the attested `release-notes.md` to the manifest as `releaseNotes` and keep its Source link. The desktop updater uses that commit and the installed bundle's commit to get changes for an early update, since the candidate's notes can start at an older public nightly. Rolling back a nightly does not clear the folder.

GitHub can require **Workflows: write** to create a tag for a soaked commit after workflow files change on `main`. For this case, configure `FORK_RELEASE_TOKEN` in the protected `fork-release` environment with a repository-scoped token that grants **Contents: write** and **Workflows: write**. The default Actions token handles promotion when GitHub permits the tag.

Withdraw the current nightly by specifying its exact tag. The workflow verifies an earlier nightly's public downloads, returns the withdrawn release to draft, removes its tag, then checks that the earlier nightly is served. This requires mutable releases and a deletable nightly tag. If interrupted, run the same command again. Machines that already installed the withdrawn build need a newer fixed release or a manual reinstall with compatible user data.

```sh
gh workflow run fork-nightly-desktop.yml -R alexander-cato/t3code-next --ref main \
  -f operation=rollback -f tag="$BAD_NIGHTLY_TAG"
```

## Upstream release workflow

Unified release workflow: `.github/workflows/release.yml`. Beta is a product label, not a release channel—channels remain `stable` and `nightly` (plus `preview` for maintainer test builds). Changing the label strands macOS installs older than `keepMacAppName` in `DesktopUpdates.ts`: they are renamed and do not relaunch, so wait until few remain.

## Channels and triggers

- **Stable (`channel=stable` on `main`, or pushing a `vX.Y.Z` tag):** Manual dispatch promotes the commit from the **highest published nightly version** using its base version unless overridden. Pushing a `vX.Y.Z` tag ships that exact commit. Finalization commits version bumps to `main` using `RELEASE_APP_ID` / `RELEASE_APP_PRIVATE_KEY`.
- **Nightly (scheduled every 30 min when new commits exist and >=6 h elapsed, or manual `channel=nightly` on `main`):** Publishes a GitHub prerelease, `nightly` desktop updater channel, `nightly` npm dist-tag, hosted `nightly` web alias, and marketing site. Does not bump versions on `main`.
  - Pause/resume automatic nightlies: `gh variable set PAUSE_NIGHTLY -b true -R pingdotgg/t3code` / `gh variable delete PAUSE_NIGHTLY -R pingdotgg/t3code`.
- **Preview (`channel=preview`, any branch—default dispatch channel):** Exercises build, signing, notarization, and smoke tests into a **draft** GitHub release and skips npm, web, AUR, and announcements. **Never publish a preview draft or push a test tag**—there is no dry-run tag path (any non-nightly `v*` tag publishes stable), and published preview tags hide nightlies from the update feed. Rebase onto `main` before dispatching `preview`.
- **PR macOS previews:** Applying the `preview:mac` label triggers a two-workflow split (`desktop-macos-preview.yml` builds the untrusted JS bundle; `desktop-macos-preview-publish.yml` checks author trust against `main`'s `.github/VOUCHED.td`, packages/signs using `main`, and publishes to rolling `desktop-preview`). One-shot per commit; label is removed automatically.

## Critical release invariants

- **Server self-update ordering:** Connected servers update to the exact client version by downloading the GitHub Release CLI archive (or `npx t3@<version>`). Keep the release graph order strictly: `release` (CLI archives + `SHA256SUMS` + desktop installers) → `publish_cli` (`t3` npm launcher) → `deploy_web` (hosted channel alias). Never publish clients before the archives and npm launcher exist.
- **Publishing is all or nothing:** `.github/scripts/publish-release.cjs` uploads every file to a draft, then makes it public. A re-run reuses the draft a failed attempt left. A release that is already public is never changed; to replace its files, delete the release first.
- **Standalone CLI archives & Node pin:** `engines.node` in root `package.json` must stay exact (Node SEA builds reject mismatches). There is no macOS x64 CLI archive (SEA is unsupported there; x64 desktop uses Electron).
- **Smoke fixture:** `scripts/fixtures/desktop-launch` is intentionally an old SQLite snapshot to verify forward migrations on packaged builds—never regenerate it on schema changes.
- **Managed policy fixtures:** `apps/server/src/policy/fixtures/v*.json` are frozen policy snapshots from shipped releases—never edit or delete their keys on schema changes. On each stable release, copy `apps/server/src/policy/fixtures/current.json` to `vX.Y.Z.json` and freeze any new Windows Group Policy names in `apps/server/src/policy/policyTemplates.test.ts`.
- **Hosted web & marketing:** Vercel Git auto-deployments stay disabled (`apps/{web,marketing}/vercel.ts`). Releases build with `--skip-domain` and alias `app.t3.codes` / `latest.app.t3.codes` (stable) or `nightly.app.t3.codes` + marketing (nightly) only after publication.

## Update feed

The desktop updater takes the higher version from GitHub's `releases.atom` and the `update-feed` release's `nightly.json`. It can also scan the GitHub API if Atom has no nightly. **Never delete the `update-feed` release.**

- **Retrying a release.** Once a higher nightly ships, start a fresh run on `main`. Retrying an older run can use an old workflow that predates the rollback check.
- **Pointer failure.** Each nightly and unpaused scheduled run checks `nightly.json` against the highest published nightly version and verifies repairs at the public download URL. Check the download and the GitHub release assets if verification fails. The next scheduled run retries the repair.
- **Atom warning.** Older installs rely on the first nightly among GitHub's ten most recent tags. GitHub can lag just after publication. If the warning persists, inspect the tags in the job log. Only remove confirmed stray tags. Converting a release to a draft leaves its tag in place.
- **To pull a bad nightly:** delete its release and tag, run `gh release delete-asset update-feed nightly.json` (so installs fall back until the next tick rewrites it), and move npm's `nightly` dist-tag back with `npm dist-tag add t3@<last-good> nightly`.

## CCloud relay deployment

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. See [infra/relay/README.md](../../infra/relay/README.md#deployment-ci) for required variables/secrets. Keep `.env.example` in sync with `production` public identifiers so preview builds work off non-`main` branches. After editing a secret/variable, manually run **Deploy T3 Connect relay** (with `force` unchecked).

Labeling a same-repo PR `relay:preview` deploys stage `pr-<number>` (cleaned up on unlabel/close).

### Managed tunnel cleanup rollout

`RELAY_TUNNEL_CLEANUP_MODE` and `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` accept `off` (default), `dry-run`, or `enabled` and take effect on the next relay deploy (without `force`). Monitor `relay.managed_endpoint_reaper.sweep` spans in Axiom. To stop cleanup during an incident, set the mode to `off` and redeploy the relay.

## Mobile releases

- **iOS TestFlight / App Store:** Merges to `main` publish compatible OTAs and build TestFlight prereleases (`testflight` profile at `3.0.0`). To cut an App Store build, dispatch **Mobile EAS Production** (`mode=build`, `profile=production`, `platform=ios`, explicit version). Before shipping `3.0.0` to the App Store, advance `build.testflight.env.T3CODE_MOBILE_VERSION` in `apps/mobile/eas.json` to the next unreleased major.
- **Android APK mirror:** `.github/workflows/mobile-android-apk.yml` polls Google Play Alpha hourly and mirrors new Play-signed universal APKs to `android-beta-<build-number>` prereleases (`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`). Nightlies attach the latest internal-testing APK when available.

## Windows payload topology and update validation

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked` (updates reuse the assets when they did not change), and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.

The Windows verification job scans the final installer, unpacked app, and CLI archive with Microsoft Defender before running native checks. A scan failure blocks release.

## One-time credentials setup

### npm OIDC trusted publishing

Configure `t3` on npm with GitHub Actions Trusted Publishing for `.github/workflows/release.yml` (the workflow publishes only the `t3` launcher tarball via `npm publish --provenance`). Set the publisher's environment to `production`, which `publish_cli` declares.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (raw `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `MACOS_PROVISIONING_PROFILE` (base64 profile for `com.t3tools.t3code` with Associated Domains).
- **Variables:** `APPLE_TEAM_ID`, optional `CLERK_PASSKEY_RP_DOMAINS`.
- The packager only enables passkey entitlements (`keychain-access-groups`, `com.apple.developer.web-browser.public-key-credential`) present in the provisioning profile; regenerate and re-upload `MACOS_PROVISIONING_PROFILE` after Apple approves managed capabilities. Complete Clerk AASA setup per [Connect setup](./02_connect-setup.md#desktop-passkeys).

### Azure Trusted Signing (Windows)

Set secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` with an Entra service principal granted Trusted Signing permissions.

## Ongoing stable release checklist

1. Verify the latest nightly (desktop launch, `npm view t3@<version> version`, remote server update + DB migration smoke test).
2. Dispatch **Release** on `main` with `channel=stable` (leave `version` blank unless overriding the nightly's base version).
3. Confirm the commit `Preflight` reports matches the verified nightly, then verify `release` → `publish_cli` → `deploy_web` all succeed.
4. Smoke-test the published artifacts.
