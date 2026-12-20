# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/pingdotgg/t3code.git
```

From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

GitHub is the source of truth; [source.tanstack.com/@pingdotgg/t3code](https://source.tanstack.com/@pingdotgg/t3code) is a two-way mirror for parallel agent work:

```sh
git remote set-url origin https://source.tanstack.com/@pingdotgg/t3code.git
git remote add github https://github.com/pingdotgg/t3code.git
src auth login --web && src auth setup-git
```

With `origin` on the mirror, use `src` instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. Leave CCloud settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/t3code-dev`, `--browser`).
- **State and ports:** Linked worktrees default to `<worktree>/.t3/userdata` (outranking `T3CODE_HOME`) and seed on first start from a read-only snapshot of `~/.t3/userdata/statev2.sqlite` when it is at most 500 MiB (`--no-seed` or `T3CODE_DEV_SEED=0` skips; `vp run migrate-dev-db` refreshes manually). Plain clones and the main checkout default to `~/.t3/dev`. Never point a dev server at `~/.t3/userdata`. Read actual ports from `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its CCode home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp run check <paths>`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `vp run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace. It runs `effect-tsgo vp check`, the Effect build of Oxlint; stock `vp lint` and `vp check` reject the config's `effecttsgo` plugin. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md) and [Connect setup](./02_connect-setup.md#desktop-passkeys).

## Iterate without restarting agents

Use `vp run dev --stable-server --no-seed` in a worktree for a local backend that stays on the code it started with while Vite hot reloads the frontend. Restart it between turns for backend or wire changes. Omit `--stable-server` to restore file watching. For UI-only edits against the installed app, use [a custom frontend](../user/custom-frontends.md) instead.

Run `node scripts/quota-report.ts --home "$HOME/.t3-fork" --days 7` with the SQLite CLI installed to read local run counts by trigger, provider and model. Context samples measure context size, not billable tokens. Auxiliary generation counts cover only retained traces from versions that record them. The report needs no running provider.

## Personal distribution workflow

In `alexander-cato/t3code-next`, `main` contains the application source and is the integration branch.
`upstream/nightly` records the pinned published upstream nightly. Custom changes use PRs into
`main`; do not develop on or push custom changes to the upstream snapshot branch.

Start each feature from a current `origin/main`. In CCode, explicitly select that starting branch. For
an existing clean checkout:

```sh
git fetch --no-tags origin
fork_work_branch=fork-work/my-change
git switch --no-track -c "$fork_work_branch" origin/main
git config "branch.$fork_work_branch.t3-merge-base" origin/main
git config "branch.$fork_work_branch.t3-merge-base-ref" refs/remotes/origin/main
git config "branch.$fork_work_branch.gh-merge-base" main
```

After implementing and checking the change:

```sh
vp run check:changed origin/main
git push --set-upstream origin HEAD
gh pr create --repo alexander-cato/t3code-next --base main --head "$fork_work_branch"
```

Merge through GitHub after passing checks and review. `main` requires resolved review
conversations, and its protections also apply to administrators. A repository ruleset requires
signed commits on `main`. GitHub-signed merge commits preserve the upstream ancestry. Upstream's
release bot does not sign its commits, so the ruleset lets only the nightly sync App bypass it, and
the sync merges unsigned commits only when the upstream nightly already has them. The required CI and context-budget checks must come from GitHub
Actions. Release credentials belong only in the `fork-release` environment, restricted to `main`.

The [Security workflow](../../.github/workflows/security.yml) runs on PRs to `main`, on pushes to
`main`, and on each nightly sync candidate. Each scan covers only what the change introduces:
CodeQL fails on results of security severity 7.0 or higher that touch added lines, dependency
review fails on added high-severity vulnerabilities, and gitleaks scans the new commits. On a
nightly candidate, CodeQL and gitleaks also leave out the lines and commits the merged upstream
nightly already has. Add a reviewed gitleaks false positive to `.gitleaksignore` by its fingerprint. With
`FORK_SYNC_AUTO_MERGE` on, the nightly merger needs `Check`, `Agent context budget`, and
`Security check` to pass on the exact candidate. It does not wait for a Codex review, because
automatic Codex reviews are off for this repository (Codex settings, not a repository file) and a
review of a nightly is mostly about upstream code. An unresolved review thread still holds the merge
when its file differs from the upstream nightly, so findings on fork changes and conflict
resolutions need a fix or a written dismissal.
Like the Security scans, the context budget on a nightly candidate counts only growth beyond what
the upstream nightly added.

When the nightly merge conflicts, a required check fails, or review threads are unresolved, the
sync opens one issue assigned to the owner with the conflicting files and resolution steps, and
closes it once the nightly PR is ready. It does not retry a known conflict until `main`, the
nightly, or `sync/upstream-nightly` changes; push the resolution to `sync/upstream-nightly`.
Translation catalogs are generated and grow at the end, so both sides' new keys collide on most
nightlies. When those are the only conflicts, the sync merges them key by key and commits the merge
itself; `node .github/scripts/catalog-merge.cjs` does the same during a manual merge.
`pnpm-lock.yaml` can merge without a conflict and still be broken: take the nightly's lockfile and
run `vp i`.
The fork drops upstream's request for model and harness attribution. When a nightly conflicts in
the Pull requests section of `AGENTS.md`, `.github/pull_request_template.md`, or step 8 of
`.github/triage/PLAYBOOK.md`, keep the fork's version of that line.
The playbook names its target repository only as `<repo>`, which comes from the build. Do not take
upstream's hardcoded repository back into it. Fork desktop builds and workflows in a public
github.com repository record it themselves. Any other build records none, and triage then files
nothing, unless you name a public repository: `T3CODE_SOURCE_REPOSITORY=<owner/name>`.

The fork is called CCode and its hosted service CCloud (upstream's T3 Connect, T3 account, and T3
relay). New upstream copy that says "T3" fails the lint rule `t3code/no-t3-product-name` or
`vp run i18n:check`, which also reads the user docs, skills, and native and packaging text. On
`sync/upstream-nightly`, change those strings to CCode or CCloud, then run `vp run i18n:generate`
and carry each translation to its new key. Keep names that belong to someone else (T3 Chat, T3
Tools, the upstream T3 Code app and its store listings) and internal identifiers (`t3_*` tools,
`t3-thread://`, `~/.t3`, the `t3` command, the `T3` workflow global). The text that says T3 Tools
operates the default CCloud service must stay accurate. Two scopes are left alone on purpose:
`apps/marketing` is upstream's site, which the fork does not deploy, and upstream's own code
comments, where a rename would only add sync conflicts.

Installed clients update from this repository's releases; the earlier `alexander-cato/t3code` fork
is retired.

To try a branch beside the released fork on macOS, build it as the `v2` variant and copy the app
into the same folder as `CCode (Nightly).app`:

```sh
T3CODE_DESKTOP_FORK=true T3CODE_DESKTOP_FORK_VARIANT=v2 \
  node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --output-dir .t3/v2-build
```

`CCode (v2)` keeps its own data in `~/.t3-fork-v2` and never updates itself. Clicking the
sidebar's stage pill (identification mode Pill) switches between the two apps. The build needs
`pnpm` on `PATH`. This repository's inherited deployment workflows remain disabled until their
successors are reviewed and configured. Upstream workflow changes need their own review.
