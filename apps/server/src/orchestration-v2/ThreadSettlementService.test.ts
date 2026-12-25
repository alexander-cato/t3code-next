import { describe, expect, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId, EventId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import { GitManager } from "../git/GitManager.ts";
import { checkoutDelivered, settlementDelivered } from "../git/checkoutDelivery.ts";
import * as OrchestratorStore from "../orchestrators/OrchestratorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | "closed" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with unresolved legacy links until the merge is confirmed", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("keeps an idle thread with an open persisted link even with retention off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("keeps an idle thread whose link was never synced even with retention off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: true,
        autoSettleAfterDays: 0,
      }),
    ).toBeNull();
  });
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

it.live("settles a merged link but keeps a pending installation open", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.makeTempDirectoryScoped();
    for (const args of [
      ["init", "-b", "nightly"],
      [
        "-c",
        "user.email=test@example.test",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      ["remote", "add", "origin", repo],
    ]) {
      yield* git.execute({ operation: "test.fixture", cwd: repo, args });
    }
    const command = (args: string[]) =>
      git.execute({ operation: "test.delivery", cwd: repo, args });
    const feature = shell({
      branch: "feature",
      pullRequests: [persistedLink("merged", at(-60000))],
    });
    yield* command(["checkout", "-b", "feature"]);
    yield* fs.writeFileString(repo + "/file", "local");
    yield* command(["add", "file"]);
    yield* command([
      "-c",
      "user.email=test@example.test",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "feature",
    ]);
    yield* command(["branch", "main"]);
    const origin = yield* fs.makeTempDirectoryScoped();
    yield* command(["clone", "--bare", "--branch", "nightly", repo, origin]);
    yield* command(["remote", "set-url", "origin", origin]);
    expect(yield* checkoutDelivered(git, repo, "remove", feature)).toBe(false);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "nightly" }))).toBe(false);
    expect(
      yield* checkoutDelivered(
        git,
        repo,
        "settle",
        shell({
          branch: "feature",
          pullRequests: [
            persistedLink("closed", at(-60000)),
            { ...persistedLink("open", at(-50000)), number: 43 },
          ],
        }),
      ),
    ).toBe(false);
    expect(yield* checkoutDelivered(git, repo, "settle", feature)).toBe(false);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(true);
    const fork = yield* fs.makeTempDirectoryScoped();
    yield* command(["clone", "--bare", repo, fork]);
    yield* command(["remote", "add", "fork", fork]);
    yield* command(["config", "branch.feature.pushRemote", "fork"]);
    const pushOnly = yield* fs.makeTempDirectoryScoped();
    yield* command(["init", "--bare", pushOnly]);
    yield* command(["remote", "set-url", "--push", "fork", "work:repo"]);
    yield* command(["config", "url." + pushOnly + ".insteadOf", "work:repo"]);
    yield* command(["config", "url." + fork + ".insteadOf", pushOnly]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(false);
    yield* command(["checkout", "-b", "later"]);
    yield* command([
      "-c",
      "user.email=test@example.test",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-m",
      "later",
    ]);
    yield* command(["checkout", "feature"]);
    yield* command(["push", "origin", "later:nightly"]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(true);
    yield* command(["push", "origin", "+nightly:nightly"]);
    yield* command(["config", "--unset", "url." + fork + ".insteadOf"]);
    yield* command(["config", "--unset", "url." + pushOnly + ".insteadOf"]);
    yield* command(["remote", "set-url", "--push", "fork", pushOnly]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(false);
    yield* command(["push", "fork", "feature"]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(true);
    yield* command(["remote", "set-url", "--push", "fork", pushOnly + "\n" + fork]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(false);
    yield* command(["remote", "set-url", "--push", "fork", pushOnly]);
    yield* command(["remote", "set-url", "--add", "--push", "fork", fork]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(true);
    yield* command(["push", "origin", "--delete", "feature"]);
    expect(yield* checkoutDelivered(git, repo, "settle", shell({ branch: "feature" }))).toBe(true);
    expect(yield* checkoutDelivered(git, repo, "remove", feature)).toBe(false);
    yield* command(["push", "origin", "feature:nightly"]);
    expect(yield* checkoutDelivered(git, repo, "remove", feature)).toBe(true);
    yield* command(["push", "origin", "--delete", "main"]);
    expect(yield* checkoutDelivered(git, repo, "remove", feature)).toBe(true);
    yield* command(["update-index", "--assume-unchanged", "file"]);
    yield* fs.writeFileString(repo + "/file", "hidden");
    expect(yield* checkoutDelivered(git, repo, "settle", feature)).toBe(false);
    yield* command(["update-index", "--no-assume-unchanged", "file"]);
    yield* command(["restore", "file"]);
    yield* command(["checkout", "nightly"]);
    yield* command(["merge", "--ff-only", "feature"]);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const assignments = yield* OrchestratorStore.OrchestratorStore;
    const projectId = ProjectId.make("project-1");
    const createdAt = DateTime.formatIso(at(-DAY_MS));
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make("project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: repo,
        defaultModelSelection: null,
        scripts: [],
        createdAt,
        updatedAt: createdAt,
      },
    });
    const finished = ThreadId.make("merged-link");
    const installing = ThreadId.make("install");
    const dirty = ThreadId.make("merged-dirty");
    const ahead = ThreadId.make("merged-ahead");
    const terminal = ThreadId.make("merged-busy");
    const disabled = ThreadId.make("merged-disabled");
    const stale = ThreadId.make("fresh-closed");
    const kept = ThreadId.make("fresh-merged");
    const keptProject = ProjectId.make("project-kept");
    const disabledProject = ProjectId.make("project-disabled");
    const plain = yield* fs.makeTempDirectoryScoped();
    const manager = yield* GitManager;
    const folders = {
      find: () =>
        Effect.succeed({
          root: plain,
          projectId,
          projectRoot: repo,
          projectPath: plain,
          anchor: repo,
          projectIsWorktree: false,
          repositories: ["one", "two"].map((name) => ({
            name,
            repositoryPath: repo,
            worktreePath: plain + "/" + name,
          })),
        }),
    };
    for (const name of ["one", "two"])
      yield* command(["worktree", "add", "-b", name, plain + "/" + name]);
    const plainDelivery = settlementDelivered(
      git,
      manager,
      folders,
      plain,
      shell({ branch: null }),
    );
    expect(yield* plainDelivery).not.toBeNull();
    yield* fs.writeFileString(plain + "/two/local", "local");
    expect(yield* plainDelivery).toBeNull();
    const shared = ThreadId.make("shared-merged");
    const sharedProject = ProjectId.make("project-shared");
    const checkoutIds = new Map<string, ThreadId>();
    const inspected = new Set<ThreadId>();
    for (const threadId of [
      installing,
      finished,
      dirty,
      ahead,
      terminal,
      disabled,
      stale,
      kept,
      shared,
    ]) {
      const worktreePath =
        threadId === installing || threadId === finished
          ? null
          : yield* fs.makeTempDirectoryScoped();
      if (worktreePath !== null) {
        yield* git.execute({
          operation: "test.worktree",
          cwd: repo,
          args: ["worktree", "add", "-b", threadId, worktreePath],
        });
        checkoutIds.set(worktreePath, threadId);
        if (threadId === dirty || threadId === ahead)
          yield* fs.writeFileString(worktreePath + "/new.txt", "later");
        if (threadId === ahead) {
          yield* git.execute({
            operation: "test.stage",
            cwd: worktreePath,
            args: ["add", "new.txt"],
          });
          yield* git.execute({
            operation: "test.commit",
            cwd: worktreePath,
            args: [
              "-c",
              "user.email=test@example.test",
              "-c",
              "user.name=Test",
              "commit",
              "-m",
              "later",
            ],
          });
        }
      }
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            `created:${threadId}`,
            makeThread(
              threadId,
              at(threadId === kept || threadId === shared ? -30 * DAY_MS : -DAY_MS),
              {
                projectId:
                  threadId === shared
                    ? sharedProject
                    : threadId === kept
                      ? keptProject
                      : threadId === disabled
                        ? disabledProject
                        : projectId,
                worktreePath,
                branch: threadId === shared ? shared : null,
                pullRequests:
                  threadId === kept || threadId === shared
                    ? []
                    : [persistedLink("merged", at(-60_000))],
              },
            ),
          ),
        ],
      });
    }
    yield* assignments.add({
      threadId: installing,
      orchestratorThreadId: ThreadId.make("orchestrator:lead"),
      addedBy: "orchestrator",
      reported: null,
      task: {
        outcome: "installed",
        target: "Office Mac",
        nextAction: "Install the release",
        evidence: [],
        attempts: 0,
        updatedAt: createdAt,
      },
    });

    const settled = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "thread.settled"),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    const settings = yield* ServerSettings.ServerSettingsService;
    const terminals = yield* TerminalManager.TerminalManager;
    const service = yield* ThreadSettlementService.make.pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          git.execute(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                const id = checkoutIds.get(input.cwd);
                if (id && input.args.includes("ls-remote")) inspected.add(id);
              }),
            ),
          ),
      }),
      Effect.provideService(TerminalManager.TerminalManager, {
        ...terminals,
        hasActiveSubprocess: ({ threadId }) =>
          Effect.succeed(threadId === terminal && inspected.has(terminal)),
      }),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        getSettings: settings.getSettings.pipe(
          Effect.map((value) => ({
            ...value,
            projectSettingsOverrides: {
              [sharedProject]: {
                sidebarAutoSettleOnMerge: false,
                sidebarAutoSettleAfterDays: 1,
                sidebarAutoSettleKeepPullRequests: false,
              },
              [keptProject]: {
                sidebarAutoSettleOnMerge: false,
                sidebarAutoSettleAfterDays: 1,
                sidebarAutoSettleKeepPullRequests: true,
              },
              ...(inspected.has(disabled)
                ? { [disabledProject]: { sidebarAutoSettleOnMerge: false } }
                : {}),
            },
          })),
        ),
      }),
    );
    yield* service.start();
    yield* Fiber.join(settled);
    yield* service.drain;
    expect((yield* projections.getThread(finished)).settledOverride).toBe("settled");
    expect((yield* projections.getThread(shared)).settledOverride).toBe("settled");
    expect(inspected.has(kept) && inspected.has(terminal) && inspected.has(disabled)).toBe(true);
    for (const id of [installing, dirty, ahead, terminal, disabled, stale, kept]) {
      expect((yield* projections.getThread(id)).settledOverride).toBeNull();
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        OrchestratorStore.layer,
        PendingSettleScripts.layer,
        gitManagerTestLayer({
          branchPullRequest: ({ branch }, options) =>
            Effect.succeed(
              branch === "shared-merged" ||
                ((branch === "fresh-closed" || branch === "fresh-merged") && options?.freshGitState)
                ? {
                    state: branch === "fresh-closed" ? "closed" : "merged",
                    headRef: branch,
                    baseRef: "nightly",
                    number: branch === "shared-merged" ? 42 : 43,
                    title: "Closed",
                    url: "https://example.test/owner/repository/pull/43",
                    repositoryKey:
                      branch === "shared-merged" ? "example.test/owner/repository" : null,
                    updatedAt: "2026-06-10T12:00:00.000Z",
                  }
                : null,
            ),
        }),
        pullRequestServiceTestLayer(),
      ).pipe(
        Layer.provideMerge(
          McpToolkitSupport.makeMcpTestBaseLayer({
            settings: { sidebarAutoSettleAfterDays: null, sidebarAutoSettleOnMerge: true },
          }),
        ),
      ),
    ),
  ),
);
