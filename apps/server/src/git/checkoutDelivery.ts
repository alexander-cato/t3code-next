import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Effect from "effect/Effect";
import type { GitManager } from "./GitManager.ts";
import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";

type DeliveryThread = Pick<OrchestrationV2ThreadShell, "branch" | "pullRequests">;

export const checkoutDelivered = Effect.fn("Git.checkoutDelivered")(
  function* (
    git: GitVcsDriver["Service"],
    cwd: string,
    purpose: "settle" | "remove",
    thread?: DeliveryThread,
    expectedHead?: string,
    mergeBased = false,
  ) {
    const links = visibleThreadPullRequests(thread?.pullRequests ?? []);
    if (purpose === "settle" && links.some((link) => link.snapshot?.state !== "merged"))
      return false;
    const run = (args: string[]) =>
      git.execute({
        operation: "Git.checkoutDelivered",
        cwd,
        args,
        timeoutMs: 20_000,
        env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" },
      });
    if ((yield* run(["rev-parse", "--show-prefix"])).stdout !== "\n") return false;
    const head = (yield* run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
    if (!head || (expectedHead !== undefined && expectedHead !== head)) return false;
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
      ...(purpose === "settle" && thread?.branch ? ["refs/heads/" + thread.branch] : []),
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
      const base = (yield* run(["merge-base", head, tip])).stdout.trim();
      if (!base) return false;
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
      yield* run([
        "--literal-pathspecs",
        "diff",
        "--quiet",
        "--no-ext-diff",
        "--ignore-submodules=none",
        head,
        tip,
        "--",
        ...paths,
      ]);
      return true;
    });
    const pushed =
      !mergeBased &&
      links.length === 0 &&
      purpose === "settle" &&
      thread?.branch &&
      remoteTip(thread.branch) === head;
    if (!pushed && !(yield* integrated(branch, target))) return false;
    for (const name of bases) {
      if (name === branch) continue;
      const tip = remoteTip(name);
      // A successful, complete advertisement can omit a deleted intermediate branch.
      if (!tip) {
        if (pushed && !(yield* integrated(branch, target))) return false;
        continue;
      }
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

export const settlementDelivered = Effect.fn("Git.settlementDelivered")(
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
      undefined,
      mergeBased || current != null,
    );
    if (!delivered) return null;
    return {
      current,
      hasPullRequest:
        current != null || visibleThreadPullRequests(thread.pullRequests ?? []).length > 0,
    };
  },
  Effect.orElseSucceed(() => null),
);
