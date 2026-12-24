import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type { PullRequestError } from "../pullRequest/PullRequestService.ts";
import type { TaskFolders } from "../workspace/TaskFolders.ts";
import type { GitManager, GitBranchPullRequest } from "./GitManager.ts";
import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PullRequestDetail, PullRequestRef } from "@t3tools/contracts/pullRequest";

type DeliveryThread = Pick<OrchestrationV2ThreadShell, "branch" | "pullRequests"> & {
  projectId?: ProjectId;
};

export const checkoutDelivered = Effect.fn("Git.checkoutDelivered")(
  function* (
    git: GitVcsDriver["Service"],
    cwd: string,
    purpose: "settle" | "remove",
    thread?: DeliveryThread,
    options: {
      expectedHead?: string;
      mergeBased?: boolean;
      projectId?: ProjectId;
      manager?: Pick<GitManager["Service"], "commitPullRequest" | "branchPullRequest"> & {
        pullRequestDetail: (input: {
          cwd: string;
          reference: PullRequestRef;
        }) => Effect.Effect<
          Pick<
            PullRequestDetail,
            "url" | "state" | "headSha" | "baseBranch" | "mergeCommitSha" | "number"
          >,
          PullRequestError
        >;
      };
      current?: GitBranchPullRequest | null;
    } = {},
  ) {
    const { expectedHead, mergeBased, manager } = options;
    let current = options.current;
    const links = visibleThreadPullRequests(thread?.pullRequests ?? []);
    if (purpose === "settle" && links.some((link) => link.snapshot?.state !== "merged"))
      return false;
    const run = (args: string[], allowNonZeroExit = false) =>
      git.execute({
        operation: "Git.checkoutDelivered",
        cwd,
        args,
        allowNonZeroExit,
        timeoutMs: 20_000,
        env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" },
      });
    if ((yield* run(["rev-parse", "--show-prefix"])).stdout !== "\n") return false;
    const head = (yield* run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
    if (!head || (expectedHead !== undefined && expectedHead !== head)) return false;
    if (purpose === "remove" && manager) {
      const symbolic = yield* run(["symbolic-ref", "--quiet", "HEAD"], true);
      if (symbolic.stdoutTruncated || symbolic.stderr || symbolic.stderrTruncated) return false;
      if (symbolic.exitCode === 1) {
        current = yield* manager.commitPullRequest({ cwd, commit: head });
      } else {
        const actual = /^refs\/heads\/([^\n]+)\n$/.exec(symbolic.stdout)?.[1];
        if (symbolic.exitCode !== 0 || !actual) return false;
        current = yield* manager.branchPullRequest(
          { cwd, branch: actual },
          { refresh: true, freshGitState: true },
        );
      }
      if (current && current.state !== "merged") return false;
    }
    const remote = yield* git.resolvePrimaryRemoteName(cwd);
    const bases = new Set(
      links.flatMap(({ snapshot }) =>
        snapshot?.state === "merged" && snapshot.headBranch === thread?.branch
          ? [snapshot.baseBranch]
          : [],
      ),
    );
    const refs = yield* run([
      "ls-remote",
      "--symref",
      "--",
      remote,
      "HEAD",
      ...Array.from(bases, (b) => "refs/heads/" + b),
    ]);
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs.stdout)?.[1];
    const target = /^([a-f0-9]+)\tHEAD$/m.exec(refs.stdout)?.[1];
    if (!target || !branch || refs.stdoutTruncated) return false;
    const remoteTip = (name: string) =>
      refs.stdout
        .split("\n")
        .find((line) => line.endsWith("\trefs/heads/" + name))
        ?.split("\t")[0];
    const integrated = Effect.fnUntraced(function* (name: string, tip: string) {
      if (head === tip) return true;
      const local = yield* run(["rev-parse", "--verify", tip + "^{commit}"]).pipe(Effect.option);
      if (local._tag === "None")
        yield* git.fetchRemoteTrackingBranch({ cwd, remoteName: remote, remoteBranch: name });
      const common = yield* run(["merge-base", "--all", head, tip]);
      const base = common.stdout.trim();
      // A criss-cross history has no single base from which to enumerate the task's changes.
      if (!base || base.includes("\n") || common.stdoutTruncated || common.stderr) return false;
      if (base === head) return true;
      // Squashes lose ancestry. Compare every changed path, including both sides of renames.
      const diff = yield* run([
        "diff",
        "--ignore-submodules=none",
        "--no-renames",
        "--name-only",
        "-z",
        base,
        head,
        "--",
      ]);
      if (diff.stdoutTruncated || diff.stdout.includes("\uFFFD")) return false;
      const paths = diff.stdout.split("\0").filter(Boolean);
      if (paths.length === 0) return false;
      const matches = Effect.fnUntraced(function* (revision: string) {
        const result = yield* run(
          [
            "--literal-pathspecs",
            "diff",
            "--quiet",
            "--no-ext-diff",
            "--ignore-submodules=none",
            head,
            revision,
            "--",
            ...paths,
          ],
          true,
        );
        if (result.exitCode !== 0 && result.exitCode !== 1)
          return yield* Effect.fail("diff failed");
        return result.exitCode === 0;
      });
      if (yield* matches(tip)) return true;
      // An unrelated change can match a historical snapshot. Bind it to this exact merged head.
      if (!manager || !options.projectId) return false;
      const merged = current ?? (yield* manager.commitPullRequest({ cwd, commit: head }));
      if (merged?.state !== "merged" || merged.headSha !== head || merged.baseRef !== name)
        return false;
      const link = sourceControlDefinitions.parseChangeRequestUrl(merged.url)?.link;
      if (!link || link.number !== merged.number || !merged.repositoryKey) return false;
      const remoteUrl = yield* run(["remote", "get-url", "--", remote]);
      if (remoteUrl.stdoutTruncated || remoteUrl.stderr || !remoteUrl.stdout.trim()) return false;
      const key = (url: string) =>
        sourceControlDefinitions.canonicalRepositoryKey(
          sourceControlDefinitions.repositoryKeyFromRemote(url),
        );
      const targetKey = key(remoteUrl.stdout.trim());
      if (
        !targetKey ||
        targetKey !== sourceControlDefinitions.canonicalRepositoryKey(merged.repositoryKey) ||
        key(link.repositoryUrl) !== targetKey
      )
        return false;
      const detail = yield* manager.pullRequestDetail({
        cwd,
        reference: {
          projectId: options.projectId,
          host: link.host,
          repository: link.repository,
          number: link.number,
          allowStale: false,
        },
      });
      const actual = sourceControlDefinitions.parseChangeRequestUrl(detail.url)?.link;
      const revision = detail.mergeCommitSha;
      if (
        !actual ||
        actual.number !== link.number ||
        detail.number !== link.number ||
        key(actual.repositoryUrl) !== targetKey ||
        detail.state !== "merged" ||
        detail.headSha !== head ||
        detail.baseBranch !== name ||
        !revision ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)
      )
        return false;
      yield* run(["merge-base", "--is-ancestor", base, revision]);
      yield* run(["merge-base", "--is-ancestor", revision, tip]);
      return yield* matches(revision);
    });
    const publishedToPushTarget = Effect.gen(function* () {
      if (
        mergeBased ||
        links.length !== 0 ||
        purpose !== "settle" ||
        !thread?.branch ||
        head === target
      )
        return false;
      const { hasUpstream } = yield* git.statusDetailsLocal(cwd, {
        includeBranchChanges: false,
        includeNumstat: false,
      });
      const destination = yield* git.resolvePushTarget(cwd, {
        branch: thread.branch,
        hasUpstream,
      });
      if (destination && destination.remoteName !== ".") {
        const urls = yield* run([
          "remote",
          "get-url",
          "--push",
          "--all",
          "--",
          destination.remoteName,
        ]);
        if (urls.stdoutTruncated || urls.stderr || !urls.stdout.endsWith("\n")) return false;
        const ref = "refs/heads/" + destination.branchName;
        const targets = urls.stdout.slice(0, -1).split("\n");
        if (targets.length > 8 || targets.some((url) => !url)) return false;
        if (targets.length > 1) {
          // get-url separates URLs with LF. Git's NUL records use exactly one LF between key and value.
          const config = yield* run([
            "config",
            "--null",
            "--get-regexp",
            "^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$",
          ]);
          if (
            config.stdoutTruncated ||
            config.stderr ||
            !config.stdout.endsWith("\0") ||
            config.stdout
              .slice(0, -1)
              .split("\0")
              .some((entry) => entry.split("\n").length !== 2)
          )
            return false;
        }
        const alias = "t3-verify-published-tip";
        const remotes = yield* run(["remote"]);
        if (remotes.stdoutTruncated || remotes.stdout.split("\n").includes(alias)) return false;
        for (const url of targets) {
          // Keep remote credentials out of command arguments and diagnostics.
          const probe = (args: string[]) =>
            git.execute({
              operation: "Git.verifyPushTarget",
              cwd,
              args: [
                "--config-env=remote." + alias + ".url=T3_VERIFY_PUSH_URL",
                "ls-remote",
                ...args,
              ],
              env: { GIT_TERMINAL_PROMPT: "0", T3_VERIFY_PUSH_URL: url },
              timeoutMs: 20_000,
            });
          // get-url already expanded insteadOf. Refuse a second rewrite before contacting a mirror.
          const resolved = yield* probe(["--get-url", "--", alias]);
          if (resolved.stdoutTruncated || resolved.stderr || resolved.stdout !== url + "\n")
            return false;
          const published = yield* probe(["--refs", "--", alias, ref]);
          if (published.stdoutTruncated || published.stderr) return false;
          if (published.stdout !== head + "\t" + ref + "\n") return false;
        }
        return true;
      }
      return false;
    });
    const pushed = yield* publishedToPushTarget;
    if (!pushed && !(yield* integrated(branch, target))) return false;
    for (const name of bases) {
      if (name === branch) continue;
      const tip = remoteTip(name);
      // A successful, complete advertisement can omit a deleted intermediate branch.
      if (!tip) continue;
      if (!(yield* integrated(name, tip))) return false;
    }
    if (purpose === "settle") {
      const status = yield* run([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]);
      if (status.stdoutTruncated || status.stdout || status.stderr || status.stderrTruncated)
        return false;
      // Status skips assume-unchanged and skip-worktree entries. Refuse when we cannot see them.
      const index = yield* run(["ls-files", "-v"]);
      if (index.stdoutTruncated || index.stderr || /^(?:[a-z]|S) /m.test(index.stdout))
        return false;
      if (
        !thread?.branch ||
        (yield* run(["symbolic-ref", "--quiet", "HEAD"])).stdout.trim() !==
          "refs/heads/" + thread.branch
      )
        return false;
    }
    return (yield* run(["rev-parse", "--verify", "HEAD"])).stdout.trim() === head;
  },
  Effect.orElseSucceed(() => false),
);

const repositoryDelivered = Effect.fn("Git.repositoryDelivered")(
  function* (
    driver: GitVcsDriver["Service"],
    manager: GitManager["Service"],
    cwd: string,
    thread: DeliveryThread,
    mergeBased = false,
  ) {
    const ref = yield* driver.execute({
      operation: "Git.settlementBranch",
      cwd,
      args: ["symbolic-ref", "--quiet", "HEAD"],
    });
    const branch = /^refs\/heads\/([^\n]+)\n$/.exec(ref.stdout)?.[1];
    if (
      !branch ||
      ref.stdoutTruncated ||
      ref.stderr ||
      (thread.branch !== null && thread.branch !== branch)
    )
      return null;
    const current = yield* manager.branchPullRequest(
      { cwd, branch },
      { refresh: true, freshGitState: true },
    );
    if (current && current.state !== "merged") return null;
    const delivered = yield* checkoutDelivered(
      driver,
      cwd,
      "settle",
      { branch, pullRequests: thread.pullRequests },
      {
        manager,
        current,
        ...(thread.projectId ? { projectId: thread.projectId } : {}),
        mergeBased: mergeBased || current != null,
      },
    );
    if (!delivered) return null;
    return { current };
  },
  Effect.orElseSucceed(() => null),
);

export const settlementCheckouts = Effect.fn("Git.settlementCheckouts")(function* (
  folders: Pick<TaskFolders["Service"], "find"> | undefined,
  cwd: string,
) {
  const folder = folders ? yield* folders.find(cwd) : null;
  if (!folder || folder.projectPath !== cwd) return [cwd];
  return [
    ...(folder.projectIsWorktree ? [cwd] : []),
    ...folder.repositories.map((repo) => repo.worktreePath),
  ];
});

export const settlementDelivered = Effect.fn("Git.settlementDelivered")(
  function* (
    driver: GitVcsDriver["Service"],
    manager: GitManager["Service"],
    folders: Pick<TaskFolders["Service"], "find"> | undefined,
    cwd: string,
    thread: DeliveryThread,
    mergeBased = false,
  ) {
    const checkouts = yield* settlementCheckouts(folders, cwd);
    if (!checkouts.length) return null;
    let current: GitBranchPullRequest | null = null;
    for (const checkout of checkouts) {
      const result = yield* repositoryDelivered(driver, manager, checkout, thread, mergeBased);
      if (!result) return null;
      current ??= result.current;
    }
    return {
      current,
      hasPullRequest:
        current != null || visibleThreadPullRequests(thread.pullRequests ?? []).length > 0,
    };
  },
  Effect.orElseSucceed(() => null),
);
