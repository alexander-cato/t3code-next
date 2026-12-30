# Settings and project overrides

CCode separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree. A model is saved only on the environments that have it.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- Where environments disagree, the same menu groups them by value. **Apply to all** copies a group's value to every other connected environment.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Move a project to another folder

If you moved or renamed a project's folder, open **Settings → Projects**, pick the project, and click **Change folder** next to the checkout. Enter the new path (desktop can browse) and click **Move project**. Its threads, settings, and icon stay with the project. The new folder must exist and must not already be another project. Threads that run in their own worktrees keep using those worktrees.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, CCode generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).
- **Auto-create scripts**: When a checkout has no actions, choose **Auto-create scripts** in its project settings or thread details (mobile: the thread's Terminal menu). CCode adds common `package.json` scripts and build and test commands for Cargo, Go, and Swift packages.

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; CCode names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. With a static prefix, a thread or task that already has a title gets its branch name from that title. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (beta)**: Enable **Settings → Labs → Fast worktree checkout** to start new threads sooner. On Windows and Linux, the worktree is prepared while you type the first message, and deleted after five minutes if you don’t send. On a Mac (Git 2.42+), new worktrees are cloned via APFS copy-on-write from a local cache, except for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Bring local files into new worktrees

Create a `.worktreeinclude` file at the root of the repository's main checkout. List the local files you want available in new worktrees using `.gitignore` syntax, with one pattern per line.

```gitignore
/.env
/config/**/*.local.json
!/config/private.local.json
```

CCode copies matching files from the main checkout before worktree setup scripts run. Git must ignore each file in both checkouts. CCode skips missing files, symbolic links, and paths that already exist in the new worktree. With multiple repositories, put a `.worktreeinclude` in each repository that needs one. If you use a custom worktree layout command, copy any local files as part of that command.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after finishing (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or finished/archived threads with no commits beyond the default branch.
- **Automatic cleanup** keeps shared worktrees, unfinished setup, pending recovery, incomplete tracked deliveries, and worktrees with a session or terminal open in this CCode server. It cannot see sessions of another CCode server or tool that uses the same repository. Worktrees with Git submodules, and task folders whose project has its own teardown command, stay until you click **Delete now**.
- **Changes during cleanup**: If anything in a worktree changes while CCode is checking or removing it, CCode keeps the whole worktree. This does not cover a teardown command your project defines: **Delete now** checks the task folder, then runs the command, and what the command deletes is up to it.
- **What must be safe first**: Automatic cleanup and **Delete now** remove a Git worktree only when its commits are shown to be in the default branch and it has no edits, untracked files or ignored files. That includes `.env`, build output and installed packages in `node_modules`. The only exception is the exact `.vite/deps/package.json` marker Vite generates. It also stays while a merge, rebase, cherry-pick, revert or bisect is unfinished, when only its own history holds a commit (for example one made on a detached HEAD), and when one of its submodules has linked worktrees.
- **Kept worktrees** may still free space during automatic or manual cleanup. When local files prevent removal, cleanup can delete Git-ignored `node_modules` folders and Git-ignored caches marked with `CACHEDIR.TAG`. With **Any local files**, only `node_modules` qualifies. The ignore rule must cover the folder itself. Cleanup skips folders containing a Git repository and installations that would free less than 50 MiB. It leaves other files such as `.env` alone. The thread shows a notice. Reinstall dependencies before continuing because setup does not run again. A later sweep may remove the worktree if it is now clean and still eligible.
- **Continuing a cleaned-up thread**: Your next message recreates its worktrees, each on the branch or commit it had checked out. A [custom worktree layout](./multi-repo-projects.md#custom-worktree-layout) rebuilds them all on the thread's branch.
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and finished rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Automatic cleanup removes one only when it is empty or holds just `node_modules`. **Delete now** follows **Keep worktrees with local changes**. Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** in **Settings → Maintenance → Cleanup** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks from **Scheduled tasks** in the sidebar (web and desktop) or **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (finish it instead).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Finished without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-finish turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not finish it. A thread that stays keeps an earlier result you have not opened marked **Done**. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.
- **Stop rules** (web/desktop setup): **Stop when** takes a plain-language condition that each run's agent checks, turning the task off once it holds. **Stop after** turns it off after that many runs in total, and **Turn off after** does so after that many failed runs in a row. The list shows why a task turned off; turning it back on resets that, though a task at its run limit needs a higher limit first.
- **Run history** (web/desktop) shows a task's last 50 runs, what started each one, its thread, and the result its agent reported. Open it from the task's menu. **Notified** means the result is worth a look. **Silent** finishes the thread unless it is an orchestrator, which stays open for handoffs and reports. Agents can also keep notes for the next run in the task's **Memory**. You can clear those notes there.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [CCloud](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer CCloud webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
