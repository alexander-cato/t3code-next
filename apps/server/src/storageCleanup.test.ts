import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { GitCommandError } from "@t3tools/contracts/git";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Statement from "effect/sql/Statement";
import * as Sqlite from "./persistence/Sqlite.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import {
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderSessionId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type WorktreeKeepWhen,
  type StorageCleanupSettings,
} from "@t3tools/contracts/settings";
import { type OrchestratorTask } from "@t3tools/contracts/orchestrators";
import { type TerminalSummary } from "@t3tools/contracts/terminal";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "./config.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { removeWorktreeContents, WORKTREE_CHANGED } from "./vcs/worktreeContentsWorker.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { launchOutgrown } from "./workspace/launchClaims.ts";
import { approveLayoutCommands, layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import { checkoutDelivered } from "./git/checkoutDelivery.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as Settings from "./serverSettings.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { ServerActivation } from "./serverActivation.ts";
import {
  bindingRequested,
  withBindingReservation,
  withTerminalStartReservation,
  withTurnStartReservation,
  withTurnStartLease,
} from "./workspace/workspaceLease.ts";

import { beforeAll, describe, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { storageCleanupPullRequestMerged, storageCleanupThreadIdle } from "./storageCleanup.ts";
import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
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

describe("V2 storage cleanup eligibility", () => {
  const candidate = () => shell({ branch: "feature", worktreePath: "/worktrees/feature" });

  it("allows an idle worktree and rejects the project checkout", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(storageCleanupThreadIdle(shell(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);
  });

  it.each(["running"] as const)("retains a worktree while its thread is %s", (status) => {
    expect(
      storageCleanupThreadIdle(candidateWithStatus(status), NOW_MS, DEFAULT_SERVER_SETTINGS),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while background work is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each(["completed"] as const)("retains %s while a runtime request is pending", (status) => {
    expect(
      storageCleanupThreadIdle(
        {
          ...candidateWithStatus(status),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: at(0),
          },
        },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains an active run even if the shell status is idle", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), activeRunId: RunId.make("run") },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it("retains a queued prompt before the new run has been projected", () => {
    expect(
      storageCleanupThreadIdle(
        { ...candidate(), latestUserMessageAt: at(-1_000) },
        NOW_MS,
        DEFAULT_SERVER_SETTINGS,
      ),
    ).toBe(false);
  });

  it.each([
    { name: "snoozed until a future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "set to auto-resume", autoResume: true, resetIn: DAY_MS, idle: false },
    { name: "with recovery turned off", resetIn: DAY_MS, idle: true },
    { name: "auto-resuming after the reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "snoozed past its reset", snooze: true, resetIn: -1_000, idle: true },
    {
      name: "settled with an auto-resume pending",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    { name: "not yet armed by the recovery worker", armed: false, resetIn: DAY_MS, idle: false },
    {
      name: "not yet armed, auto-resume after reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -1_000,
      idle: false,
    },
    {
      name: "never armed because its reset is days overdue",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
    {
      name: "not armed with recovery settings off",
      armed: false,
      settingsOff: true,
      resetIn: DAY_MS,
      idle: true,
    },
    ...(["missing", "expired"] as const).flatMap((providerReset) => [
      {
        name: `with the provider reset ${providerReset} and an armed retry`,
        providerReset,
        autoResume: true,
        resetIn: 120_000,
        idle: false,
      },
      {
        name: `with the provider reset ${providerReset} and a cancelled retry`,
        providerReset,
        resetIn: 120_000,
        idle: true,
      },
    ]),
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      settingsOff,
      providerReset,
      resetIn,
      idle,
    }: {
      autoResume?: boolean;
      snooze?: boolean;
      armed?: boolean;
      autoResumeSetting?: boolean;
      settled?: boolean;
      settingsOff?: boolean;
      providerReset?: "missing" | "expired";
      resetIn: number;
      idle: boolean;
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          {
            ...candidateWithStatus("failed"),
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt:
              providerReset === "missing"
                ? null
                : providerReset === "expired"
                  ? DateTime.formatIso(at(-11 * DAY_MS))
                  : resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          },
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: !settingsOff },
        ),
      ).toBe(idle);
    },
  );

  function candidateWithStatus(status: OrchestrationV2ThreadShell["status"]) {
    return { ...candidate(), status };
  }
});

describe("merged pull request cleanup", () => {
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pullRequest = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("removes a worktree whose head reached the default branch through a merged pull request", () => {
    expect(storageCleanupPullRequestMerged(pullRequest({ headSha: null }), integrated)).toBe(true);
  });

  it("removes a squash-merged worktree when the pull request names its exact head", () => {
    expect(storageCleanupPullRequestMerged(pullRequest(), squashed)).toBe(true);
  });

  it("removes a squash-merged fork pull request T3 checked out under its own branch name", () => {
    expect(
      storageCleanupPullRequestMerged(pullRequest({ headRef: "contributor/fix" }), {
        ...squashed,
        branch: "t3code/pr-7/contributor/fix",
        checkedOut: true,
      }),
    ).toBe(true);
  });

  it.each([
    ["has a later commit than the merged head", { headSha: "c".repeat(40) }],
    ["was merged into a release branch", { baseRef: "release" }],
    ["belongs to a different branch", { headRef: "other" }],
    ["is still open", { state: "open" }],
  ] as const)("keeps a squash worktree whose pull request %s", (_name, overrides) => {
    expect(storageCleanupPullRequestMerged(pullRequest(overrides), squashed)).toBe(false);
  });

  it("keeps a worktree with no pull request, or one that is not merged", () => {
    expect(storageCleanupPullRequestMerged(null, squashed)).toBe(false);
    expect(storageCleanupPullRequestMerged(null, integrated)).toBe(false);
    expect(storageCleanupPullRequestMerged(pullRequest({ state: "open" }), integrated)).toBe(false);
  });
});

const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((stat) =>
      Option.getOrElse(
        Option.map(stat.blocks, (blocks) => Number(blocks) * 512),
        () => Number(stat.size),
      ),
    ),
  );

const unmergedRequest = (
  headRef: string,
  state: "open" | "closed",
): GitManager.GitBranchPullRequest => ({
  number: 9,
  title: "Not merged",
  url: "https://github.com/example/repo/pull/9",
  baseRef: "main",
  headRef,
  state,
  repositoryKey: "github.com/example/repo",
  updatedAt: null,
});

const viteMarker = '{\n  "type": "module"\n}\n';
const writeViteMarker = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, root: string) {
  yield* fs.makeDirectory(root + "/.vite/deps", { recursive: true });
  yield* fs.writeFileString(root + "/.vite/deps/package.json", viteMarker);
});

const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// GitCommandError keeps stderr out of its message; a setup step that fails names Git's reason.
const cleanupCommand =
  (git: GitVcsDriver.GitVcsDriver["Service"]) => (cwd: string, args: string[]) =>
    git.execute({ operation: "cleanup-test", cwd, args, allowNonZeroExit: true }).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) =>
          new GitCommandError({
            operation: "cleanup-test",
            command: `git ${args.join(" ")}`,
            cwd,
            detail: `exit ${result.exitCode}: ${result.stderr}`,
          }),
      ),
    );

// Each test copies only the initial commit. Worktrees and changes stay in its own repository.
let cleanupRepo: string;
beforeAll(() =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const command = cleanupCommand(yield* GitVcsDriver.GitVcsDriver);
    cleanupRepo = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-template-" });
    yield* command(cleanupRepo, ["init", "-b", "main", "--template="]);
    yield* command(cleanupRepo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(cleanupRepo, ["config", "user.name", "Cleanup test"]);
    yield* command(cleanupRepo, ["config", "maintenance.auto", "false"]);
    yield* fs.writeFileString(`${cleanupRepo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${cleanupRepo}/.gitignore`, ".env\ndist/\nnode_modules/\n.t3/\n");
    yield* command(cleanupRepo, ["add", "."]);
    yield* command(cleanupRepo, ["commit", "-m", "initial"]);
  }).pipe(Effect.provide(cleanupTestLayer)),
);

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  sqlOverride?: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = cleanupCommand(git);
    yield* fs.copy(cleanupRepo, repo);
    yield* command(repo, ["remote", "add", "fixture", repo]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = `${config.worktreesDir}/feature`;
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);
    let settings: import("@t3tools/contracts/settings").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval = false;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let onLiveCheck: Effect.Effect<void> = Effect.void;
    let enumeratedGitlinks = false;
    let rootWalks = 0;
    let afterWalkReads = 0;
    let afterBindingRead: Effect.Effect<void> = Effect.void;
    let duringSecondWalk = Effect.void as Effect.Effect<void>;
    let outboxStatus: string | null = null;
    let holdReads = 0;
    let onHoldRead: (read: number) => Effect.Effect<unknown, never> = () => Effect.void;
    const terminalLaunchPaths: string[] = [];
    const providerLaunchPaths: string[] = [];
    const malformedTasks = new Set<ThreadId>();
    let retrying: ThreadId | undefined;
    const assignments = new Map<ThreadId, OrchestratorTask>();
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let duringPullRequestLookup: (cwd: string) => Effect.Effect<unknown> = () => Effect.void;
    let statusCommands = 0;
    let gitInspections = 0;
    const worktreeListCalls: Array<{
      cwd: string;
      include: ((worktree: string) => boolean) | undefined;
    }> = [];
    let snapshotReads = 0;
    let terminals: TerminalSummary[] = [];
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const notices: Array<{ threadId: ThreadId; message: string }> = [];
    const threadCommands = yield* ThreadCommandExecutor.make;
    const activated = yield* Deferred.make<void>();
    const context = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, {
        ...git,
        execute: (input) =>
          Effect.gen(function* () {
            gitInspections++;
            if (input.operation === "StorageCleanup.submodules" && input.args.includes("--stage")) {
              enumeratedGitlinks = true;
              if (input.args[1] === worktree && ++rootWalks === 2) yield* duringSecondWalk;
            }
            if (input.args[0] === "status") statusCommands++;
            // Inject the edit after cleanup's inspections, just before removal checks status.
            if (editBeforeRemoval && input.args.includes("--porcelain"))
              yield* fs.writeFileString(`${worktree}/tracked.txt`, "late edit\n");
            return yield* git.execute(input);
          }),
        listWorktreePaths: (cwd, include) => {
          worktreeListCalls.push({ cwd, include });
          return git.listWorktreePaths(cwd, include);
        },
      }),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.sync(() => settings),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
        listShells: () =>
          Effect.sync(() =>
            projectRoots.map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index + 1}`),
              workspaceRoot,
            })),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => {
            snapshotReads++;
            const visible = threads.filter((thread) => thread.deletedAt === null);
            return {
              threads:
                input?.location === "archive"
                  ? []
                  : visible.filter((thread) => thread.archivedAt === null),
              archivedThreads:
                input?.location === "active"
                  ? []
                  : visible.filter((thread) => thread.archivedAt !== null),
            };
          }),
        getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.deletedAt === null &&
              (input?.includeArchived === true || thread.archivedAt === null) &&
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ).pipe(
            Effect.tap(() =>
              rootWalks >= 2 && ++afterWalkReads === 2 ? afterBindingRead : Effect.void,
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
        getThreadRecords: (threadId: ThreadId) =>
          Effect.sync(() => ({
            runs:
              threadId === retrying
                ? [
                    {
                      id: RunId.make("source"),
                      status: "failed",
                      activeAttemptId: null,
                      restartContinuationOfRunId: RunId.make("interrupted"),
                      userMessageId: MessageId.make("message:restart-continuation:interrupted"),
                    },
                  ]
                : [],
            providerTurns: [],
            turnItems: [],
          })),
        hasRunInterruptRequest: () => Effect.succeed(false),
        findThread: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (command: OrchestrationV2ServerCommand) =>
          Effect.sync(() => {
            if (command.type === "thread.metadata.update" && command.branch != null) {
              const branch = command.branch;
              threads = threads.map((thread) =>
                thread.id === command.threadId && thread.branch === command.expectedBranch
                  ? { ...thread, branch }
                  : thread,
              );
            }
            return { sequence: 0, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(GitWorkflowService.GitWorkflowService, {
        currentBranch: (cwd: string) =>
          command(cwd, ["branch", "--show-current"]).pipe(
            Effect.map((result) => result.stdout.trim() || null),
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        liveWorkspacePaths: Effect.succeed(providerLaunchPaths),
        isLive: () =>
          Effect.sync(() => sessionLive).pipe(Effect.tap(() => Effect.suspend(() => onLiveCheck))),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      Effect.provideService(EventSink.EventSinkV2, {
        write: (input: { events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
          Effect.sync(() => {
            for (const event of input.events)
              if (event.type === "turn-item.updated" && event.payload.type === "system_notice")
                notices.push({ threadId: event.threadId, message: event.payload.message });
            return [];
          }),
      } as unknown as EventSink.EventSinkV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamReactorEvents: () => Stream.suspend(() => events),
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(
        SqlClient.SqlClient,
        sqlOverride ??
          (((strings: TemplateStringsArray, family: string) =>
            Effect.suspend(() =>
              strings.join("").includes("WITH family(id)") && rootWalks >= 2
                ? Effect.orDie(onHoldRead(++holdReads))
                : Effect.void,
            ).pipe(
              Effect.map(() =>
                strings.join("").includes("owned_path")
                  ? []
                  : strings.join("").includes("WITH family(id)")
                    ? (JSON.parse(family) as ThreadId[]).flatMap((thread_id): unknown[] =>
                        retrying === thread_id
                          ? [{ thread_id, task: null, source: "failed-start", source_id: "source" }]
                          : malformedTasks.has(thread_id)
                            ? [{ thread_id, task: "{" }]
                            : assignments.has(thread_id)
                              ? [
                                  {
                                    thread_id,
                                    task: JSON.stringify(assignments.get(thread_id)),
                                    owner: JSON.stringify(
                                      [...threads, ...deletedThreads].find(
                                        (s) => s.id === thread_id,
                                      ),
                                    ),
                                  },
                                ]
                              : [],
                      )
                    : strings.join("").includes("retained_checkpoint_threads")
                      ? []
                      : openSessionCwd !== null &&
                          strings.join("").includes("projection_provider_sessions")
                        ? [
                            {
                              payload_json: JSON.stringify({
                                id: "session-1",
                                driver: "codex",
                                providerInstanceId: "codex",
                                status: "ready",
                                cwd: openSessionCwd,
                                model: null,
                                capabilities: CodexProviderCapabilities,
                                createdAt: "2026-06-01T12:00:00.000Z",
                                updatedAt: "2026-06-01T12:00:00.000Z",
                                lastError: null,
                              }),
                            },
                          ]
                        : outboxStatus !== null &&
                            strings.join("").includes("FROM orchestration_v2_effect_outbox") &&
                            !strings.join("").includes("NOT EXISTS")
                          ? strings.join("").includes("provider-runtime.continue") &&
                            !["pending", "running"].includes(outboxStatus)
                            ? []
                            : [{ status: outboxStatus }]
                          : strings.join("").includes("deleted_at IS NOT NULL")
                            ? deletedThreads.map((thread) => ({
                                payload_json: JSON.stringify(thread),
                                workspaceRoot: repo,
                              }))
                            : strings.join("").includes('AS "worktreePath"')
                              ? [
                                  ...threads.flatMap((thread) => thread.worktreePath ?? []),
                                  ...storedWorktreePaths,
                                ].map((worktreePath) => ({ worktreePath }))
                              : strings.join("").includes("scheduled_tasks")
                                ? scheduledThreadIds.map((threadId) => ({ threadId }))
                                : [],
              ),
            )) as unknown as SqlClient.SqlClient),
      ),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: (input: { cwd: string; branch: string }) =>
          Effect.andThen(
            duringPullRequestLookup(input.cwd),
            Effect.sync(
              () =>
                branchPullRequests[`${input.cwd}#${input.branch}`] ??
                branchPullRequests[input.branch] ??
                null,
            ),
          ),
        commitPullRequest: (input: { commit: string }) =>
          Effect.sync(
            () =>
              Object.values(branchPullRequests).find(
                (pullRequest) => pullRequest.headSha === input.commit,
              ) ?? null,
          ),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        liveWorkspacePaths: Effect.succeed(terminalLaunchPaths),
        listMetadata: Effect.sync(() => terminals),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: (threadId) => pendingSettleThreadIds.includes(threadId),
        isQueued: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.succeed(false),
        settle: () => Effect.void,
        isPersisted: () => Effect.succeed(false),
      }),
      Effect.provideService(ThreadCommandExecutor.ThreadCommandExecutor, threadCommands),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: (target: string) => taskFolders.find(target),
        remove: (input: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
          taskFolders.remove(input),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      setTaskFolders: (service: typeof taskFolders) => {
        taskFolders = service;
      },
      editBeforeRemoval: () => {
        editBeforeRemoval = true;
      },
      setPendingSettleScripts: (threadIds: ReadonlyArray<string>) => {
        pendingSettleThreadIds = threadIds;
      },
      fs,
      worktree,
      config,
      command,
      enableFiles: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        };
      },
      setSettings: (next: Partial<typeof settings>) => {
        settings = { ...settings, ...next };
      },
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) => {
        settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        };
      },
      disable: () => {
        settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        };
      },
      setThreads: (next: typeof threads) => {
        threads = next;
      },
      setDuringPullRequestLookup: (next: typeof duringPullRequestLookup) => {
        duringPullRequestLookup = next;
      },
      setBranchPullRequests: (next: typeof branchPullRequests) => {
        branchPullRequests = next;
      },
      threadBranches: () => threads.map((thread) => thread.branch),
      enumeratedGitlinks: () => enumeratedGitlinks,
      afterBindingRead: (effect: Effect.Effect<void>) => {
        afterBindingRead = effect;
      },
      duringSecondWalk: (effect: Effect.Effect<void>) => {
        duringSecondWalk = effect;
      },
      /** Runs on each delivery read once the inspection has finished its second walk. */
      setOnHoldRead: (next: typeof onHoldRead) => {
        onHoldRead = next;
      },
      setOnLiveCheck: (hook: Effect.Effect<void>) => {
        onLiveCheck = hook;
      },
      assignments,
      malformedTasks,
      terminalLaunchPaths,
      providerLaunchPaths,
      retryFor: (threadId?: ThreadId) => {
        retrying = threadId;
      },
      setOutboxStatus: (status: string | null) => {
        outboxStatus = status;
      },
      setScheduledThreadIds: (next: string[]) => {
        scheduledThreadIds = next;
      },
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => {
        deletedThreads = next;
      },
      setStoredWorktreePaths: (paths: string[]) => {
        storedWorktreePaths = paths;
      },
      setProjectRoots: (roots: string[]) => {
        projectRoots = roots;
      },
      setSessionLive: (live: boolean) => {
        sessionLive = live;
      },
      setOpenSessionCwd: (cwd: string | null) => {
        openSessionCwd = cwd;
      },
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        Effect.sync(() => {
          const terminal: TerminalSummary = {
            threadId: "thread-1",
            terminalId: "terminal-1",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-06-10T12:00:00.000Z",
            ...paths,
          };
          terminals = [
            ...terminals.filter(
              (entry) =>
                entry.threadId !== terminal.threadId || entry.terminalId !== terminal.terminalId,
            ),
            terminal,
          ];
        }),
      notices: () => [...notices],
      gitInspections: () => gitInspections,
      worktreeListCalls: () => [...worktreeListCalls],
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });
const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const measuring = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const readSettled = yield* Deferred.make<void>();
    let rootReads = 0;
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) =>
          Effect.gen(function* () {
            if (directory === measuredPath) {
              rootReads++;
              yield* Deferred.succeed(measuring, undefined);
              return yield* Deferred.await(resume).pipe(
                Effect.andThen(fs.readDirectory(directory, options)),
                Effect.ensuring(Deferred.succeed(readSettled, undefined)),
              );
            }
            return yield* fs.readDirectory(directory, options);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume, readSettled, rootReads: () => rootReads };
  });
/** Files named big.bin count as 64 MB, so a folder holding one is worth deleting. */
const withBigFiles = (onWalk: () => Effect.Effect<unknown> = () => Effect.void) =>
  Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    const fs = yield* FileSystem.FileSystem;
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        lstat: (target) =>
          target.endsWith("big.bin")
            ? onWalk().pipe(
                Effect.andThen(fs.lstat(target)),
                Effect.map((info) => ({ ...info, blocks: Option.some(131_072n) })),
              )
            : fs.lstat(target),
      }),
    );
  });
const annexWorktree = Effect.fnUntraced(function* (
  fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
  worktree: string,
) {
  const adminDir = (yield* fixture.command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout;
  yield* fixture.fs.remove(`${worktree}/.git`);
  yield* fixture.fs.symlink(adminDir.trim(), `${worktree}/.git`);
});

const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));

const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* (
  sqlOverride?: SqlClient.SqlClient,
  storageCleanup: StorageCleanupSettings = DEFAULT_SERVER_SETTINGS.storageCleanup,
) {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(storageCleanup, sqlOverride ?? sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project-1",
    title: "Checkpoint cleanup",
    workspace_root: repo,
    scripts_json: "[]",
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: timestamp,
  })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    options: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: options.archived ? timestamp : null,
      deleted_at: options.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: options.source ? { type: "run", threadId: options.source } : null,
      }),
    })}`;
    if (!options.legacyOnly)
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    const refs: string[] = options.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 })}-start`,
          `${yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 3 })}-refused-start`,
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/t3/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

describe("checkpoint ref cleanup", () => {
  it.live("prunes refs owned by deleted threads after their worktree is removed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command, addThread, listRefs } =
          yield* checkpointCleanupFixture();
        const deleted = yield* addThread("deleted", { deleted: true });
        yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
        const active = yield* addThread("active");
        const retained = [
          ...active,
          ...(yield* addThread("archived", { archived: true })),
          legacyCheckpointRef("unknown-owner", 0),
        ];
        const fs = yield* FileSystem.FileSystem;
        const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
        const captureIndexOf = (ref: string) =>
          `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
        for (const ref of [deleted.at(-1)!, active.at(-1)!]) {
          yield* fs.makeDirectory(captureIndexOf(ref), { recursive: true });
        }
        yield* command(repo, ["update-ref", retained.at(-1)!, "HEAD"]);
        yield* command(repo, ["pack-refs", "--all"]);
        yield* command(repo, ["worktree", "remove", worktree]);
        const hooks = `${repo}/.git/hooks`;
        yield* fs.makeDirectory(hooks, { recursive: true });
        yield* fs.writeFileString(
          `${hooks}/reference-transaction`,
          `#!/bin/sh\ntouch '${repo}/.git/hook-ran'\n`,
        );
        yield* fs.chmod(`${hooks}/reference-transaction`, 0o755);
        yield* command(repo, ["config", "core.hooksPath", hooks]);
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.sort());
        expect(yield* fs.exists(`${repo}/.git/hook-ran`)).toBe(false);
        // A deleted thread's capture index goes with its refs; a live thread keeps its own.
        expect(yield* fs.exists(captureIndexOf(deleted.at(-1)!))).toBe(false);
        expect(yield* fs.exists(captureIndexOf(active.at(-1)!))).toBe(true);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps deleted fork ancestry while a live or archived descendant needs it", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
        const root = yield* addThread("root", { deleted: true });
        const intermediate = yield* addThread("intermediate", { deleted: true, source: "root" });
        const child = yield* addThread("child", { archived: true, source: "intermediate" });
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        // A damaged fork row no longer names its source, but its transfer does.
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers ${sql.insert({
          context_transfer_id: "transfer:intermediate",
          source_thread_id: "root",
          target_thread_id: "intermediate",
          type: "fork",
          status: "consumed",
          updated_at: DateTime.formatIso(at(0)),
          payload_json: "{}",
        })}`;
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = '!' || payload_json WHERE thread_id = 'intermediate'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([...root, ...intermediate, ...child].sort());
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = substr(payload_json, 2) WHERE thread_id = 'intermediate'`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
        yield* service.runNow;
        expect(yield* listRefs()).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("removes a deleted thread's checkpoint rows once its refs are gone", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, addThread } = yield* checkpointCleanupFixture();
        const ids = ["deleted", "deleted-ancestor", "fork", "active"] as const;
        yield* addThread("deleted", { deleted: true });
        yield* addThread("deleted-ancestor", { deleted: true });
        yield* addThread("fork", { source: "deleted-ancestor" });
        yield* addThread("active");
        for (const id of ids) {
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoints ${sql.insert({
            checkpoint_id: `checkpoint:${id}`,
            thread_id: id,
            scope_id: `scope:${id}`,
            node_id: `node:${id}`,
            ordinal_within_scope: 0,
            status: "ready",
            captured_at: DateTime.formatIso(at(0)),
            payload_json: "{}",
          })}`;
        }
        yield* service.runNow;
        const remaining = (table: "checkpoints" | "checkpoint_scopes") =>
          sql<{ readonly threadId: string }>`
            SELECT DISTINCT thread_id AS "threadId"
            FROM ${sql(`orchestration_v2_projection_${table}`)}
            ORDER BY thread_id
          `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
        const kept = ["active", "deleted-ancestor", "fork"];
        expect(yield* remaining("checkpoints")).toEqual(kept);
        expect(yield* remaining("checkpoint_scopes")).toEqual(kept);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("keeps a deinitialized submodule's scope until its refs can be listed", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, sql, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
        const source = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-submodule-" });
        yield* command(source, ["clone", "--no-hardlinks", repo, "."]);
        const fileProtocol = ["-c", "protocol.file.allow=always"];
        yield* command(repo, [...fileProtocol, "submodule", "add", source, "nested"]);
        yield* command(repo, ["commit", "-m", "add submodule"]);
        const nested = `${repo}/nested`;
        const scopeId = CheckpointScopeId.make("scope:nested");
        const ref = yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 });
        yield* command(nested, ["update-ref", ref, "HEAD"]);
        yield* addThread("deleted", { deleted: true, legacyOnly: true });
        yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
          scope_id: scopeId,
          thread_id: "deleted",
          node_id: "node:nested",
          kind: "manual",
          ordinal_within_parent: 0,
          advances_app_run_count: 0,
          created_at: DateTime.formatIso(at(0)),
          payload_json: JSON.stringify({ cwd: nested, repositoryPath: nested }),
        })}`;
        const scopes = sql<{ readonly scopeId: string }>`
          SELECT scope_id AS "scopeId" FROM orchestration_v2_projection_checkpoint_scopes
        `.pipe(Effect.map((rows) => rows.map((row) => row.scopeId)));
        // Git now answers from the parent repository, which holds none of the scope's refs.
        yield* command(repo, ["submodule", "deinit", "-f", "nested"]);
        yield* service.runNow;
        expect(yield* scopes).toEqual([scopeId]);
        yield* command(repo, [...fileProtocol, "submodule", "update", "--init", "nested"]);
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toContain(ref);
        yield* service.runNow;
        expect((yield* command(nested, ["for-each-ref", "refs/t3/"])).stdout).toBe("");
        expect(yield* scopes).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live(
    "prunes many deleted threads' refs in a repository whose ref listing exceeds the output limit",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, command, addThread } = yield* checkpointCleanupFixture();
          for (let i = 0; i < 33; i++) yield* addThread(`deleted-${i}`, { deleted: true });
          const head = (yield* command(repo, ["rev-parse", "HEAD"])).stdout.trim();
          const livePrefix = (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make("scope:live"),
            ordinalWithinScope: 0,
          })).slice(0, -1);
          yield* command(repo, ["pack-refs", "--all"]);
          const packedRefs = `${repo}/.git/packed-refs`;
          const packed = (yield* fs.readFileString(packedRefs)).replace(/^#.*\n/, "");
          const live = Array.from({ length: 250_000 }, (_, n) => `${head} ${livePrefix}${n}\n`);
          yield* fs.writeFileString(packedRefs, packed + live.join(""));
          yield* service.runNow;
          // Every live ref is under refs/t3/orchestration-v2/, so only deleted threads' refs list here.
          const left = yield* command(repo, ["for-each-ref", "refs/t3/checkpoints/"]);
          expect(left.stdout).toBe("");
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("plans the retained ancestry once and probes deleted threads by key", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
        );
        yield* addThread("root", { deleted: true });
        yield* addThread("intermediate", { deleted: true, source: "root" });
        yield* addThread("child", { source: "intermediate" });
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        expect(yield* listRefs()).not.toHaveLength(0);
        const planOf = (match: (text: string) => boolean) => {
          const statement = statements.find((candidate) => match(candidate.compile()[0]));
          expect(statement).toBeDefined();
          const [text, params] = statement!.compile();
          return sql
            .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
        };
        // A correlated CO-ROUTINE re-runs the recursive CTE once per deleted thread.
        const candidates = yield* planOf((text) => text.includes("retained_checkpoint_threads"));
        expect(candidates).not.toContain("CO-ROUTINE retained_checkpoint_threads");
        // A bare SCAN reads every live thread to find the few deleted ones.
        expect(candidates).not.toMatch(/^SCAN t$/m);
        const batchDelete = yield* planOf((text) =>
          text.includes("DELETE FROM orchestration_v2_projection_checkpoint_scopes"),
        );
        expect(batchDelete).not.toMatch(/SCAN orchestration_v2_projection_threads/);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live("reads only deleted threads that still have a worktree, by index", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const statements: Array<Statement.Statement<unknown>> = [];
        const { service, addThread } = yield* checkpointCleanupFixture(
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const statement = Reflect.apply(target, thisArg, args);
              if (Array.isArray(args[0])) statements.push(statement);
              return statement;
            },
          }),
          { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
        );
        yield* addThread("active");
        yield* addThread("deleted", { deleted: true });
        yield* service.runNow;
        const statement = statements.find((candidate) => {
          const text = candidate.compile()[0];
          return (
            text.includes('SELECT t.payload_json, p.workspace_root AS "workspaceRoot"') &&
            text.includes("t.deleted_at IS NOT NULL")
          );
        });
        expect(statement).toBeDefined();
        const [text, params] = statement!.compile();
        const plan = yield* sql
          .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));
        // A bare SCAN reads and decodes every live thread and worktree-less tombstone.
        expect(plan).not.toContain("SCAN t");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each(["threads", "checkpoint_scopes"] as const)(
    "cleans other deleted threads when a deleted thread's %s row is damaged",
    (table) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, sql, addThread, listRefs } = yield* checkpointCleanupFixture();
          const damaged = yield* addThread("damaged", { deleted: true });
          const deleted = yield* addThread("deleted", { deleted: true });
          const active = yield* addThread("active");
          yield* sql`UPDATE ${sql(`orchestration_v2_projection_${table}`)}
            SET payload_json = '' WHERE thread_id = 'damaged'`;
          yield* service.runNow;
          // Whether the damaged thread's own refs go is left open.
          const left = (yield* listRefs()).filter((ref) => !damaged.includes(ref));
          expect(left.filter((ref) => deleted.includes(ref))).toEqual([]);
          expect(left).toEqual(active.toSorted());
          expect(
            yield* sql`SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = 'deleted'`,
          ).toEqual([]);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("cleans many deleted checkpoint scopes without removing live refs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, addThread, listRefs } = yield* checkpointCleanupFixture();
        const retained = yield* addThread("active");
        // Each deleted thread has two owned ref prefixes; exceed the targeted query limit.
        for (let index = 0; index < 33; index++) {
          yield* addThread(`deleted-${index}`, { deleted: true });
        }
        yield* service.runNow;
        expect(yield* listRefs()).toEqual(retained.toSorted());
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
});

it.live.each(["repository", "uppercase", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        if (kind === "uppercase") {
          yield* command(repo, ["worktree", "add", "-b", "nested", nested]);
        } else {
          yield* command(repo, [
            "clone",
            "--no-hardlinks",
            ...(kind === "bare" ? ["--bare"] : []),
            repo,
            nested,
          ]);
        }
        if (kind === "uppercase") yield* fs.rename(`${nested}/.git`, `${nested}/.GIT`);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Has ignored files (dist/nested/"),
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
        expect(
          (yield* command(nested, [
            ...(kind === "uppercase"
              ? [
                  `--git-dir=${(yield* fs.readFileString(`${nested}/.GIT`)).trim().slice(8)}`,
                  "--work-tree=.",
                ]
              : []),
            "-c",
            "safe.bareRepository=all",
            "rev-parse",
            "--is-bare-repository",
          ])).stdout.trim(),
        ).toBe(String(kind === "bare"));
      }),
    ),
);

it.live("removes a clean worktree whose bare-repository fixture is tracked by the parent", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
      setPolicy("tracked-changes");
      const fixture = `${repo}/test/data/gitdata`;
      yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
      yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
      yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
      yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
      yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
      yield* command(repo, ["add", "test"]);
      yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
      yield* command(worktree, ["merge", "--ff-only", "main"]);
      expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
    }),
  ),
);

it.live(
  "keeps a worktree whose tracked bare-repository fixture holds ignored refs and objects",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const fixture = `${repo}/test/data/gitdata`;
        yield* fs.makeDirectory(`${fixture}/objects/pack`, { recursive: true });
        yield* fs.makeDirectory(`${fixture}/refs/heads`, { recursive: true });
        yield* fs.writeFileString(`${fixture}/HEAD`, "ref: refs/heads/main\n");
        yield* fs.writeFileString(`${fixture}/objects/pack/fixture.pack`, "pack\n");
        yield* fs.writeFileString(`${fixture}/refs/heads/main`, "0".repeat(40) + "\n");
        yield* fs.writeFileString(`${fixture}/.gitignore`, "/objects/\n/refs/\n");
        yield* command(repo, ["add", "--force", "test"]);
        yield* command(repo, ["commit", "-m", "add bare repository test fixture"]);
        yield* command(worktree, ["merge", "--ff-only", "main"]);
        const local = `${worktree}/test/data/gitdata`;
        yield* fs.makeDirectory(`${local}/objects/ab`, { recursive: true });
        yield* fs.writeFileString(`${local}/objects/ab/cdef`, "only copy of a commit\n");
        yield* fs.writeFileString(`${local}/refs/heads/private`, "a".repeat(40) + "\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        const report = yield* service.runNow;
        expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("Has ignored files (test/data/gitdata/"),
        });
        expect(yield* fs.readFileString(`${local}/refs/heads/private`)).toBe("a".repeat(40) + "\n");
      }),
    ),
);

const submoduleCleanupFixture = (folder = "module") =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/${folder}`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, folder],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
        yield* command(repo, ["merge", "--ff-only", "feature"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

it.live("removes a task folder's clean worktrees and keeps the one with uncommitted work", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const {
        service,
        fs,
        repo,
        command,
        setTaskFolders,
        setThreads,
        setPolicy,
        setBranchPullRequests,
      } = yield* cleanupFixture().pipe(withBigFiles());
      const trackedRepository = Effect.fnUntraced(function* (name: string) {
        const folder = `${repo}/dist/${name}`;
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* command(folder, ["init", "-b", "main"]);
        yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
        yield* command(folder, ["config", "user.name", "Cleanup test"]);
        yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
        yield* fs.writeFileString(`${folder}/.gitignore`, "node_modules/\n");
        yield* command(folder, ["add", "."]);
        yield* command(folder, ["commit", "-m", "initial"]);
        yield* command(folder, ["remote", "add", "fixture", folder]);
        return { name, path: folder };
      });
      const api = yield* trackedRepository("api");
      const web = yield* trackedRepository("vendor");
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [api, web],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      setTaskFolders(taskFolders);
      setThreads([
        shell({ branch: "task", worktreePath: root }),
        shell({
          id: ThreadId.make("thread-recent-checkout"),
          branch: "task",
          worktreePath: `${root}/dist/api`,
          lineage: {
            rootThreadId: ThreadId.make("thread-recent-checkout"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          createdAt: at(-DAY_MS),
          updatedAt: at(-DAY_MS),
        }),
      ]);
      const shared = yield* service.runNow;
      expect(shared.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "kept",
        reason: "Shared by 2 threads",
      });
      expect(yield* fs.exists(`${root}/dist/api/tracked.txt`)).toBe(true);

      // A nested worktree's uncommitted work must survive its thread's cleanup.
      yield* fs.writeFileString(`${root}/dist/api/tracked.txt`, "uncommitted\n");
      yield* fs.writeFileString(`${api.path}/.git/info/exclude`, "node_modules/\n");
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);

      setBranchPullRequests({ [root + "/dist/vendor#task"]: unmergedRequest("task", "open") });
      const pending = yield* service.runNow;
      expect(pending.entries.find((entry) => entry.path === root + "/dist/vendor")?.outcome).toBe(
        "kept",
      );
      setBranchPullRequests({});
      let deferred = false;
      let lockDuringCheck = false;
      setTaskFolders({
        find: taskFolders.find,
        remove: (input) =>
          taskFolders.remove({
            ...input,
            inspect: (checkout, phase) =>
              input.inspect!(checkout, phase).pipe(
                Effect.map((result) => {
                  if (checkout.worktreePath !== root + "/dist/vendor" || !result.beforeRemove)
                    return result;
                  return {
                    ...result,
                    beforeRemove: Effect.suspend(() => {
                      if (lockDuringCheck) {
                        return result.beforeRemove!.pipe(
                          Effect.tap(() =>
                            command(web.path, ["worktree", "lock", checkout.worktreePath]).pipe(
                              Effect.orDie,
                            ),
                          ),
                        );
                      }
                      deferred = true;
                      setBranchPullRequests({
                        [checkout.worktreePath + "#task"]: unmergedRequest("task", "open"),
                      });
                      return result.beforeRemove!;
                    }),
                  };
                }),
              ),
          }),
      });
      const reopened = yield* service.runNow;
      expect(deferred).toBe(true);
      expect(reopened.entries.find((entry) => entry.path === root + "/dist/vendor")?.outcome).toBe(
        "kept",
      );
      expect(yield* fs.exists(root + "/dist/vendor/tracked.txt")).toBe(true);
      setBranchPullRequests({});
      lockDuringCheck = true;
      const lockedLate = yield* service.runNow;
      expect(
        lockedLate.entries.find((entry) => entry.path === root + "/dist/vendor"),
      ).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("locked working tree"),
      });
      expect(yield* fs.exists(root + "/dist/vendor/tracked.txt")).toBe(true);
      yield* command(web.path, ["worktree", "unlock", root + "/dist/vendor"]);
      setTaskFolders(taskFolders);
      const protectedRoot = root + "/dist/vendor/node_modules";
      yield* writeViteMarker(fs, protectedRoot);
      const protectedReport = yield* service.runNow;
      expect(
        protectedReport.entries.find((entry) => entry.path === root + "/dist/vendor"),
      ).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("dist/vendor/node_modules/.vite/deps/package.json"),
      });
      yield* fs.remove(protectedRoot, { recursive: true });
      yield* fs.makeDirectory(`${root}/dist/api/node_modules`);
      yield* fs.writeFileString(`${root}/dist/api/node_modules/big.bin`, "package\n");
      yield* command(`${root}/dist/vendor`, ["switch", "-c", "feature/web"]);
      const report = yield* service.runNow;

      expect(
        report.entries
          .filter((entry) => entry.path?.startsWith(root))
          .map(({ path, outcome, reason }) => ({ path, outcome, reason }))
          .toSorted((left, right) => left.path!.localeCompare(right.path!)),
      ).toEqual([
        { path: root, outcome: "kept", reason: "Holds a repository that was kept" },
        {
          path: `${root}/dist/api`,
          outcome: "kept",
          reason: "Has uncommitted changes (1 file). Deleted node_modules to free disk space",
        },
        { path: `${root}/dist/vendor`, outcome: "removed", reason: expect.any(String) },
      ]);
      expect(
        report.entries.find((entry) => entry.path === `${root}/dist/vendor`)?.bytes,
      ).toBeGreaterThan(0);
      expect(yield* fs.readFileString(`${root}/dist/api/tracked.txt`)).toBe("uncommitted\n");
      expect(yield* fs.exists(`${root}/dist/api/node_modules`)).toBe(false);
      expect(yield* fs.exists(`${root}/dist/vendor`)).toBe(false);
      expect(
        (yield* command(web.path, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
      ).toMatch(/\/heads\/feature\/web\n$/);
      // The thread is alive, so the record keeps the whole layout for when it resumes.
      expect((yield* taskFolders.find(root))?.repositories).toHaveLength(2);

      const checkout = `${root}/dist/api`;
      yield* command(checkout, ["checkout", "--", "tracked.txt"]);
      setPolicy("tracked-changes");
      yield* writeViteMarker(fs, checkout + "/node_modules");
      yield* command(api.path, ["worktree", "lock", checkout]);
      const locked = yield* service.runNow;
      expect(locked.entries.find((entry) => entry.path === checkout)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("locked working tree"),
      });
      expect(yield* fs.readFileString(checkout + "/node_modules/.vite/deps/package.json")).toBe(
        viteMarker,
      );
      yield* command(api.path, ["worktree", "unlock", checkout]);

      // Git deletes the checkout, then fails on metadata it cannot delete.
      const adminDir = (yield* command(checkout, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      const stuck = `${adminDir}/scratch`;
      yield* fs.makeDirectory(stuck);
      yield* fs.writeFileString(`${stuck}/f`, "x\n");
      yield* fs.chmod(stuck, 0o555);
      yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
      const second = yield* service.runNow;

      expect(second.entries.filter((entry) => entry.path?.startsWith(root))).toEqual(
        [`${root}/dist/api`, root].map((path) =>
          expect.objectContaining({ path, outcome: "kept" }),
        ),
      );
      expect(yield* fs.exists(`${root}/dist/api`)).toBe(false);
      // Git may have already removed the backlink. A writable directory is not proof of identity.
      expect((yield* service.runNow).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: root, outcome: "removed" }),
          expect.objectContaining({ path: checkout, outcome: "kept" }),
        ]),
      );
      expect(yield* fs.exists(root)).toBe(false);
      yield* fs.chmod(stuck, 0o755);
      expect((yield* service.runNow).entries).toEqual([
        expect.objectContaining({ path: checkout, outcome: "kept" }),
      ]);
      expect(yield* fs.exists(adminDir)).toBe(true);
      expect(yield* fs.readFileString(`${api.path}/tracked.txt`)).toBe("original\n");
    }),
  ),
);

it.live("keeps the records of missing worktrees when a task folder is cleaned", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads } = yield* cleanupFixture();
      const api = `${repo}/dist/api`;
      yield* command(repo, ["clone", repo, api]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: api }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const disk = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-disk-" });
      yield* command(api, ["worktree", "add", "--detach", `${disk}/mounted`, "main"]);
      yield* fs.rename(`${disk}/mounted`, `${disk}/unmounted`);
      yield* fs.rename(`${root}/dist/api`, `${disk}/moved`);
      setTaskFolders(taskFolders);
      setThreads([shell({ branch: "task", worktreePath: root })]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === `${root}/dist/api`),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("missing") });
      yield* fs.makeDirectory(`${root}/dist`, { recursive: true });
      yield* fs.rename(`${disk}/moved`, `${root}/dist/api`);
      expect((yield* command(`${root}/dist/api`, ["status", "--porcelain"])).stdout).toBe("");

      // A deletion the user confirmed drops the missing checkout's record, and only that one.
      yield* fs.remove(`${root}/dist/api`, { recursive: true });
      expect((yield* command(api, ["worktree", "list"])).stdout).toContain(root);
      yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });
      expect((yield* command(api, ["worktree", "list"])).stdout).not.toContain(root);
      yield* fs.rename(`${disk}/unmounted`, `${disk}/mounted`);
      expect((yield* command(`${disk}/mounted`, ["status", "--porcelain"])).stdout).toBe("");
    }),
  ),
);

it.each([
  ["deleted", { deletedAt: at(0) }, [], true],
  ["settled", { settledAt: at(0) }, [], true],
  ["bound to another checkout", { worktreePath: "/other" }, [], true],
  ["not bound yet", { worktreePath: null }, [], false],
  ["only has the launch's own run", {}, [1], false],
  ["ran again there", {}, [1, 2], true],
] as const)("a stopped launch holds its checkout until its thread moves on (%s)", (...row) => {
  const [, thread, ordinals, outgrown] = row;
  expect(
    launchOutgrown(
      { launch_key: "run-1", bound_path: "/checkout" },
      shell({ worktreePath: "/checkout", ...thread }),
      ordinals.map((ordinal) => ({
        id: RunId.make(`run-${ordinal}`),
        ordinal,
        startedAt: at(0),
        completedAt: at(0),
      })),
    ),
  ).toBe(outgrown);
});

it.live.each([
  {
    name: "removes a task folder whose thread's pull request was merged",
    trackedCommit: false,
    outcome: "removed",
  },
  {
    name: "keeps a merged task folder whose tracked checkout has an unpushed commit",
    trackedCommit: true,
    outcome: "kept",
  },
  {
    name: "removes a task folder detached at the head of a squash-merged pull request with its branch deleted",
    trackedCommit: false,
    detachedReview: true,
    outcome: "removed",
  },
] as const)("$name", ({ trackedCommit, outcome, ...row }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, repo, command, setTaskFolders, setThreads, setBranchPullRequests } =
        yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
        }).pipe(withBigFiles());
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      yield* command(folder, ["remote", "add", "fixture", folder]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (trackedCommit) {
        const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
        yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unpushed\n");
        yield* command(trackedCheckout, ["commit", "-am", "unpushed"]);
        // Its work is not merged, so cleanup is not due there and its packages stay as well.
        yield* fs.writeFileString(`${folder}/.git/info/exclude`, "node_modules/\n");
        yield* fs.makeDirectory(`${trackedCheckout}/node_modules`);
        yield* fs.writeFileString(`${trackedCheckout}/node_modules/big.bin`, "package\n");
        yield* fs.writeFileString(`${trackedCheckout}/notes.txt`, "local\n");
      }
      // The project's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-am", "ship"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(repo, ["rev-parse", "task"])).stdout.trim();
      const detachedReview = "detachedReview" in row;
      if (detachedReview) {
        yield* command(projectCheckout, ["checkout", "--detach"]);
        yield* command(repo, ["merge", "--squash", "task"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["branch", "-D", "task"]);
        yield* command(repo, ["push", "origin", "--delete", "task"]);
      } else {
        yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      }
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: detachedReview ? "t3/review-task" : "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      const report = yield* service.runNow;

      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({ outcome });
      expect(yield* fs.exists(root)).toBe(outcome === "kept");
      if (trackedCommit)
        expect(yield* fs.exists(`${root}/dist/api/node_modules/big.bin`)).toBe(true);
    }),
  ),
);

it.live.each([
  {
    name: "removes a task folder whose pull request merged in a tracked repository",
    advances: false,
  },
  {
    name: "keeps a task folder whose tracked checkout gains a pushed commit during the lookup",
    advances: true,
  },
])("$name", ({ advances }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const {
        service,
        fs,
        repo,
        command,
        setTaskFolders,
        setThreads,
        setBranchPullRequests,
        setDuringPullRequestLookup,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeUnchanged: false,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      yield* command(repo, ["push", "origin", "main"]);
      const trackedRemote = yield* fs.makeTempDirectoryScoped({
        prefix: "cleanup-tracked-remote-",
      });
      yield* command(trackedRemote, ["init", "--bare", "-b", "main"]);
      const folder = `${repo}/dist/api`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      yield* command(folder, ["remote", "add", "fixture", folder]);
      yield* command(folder, ["remote", "add", "origin", trackedRemote]);
      yield* command(folder, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "api", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      const trackedCheckout = taskFolder.repositories[0]!.worktreePath;
      // Only the tracked repository's branch was pushed, reviewed and merged.
      yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "shipped\n");
      yield* command(trackedCheckout, ["commit", "-am", "ship"]);
      yield* command(trackedCheckout, ["push", "origin", "task"]);
      const headSha = (yield* command(trackedCheckout, ["rev-parse", "HEAD"])).stdout.trim();
      yield* command(folder, ["fetch", "origin"]);
      yield* command(folder, ["merge", "--no-ff", "-m", "merge pull request", "origin/task"]);
      yield* command(folder, ["push", "origin", "main"]);
      yield* command(trackedCheckout, ["fetch", "origin"]);
      // The pull request lives in the tracked repository, so only its checkout finds it.
      setBranchPullRequests({
        [`${trackedCheckout}#task`]: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/api/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha,
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      // An outside Git client commits and pushes to the branch after the pull request merged.
      if (advances)
        setDuringPullRequestLookup((cwd) =>
          cwd === trackedCheckout
            ? Effect.gen(function* () {
                yield* fs.writeFileString(`${trackedCheckout}/tracked.txt`, "unmerged\n");
                yield* command(trackedCheckout, ["commit", "-am", "later"]);
                yield* command(trackedCheckout, ["push", "origin", "task"]);
              }).pipe(Effect.orDie)
            : Effect.void,
        );

      const report = yield* service.runNow;

      if (advances) {
        expect(report.entries.find((entry) => entry.path === trackedCheckout)).toMatchObject({
          outcome: "kept",
          reason: "Commit changed since check",
        });
        expect(yield* fs.exists(trackedCheckout)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  ),
);

const mergedTaskFolderWithNestedCheckout = (
  unregisteredGitlinkFiles: boolean,
  withTeardown?: "gitlink" | "ignored checkout",
  deleteWhileEdited = false,
) =>
  runCleanupTest(
    Effect.gen(function* () {
      const ignoredNestedCheckout = withTeardown === "ignored checkout";
      const {
        service,
        fs,
        repo,
        command,
        setTaskFolders,
        setThreads,
        setDeletedThreads,
        setBranchPullRequests,
      } = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        ...(ignoredNestedCheckout ? { worktreeKeepWhen: "tracked-changes" } : {}),
        worktreeOnMerge: true,
        worktreeOnDelete: true,
        worktreeAfterDays: null,
        worktreeSettledAfterDays: null,
      });
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
      yield* command(remote, ["init", "--bare", "-b", "main"]);
      yield* command(repo, ["remote", "add", "origin", remote]);
      const folder = `${repo}/nested`;
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* command(folder, ["init", "-b", "main"]);
      yield* command(folder, ["config", "user.email", "cleanup@example.test"]);
      yield* command(folder, ["config", "user.name", "Cleanup test"]);
      yield* fs.writeFileString(`${folder}/tracked.txt`, "original\n");
      if (ignoredNestedCheckout)
        yield* fs.writeFileString(`${folder}/.gitignore`, "/.vite/\n/task-cache\n");
      yield* command(folder, ["add", "."]);
      yield* command(folder, ["commit", "-m", "initial"]);
      yield* command(folder, ["remote", "add", "fixture", folder]);
      if (ignoredNestedCheckout) {
        yield* fs.writeFileString(`${repo}/.gitignore`, "/nested/\n");
        yield* command(repo, ["add", ".gitignore"]);
      } else {
        // An embedded repository added without a .gitmodules entry is recorded as a gitlink.
        yield* command(repo, ["add", "nested"]);
      }
      if (unregisteredGitlinkFiles) {
        const commit = (yield* command(folder, ["rev-parse", "HEAD"])).stdout.trim();
        yield* command(repo, ["update-index", "--add", "--cacheinfo", `160000,${commit},other`]);
      }
      if (withTeardown) {
        yield* fs.writeFileString(
          `${repo}/layout.cjs`,
          `const { execFileSync } = require("node:child_process");
const { statSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { T3_WORKTREE_PROJECT_PATH: project, T3_WORKTREE_BRANCH: branch } = process.env;
const nested = join(project, "nested");
const [operation, requiredFile] = process.argv.slice(2);
if (operation === "create") {
  execFileSync("git", ["worktree", "add", "-b", branch, project, "main"]);
  execFileSync("git", ["-C", "nested", "worktree", "add", "-b", branch, nested, "main"]);
  writeFileSync("task-cache", "");
} else {
  statSync(join(nested, requiredFile));
  unlinkSync("task-cache");
}`,
        );
        yield* fs.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({
            worktreeLayout: {
              create: "node layout.cjs create",
              remove: `node layout.cjs remove ${ignoredNestedCheckout ? ".vite/deps/package.json" : "tracked.txt"}`,
            },
          }),
        );
        yield* command(repo, ["add", "t3.json", "layout.cjs"]);
      }
      yield* command(repo, ["commit", "-m", "configure nested checkout"]);
      yield* command(repo, ["push", "origin", "main"]);
      const context = yield* Layer.build(
        layerTaskFoldersWithGit({
          refreshIndexBeforeReturning: true,
          workspaceRoot: repo,
          trackedFolders: [{ name: "nested", path: folder }],
          thread: null,
        }).pipe(Layer.provide(NodeCrypto.layer)),
      );
      if (withTeardown) yield* Effect.provideContext(approveLayoutCommands, context);
      const taskFolders = Context.get(context, TaskFolders.TaskFolders);
      const plan = yield* taskFolders.plan({ projectId: ProjectId.make("project-1") });
      const { taskFolder } = yield* taskFolders.create({
        plan: plan!,
        branch: "task",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      const root = taskFolder.root;
      const projectCheckout = taskFolder.projectPath;
      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(true);
      if (ignoredNestedCheckout) {
        yield* writeViteMarker(fs, projectCheckout + "/nested");
      }
      // Git status cannot see files inside a gitlink directory without its own repository.
      if (unregisteredGitlinkFiles)
        yield* fs.writeFileString(`${projectCheckout}/other/precious.txt`, "local\n");
      if (deleteWhileEdited) {
        setTaskFolders(taskFolders);
        setThreads([]);
        setDeletedThreads([
          shell({ branch: "task", worktreePath: projectCheckout, deletedAt: at(-DAY_MS) }),
        ]);
        yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "uncommitted\n");
        yield* service.runNow;
        expect(yield* fs.readFileString(`${projectCheckout}/tracked.txt`)).toBe("uncommitted\n");
        expect(yield* fs.exists(`${projectCheckout}/nested`)).toBe(false);

        yield* command(projectCheckout, ["restore", "tracked.txt"]);
        yield* service.runNow;
        expect(yield* fs.exists(root)).toBe(false);
        return;
      }
      yield* fs.writeFileString(`${projectCheckout}/tracked.txt`, "shipped\n");
      yield* command(projectCheckout, ["commit", "-m", "ship", "--", "tracked.txt"]);
      yield* command(projectCheckout, ["push", "origin", "task"]);
      yield* command(repo, ["merge", "--no-ff", "-m", "merge pull request", "task"]);
      yield* command(repo, ["push", "origin", "main"]);
      setBranchPullRequests({
        task: {
          number: 7,
          title: "Task",
          url: "https://github.com/example/repo/pull/7",
          baseRef: "main",
          headRef: "task",
          headSha: (yield* command(repo, ["rev-parse", "task"])).stdout.trim(),
          state: "merged",
          repositoryKey: null,
          updatedAt: "2026-06-08T12:00:00.000Z",
        } as GitManager.GitBranchPullRequest,
      });
      setTaskFolders(taskFolders);
      setThreads([
        shell({
          branch: "task",
          worktreePath: projectCheckout,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
        }),
      ]);

      if (ignoredNestedCheckout) {
        const unknown = `${projectCheckout}/nested/task-cache`;
        yield* fs.writeFileString(unknown, "local");
        const held = yield* service.runNow;
        expect(held.entries).toContainEqual(
          expect.objectContaining({
            outcome: "kept",
            reason: expect.stringContaining("task-cache"),
          }),
        );
        expect(yield* fs.readFileString(unknown)).toBe("local");
        expect(yield* fs.exists(`${repo}/task-cache`)).toBe(true);
        yield* fs.remove(unknown);
      }
      const report = yield* service.runNow;

      if (withTeardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(false);
      if (unregisteredGitlinkFiles) {
        expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
          outcome: "kept",
        });
        expect(yield* fs.exists(`${projectCheckout}/other/precious.txt`)).toBe(true);
        return;
      }
      expect(report.entries.find((entry) => entry.path === root)).toMatchObject({
        outcome: "removed",
      });
      expect(yield* fs.exists(root)).toBe(false);
    }),
  );

it.live(
  "removes a merged task folder whose outer repository records a tracked folder as a gitlink",
  () => mergedTaskFolderWithNestedCheckout(false),
);

it.live(
  "keeps a merged task folder whose checkout has files inside another repository's gitlink",
  () => mergedTaskFolderWithNestedCheckout(true),
);

it.live.each(["gitlink", "ignored checkout"] as const)(
  "runs the approved layout teardown before removing a merged nested checkout (%s)",
  (layout) => mergedTaskFolderWithNestedCheckout(false, layout),
);

it.live("finishes deleting a task folder after edits in the outer checkout are reverted", () =>
  mergedTaskFolderWithNestedCheckout(false, undefined, true),
);

it.live.each([
  { task: false, deinitialized: false },
  { task: true, deinitialized: false },
  { task: false, deinitialized: true },
  { task: true, deinitialized: true },
])(
  "retains late nested personal files (task $task, deinitialized $deinitialized)",
  ({ task, deinitialized }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* submoduleCleanupFixture();
        const { worktree, repo, fs, child, command, submodule } = fixture;
        if (deinitialized) yield* command(submodule, ["submodule", "deinit", "child"]);
        fixture.setOpenSessionCwd(worktree);
        fixture.setSessionLive(false);
        fixture.setPolicy("any-local-files");
        let injected = false;
        fixture.setOnLiveCheck(
          Effect.orDie(
            Effect.gen(function* () {
              if (injected || !fixture.enumeratedGitlinks()) return;
              injected = true;
              yield* fs.writeFileString(`${child}/.env`, "personal");
            }),
          ),
        );
        if (task)
          fixture.setTaskFolders({
            find: () =>
              Effect.succeed({
                root: worktree,
                projectId: shell().projectId,
                projectRoot: repo,
                anchor: repo,
                projectPath: worktree,
                projectIsWorktree: true,
                repositories: [],
              }),
            remove: ({ inspect }) =>
              Effect.gen(function* () {
                const check = yield* inspect!(
                  { worktreePath: worktree, repositoryPath: repo },
                  "remove",
                );
                const reason = check.keep ?? (yield* check.beforeRemove!);
                expect(reason).toContain("submodule");
                return { removed: [], kept: [{ path: worktree, reason: reason! }] };
              }),
          });
        const outcome = (yield* fixture.service.runNow).entries.find(
          (entry) => entry.path === worktree,
        );
        expect(injected).toBe(true);
        expect(outcome?.outcome).toBe("kept");
        expect(yield* fs.readFileString(`${child}/.env`)).toBe("personal");
      }),
    ),
);

it.live.each([
  { task: true, change: "owner" },
  { task: false, change: "owner" },
  { task: true, change: "head" },
  { task: false, change: "head" },
])("rechecks $change after nested inspection (task $task)", ({ task, change }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { repo, worktree, fs, command } = fixture;
      const alias = (yield* fs.makeTempDirectoryScoped()) + "/attachment";
      yield* fs.symlink(worktree, alias);
      let injected = false;
      fixture.duringSecondWalk(
        Effect.gen(function* () {
          injected = true;
          if (change === "head")
            yield* command(worktree, ["commit", "--allow-empty", "-m", "late"]);
          else
            fixture.setThreads([
              shell({ branch: "feature", worktreePath: worktree }),
              shell({ id: ThreadId.make("late-binding"), branch: "feature", worktreePath: alias }),
            ]);
        }).pipe(Effect.orDie),
      );
      if (task)
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: worktree,
              projectId: shell().projectId,
              projectRoot: repo,
              anchor: repo,
              projectPath: worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: ({ inspect }) =>
            Effect.gen(function* () {
              const result = yield* inspect!(
                { worktreePath: worktree, repositoryPath: repo },
                "remove",
              );
              expect(result.keep).toBeTruthy();
              return { removed: [], kept: [{ path: worktree, reason: result.keep! }] };
            }),
        });
      const report = yield* fixture.service.runNow;
      expect(injected).toBe(true);
      expect(report.entries.find((item) => item.path === worktree)?.outcome).toBe("kept");
      expect(yield* fs.exists(worktree)).toBe(true);
    }),
  ),
);

it.live.each(
  [false, true].flatMap((task) =>
    (["parent", "nested", "deinitialized", "clean"] as const).map((target) => ({ task, target })),
  ),
)("rechecks $target after the post-walk ownership read (task $task)", ({ task, target }) =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { worktree, repo, fs, child, command, submodule } = fixture;
      fixture.setPolicy("any-local-files");
      if (target === "deinitialized") yield* command(submodule, ["submodule", "deinit", "child"]);
      const file = (target === "parent" ? worktree : child) + "/.env";
      let reached = false;
      fixture.afterBindingRead(
        Effect.gen(function* () {
          reached = true;
          if (target !== "clean") yield* fs.writeFileString(file, "preserve me");
        }).pipe(Effect.orDie),
      );
      if (task)
        fixture.setTaskFolders({
          find: () =>
            Effect.succeed({
              root: worktree,
              projectId: shell().projectId,
              projectRoot: repo,
              anchor: repo,
              projectPath: worktree,
              projectIsWorktree: true,
              repositories: [],
            }),
          remove: ({ inspect }) =>
            Effect.gen(function* () {
              const check = yield* inspect!(
                { worktreePath: worktree, repositoryPath: repo },
                "remove",
              );
              const hold = check.keep ?? (yield* check.beforeRemove!);
              if (hold) return { removed: [], kept: [{ path: worktree, reason: hold }] };
              if (target !== "clean") return yield* Effect.die("missed a late file");
              yield* command(repo, ["worktree", "remove", "--force", worktree]).pipe(Effect.orDie);
              return { removed: [worktree], kept: [] };
            }),
        });
      const report = yield* fixture.service.runNow;
      expect(reached).toBe(true);
      expect(report.entries.find((item) => item.path === worktree)?.outcome).toBe(
        target === "clean" ? "removed" : "kept",
      );
      if (target === "clean") expect(yield* fs.exists(worktree)).toBe(false);
      else expect(yield* fs.readFileString(file)).toBe("preserve me");
    }),
  ),
);

it.live.each(
  [false, true].flatMap((task) =>
    [false, true].flatMap((retarget) =>
      (["metadata", "fork"] as const).map((via) => ({ task, retarget, via })),
    ),
  ),
)(
  "serializes a $via binding after the final list (task $task, retarget $retarget)",
  ({ task, retarget, via }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { worktree, repo, fs } = fixture;
        const path = yield* Path.Path;
        const runtime = yield* Layer.build(
          ProviderReplayHarness.layerWithRegistry(
            { name: "retention-bind" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { runEffectWorker: false },
          ),
        );
        const engine = Context.get(runtime, Orchestrator.OrchestratorV2);
        const outside = yield* fs.makeTempDirectoryScoped();
        const alias = path.join(outside, "alias");
        yield* fs.symlink(worktree, alias);
        const target = yield* fs.realPath(worktree);
        const create = (threadId: ThreadId) =>
          engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: shell().projectId,
            createdBy: "user",
            creationSource: "web",
            modelSelection: shell().modelSelection,
            title: "Reserved path",
            runtimeMode: "full-access",
            interactionMode: "default",
            worktreePath: null,
            branch: null,
          });
        const bind = (threadId: ThreadId, worktreePath: string | null) =>
          engine.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${threadId}:${worktreePath ? "bind" : "clear"}`),
            threadId,
            worktreePath,
            branch: worktreePath ? "feature" : null,
          });
        const joining = ThreadId.make("joining");
        const unrelated = ThreadId.make("unrelated");
        const source = ThreadId.make("source");
        const fork = (sourceThreadId: ThreadId, targetThreadId: ThreadId) =>
          engine.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`${targetThreadId}:fork`),
            sourceThreadId,
            targetThreadId,
            sourcePoint: { type: "latest_stable" },
            sideChat: true,
            createdBy: "user",
            creationSource: "web",
          });
        if (via === "metadata") yield* create(joining);
        else {
          yield* create(source);
          yield* bind(source, alias);
        }
        yield* create(unrelated);
        const listed = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const waiting = yield* Deferred.make<void>();
        fixture.afterBindingRead(
          Deferred.succeed(listed, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        );
        if (task)
          fixture.setTaskFolders({
            find: () =>
              Effect.succeed({
                root: worktree,
                projectId: shell().projectId,
                projectRoot: repo,
                anchor: repo,
                projectPath: worktree,
                projectIsWorktree: true,
                repositories: [],
              }),
            remove: ({ inspect }) =>
              Effect.gen(function* () {
                const result = yield* inspect!(
                  { worktreePath: worktree, repositoryPath: repo },
                  "remove",
                );
                const reason = result.keep ?? (yield* result.beforeRemove!);
                if (!reason) return yield* Effect.die("binding missed during task removal");
                return { removed: [], kept: [{ path: worktree, reason }] };
              }),
          });
        const tracker = yield* Quiescence.Quiescence;
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkScoped);
        yield* Deferred.await(listed);
        const writer = yield* (via === "fork" ? fork(source, joining) : bind(joining, alias)).pipe(
          Effect.provideService(Quiescence.Quiescence, {
            ...tracker,
            waiting: (io) =>
              Effect.suspend(() => {
                if (bindingRequested(path, target)) Deferred.doneUnsafe(waiting, Effect.void);
                return tracker.waiting(io);
              }),
          }),
          Effect.result,
          Effect.forkScoped,
        );
        yield* Effect.gen(function* () {
          // A fork that skips the reservation finishes instead of waiting.
          yield* Deferred.await(waiting).pipe(
            Effect.raceFirst(
              Fiber.await(writer).pipe(
                Effect.andThen(Effect.die("the binding did not wait for the removal")),
              ),
            ),
          );
          yield* bind(unrelated, repo);
          if (via === "fork") yield* fork(unrelated, ThreadId.make("disjoint-fork"));
          else expect((yield* engine.getThreadProjection(joining)).thread.worktreePath).toBeNull();
          if (retarget) {
            yield* fs.rename(alias, path.join(outside, "old"));
            yield* fs.symlink(repo, alias);
          }
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
        expect((yield* Fiber.join(cleanup)).entries.find((e) => e.path === worktree)).toMatchObject(
          { outcome: "kept", reason: "Workspace binding is pending" },
        );
        expect((yield* Fiber.join(writer))._tag).toBe(retarget ? "Failure" : "Success");
        if (via === "metadata" || !retarget)
          expect((yield* engine.getThreadProjection(joining)).thread.worktreePath).toBe(
            retarget ? null : alias,
          );
        expect(yield* fs.exists(worktree)).toBe(true);
        if (!retarget) yield* bind(joining, null);
        fixture.setTaskFolders({
          find: () => Effect.succeed(null),
          remove: () => Effect.die("unexpected task"),
        });
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.timeout("60 seconds")),
    ),
);

it.live.each(["ignored", "dependency", "clean"] as const)(
  "puts the checkout back when a file appears after the last file check (%s)",
  (target) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        const { worktree, fs } = fixture;
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        const file = `${worktree}/${target === "dependency" ? "node_modules/draft" : ".env"}`;
        const reads: number[] = [];
        // The third read is the last step of the removal's own check, after every file check.
        fixture.setOnHoldRead((read) => {
          reads.push(read);
          return read === 3 && target !== "clean"
            ? Effect.orDie(fs.writeFileString(file, "preserve me"))
            : Effect.void;
        });
        const report = yield* fixture.service.runNow;
        expect(reads).toEqual([1, 2, 3]);
        const entry = report.entries.find((item) => item.path === worktree);
        if (target === "clean") {
          expect(entry?.outcome).toBe("removed");
          expect(yield* fs.exists(worktree)).toBe(false);
        } else {
          expect(entry).toMatchObject({
            outcome: "kept",
            reason: "Files changed since the inspection",
          });
          expect(yield* fs.readFileString(file)).toBe("preserve me");
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("original\n");
          expect((yield* fixture.command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        }
        expect(
          (yield* fs.readDirectory(fixture.config.worktreesDir)).filter(
            (name) => name.includes(".inspecting-") || name.includes(".removing-"),
          ),
        ).toEqual([]);
      }),
    ),
);

it.live("keeps a stash made in a submodule after its history was read", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { worktree, submodule, fs, command, service } = fixture;
      fixture.setOnHoldRead((read) =>
        read === 1
          ? Effect.orDie(
              fs
                .writeFileString(`${submodule}/tracked.txt`, "stashed work\n")
                .pipe(Effect.andThen(command(submodule, ["stash", "push"]))),
            )
          : Effect.void,
      );
      const report = yield* service.runNow;
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Submodule has commits not on a remote-tracking ref",
      });
      expect((yield* command(submodule, ["show", "stash@{0}:tracked.txt"])).stdout).toBe(
        "stashed work\n",
      );
      yield* command(submodule, ["stash", "drop"]);
      yield* command(submodule, ["reflog", "expire", "--expire=now", "--all"]);
      fixture.setOnHoldRead(() => Effect.void);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree)?.outcome,
      ).toBe("removed");
    }),
  ),
);

it.live("leaves a checkout with submodules to Delete now", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fixture = yield* submoduleCleanupFixture();
      const { worktree, fs, service } = fixture;
      yield* fixture.activate(Stream.empty);
      const [automatic] = yield* service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(automatic?.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: "Contains submodules, which only Delete now removes",
      });
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree)?.outcome,
      ).toBe("removed");
      expect(yield* fs.exists(worktree)).toBe(false);
    }),
  ),
);

it.live.each(["with", "without"])(
  "keeps files inside an uninitialized gitlink %s .gitmodules",
  (declaration) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        const commit = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        if (declaration === "with") {
          yield* fs.writeFileString(
            `${worktree}/.gitmodules`,
            '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n',
          );
          yield* command(worktree, ["add", ".gitmodules"]);
        }
        yield* command(worktree, ["update-index", "--add", "--cacheinfo", `160000,${commit},lib`]);
        yield* command(worktree, ["commit", "-m", "record gitlink"]);
        yield* command(repo, ["merge", "--ff-only", "feature"]);
        yield* fs.makeDirectory(`${worktree}/lib`);
        const notes = `${worktree}/lib/notes.txt`;
        yield* fs.writeFileString(notes, "local work\n");
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");

        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.readFileString(notes)).toBe("local work\n");
        yield* fs.remove(notes);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }),
    ),
);

it.live.each(["nothing", "an edit", "an edit with its modified time set back"])(
  "the removal worker sees %s between moving two links to one file",
  (change) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nodeFs = process.getBuiltinModule("node:fs");
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-hard-links-" });
      const root = `${parent}/checkout`;
      const marker = `${parent}/marker`;
      const links = [`${root}/first/file`, `${root}/second/file`];
      for (const directory of ["first", "second"])
        yield* fs.makeDirectory(`${root}/${directory}`, { recursive: true });
      yield* fs.writeFileString(links[0]!, "original\n");
      yield* fs.link(links[0]!, links[1]!);
      // An outside name reaches the file wherever the worker has moved the others.
      const outside = `${parent}/outside`;
      yield* fs.link(links[0]!, outside);
      const changedAt = (target: string) => nodeFs.lstatSync(target, { bigint: true }).ctimeNs;
      // Coarse filesystem clocks can give consecutive writes one timestamp.
      do {
        nodeFs.rmSync(marker, { recursive: true, force: true });
        nodeFs.mkdirSync(marker);
      } while (changedAt(marker) <= changedAt(outside));

      const { lstatSync } = nodeFs;
      let directories = 0;
      const statSpy = vi.spyOn(nodeFs, "lstatSync").mockImplementation(((
        ...args: Parameters<typeof lstatSync>
      ) => {
        // The worker reads each directory's mode before moving its files, in either order. Its
        // change checks ask for bigint times.
        if (!args[1]?.bigint && /\/(first|second)$/.test(String(args[0])) && ++directories === 2) {
          const moved = changedAt(outside);
          const { atime, mtime } = lstatSync(outside);
          while (change !== "nothing" && changedAt(outside) === moved) {
            nodeFs.writeFileSync(outside, "late edit\n");
            if (change !== "an edit") nodeFs.utimesSync(outside, atime, mtime);
          }
        }
        return lstatSync(...args);
      }) as typeof lstatSync);
      yield* Effect.addFinalizer(() => Effect.sync(() => statSpy.mockRestore()));
      const remove = () => removeWorktreeContents(root, undefined, process.pid, marker);
      if (change === "nothing") {
        remove();
        expect(yield* fs.exists(root)).toBe(false);
        return;
      }
      expect(remove).toThrow(WORKTREE_CHANGED);
      for (const link of links) expect(yield* fs.readFileString(link)).toBe("late edit\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("removes clean submodules recursively, including deinitialized repositories", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const { service, repo, worktree, submodule, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              git.execute(input).pipe(
                Effect.tap(() => {
                  if (input.args[0] !== "clean") return Effect.void;
                  editedDuringClean = true;
                  return fs.writeFileString(`${input.cwd}/tracked.txt`, "late edit\n");
                }),
              ),
          }),
        );
      setPolicy("tracked-changes");
      yield* writeViteMarker(fs, worktree + "/node_modules");
      yield* command(submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      const legacy = `${worktree}/legacy`;
      yield* command(repo, ["clone", "--no-hardlinks", repo, legacy]);
      yield* command(worktree, ["submodule", "add", repo, "legacy"]);
      expect((yield* fs.stat(`${legacy}/.git`)).type).toBe("Directory");
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "child",
      ]);
      yield* command(legacy, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        repo,
        "stored",
      ]);
      yield* command(legacy, [
        "-c",
        "user.name=Cleanup test",
        "-c",
        "user.email=cleanup@example.test",
        "commit",
        "-am",
        "record legacy children",
      ]);
      yield* command(legacy, ["push", "origin", "HEAD:legacy"]);
      yield* command(legacy, ["submodule", "deinit", "stored"]);
      yield* recordSubmodules();
      yield* command(submodule, ["submodule", "deinit", "stored"]);
      const checkpoint = (yield* command(submodule, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "checkpoint",
      ])).stdout.trim();
      yield* command(submodule, [
        "update-ref",
        "refs/t3/orchestration-v2/checkpoints/test",
        checkpoint,
      ]);
      const admin = (yield* command(worktree, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      // Reading this repository with a file monitor would write into its own `.git`.
      yield* command(legacy, ["config", "core.fsmonitor", "true"]);
      const outside = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-outside-" })}/wt`;
      yield* command(submodule, ["worktree", "add", "--detach", outside]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: "Submodule has linked worktrees" });
      expect((yield* command(outside, ["status", "--porcelain"])).stdout).toBe("");
      yield* command(submodule, ["worktree", "remove", outside]);
      const report = yield* service.runNow;
      expect(editedDuringClean).toBe(false);
      expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
        outcome: "removed",
      });
      expect(report.counts).toEqual({ removed: 1, kept: 0, failed: 0 });
      expect(yield* fs.exists(worktree)).toBe(false);
      expect(yield* fs.exists(admin)).toBe(false);
    }),
  ),
);

it.live("retains protected ancestors across submodule boundaries", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, submodule } = yield* submoduleCleanupFixture("vendor/lib");
      yield* writeViteMarker(fs, submodule + "/node_modules");
      expect((yield* service.runNow).entries[0]).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("vendor/lib/node_modules/.vite/deps/package.json"),
      });
    }),
  ),
);

it.live("keeps nested submodule files protected by the current keep rule", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      const pause = ["-c", "sequence.editor=echo break >", "rebase", "--autostash", "-i", "HEAD"];
      yield* command(child, pause);
      expect((yield* command(child, ["status", "--porcelain"])).stdout).toBe("");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("in progress") });
      yield* command(child, ["rebase", "--abort"]);
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("local edit\n");
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* fs.writeFileString(`${child}/.env`, "local secret\n");
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept" });
      expect(yield* fs.readFileString(`${child}/.env`)).toBe("local secret\n");

      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret after deinit\n");
      const report = yield* service.runNow;
      expect({
        outcome: report.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/.env`))
          ? yield* fs.readFileString(`${child}/.env`)
          : null,
      }).toEqual({ outcome: "kept", contents: "secret after deinit\n" });

      yield* fs.remove(`${child}/.env`);
      setPolicy("uncommitted-changes");
      yield* fs.writeFileString(`${child}/notes.txt`, "notes after deinit\n");
      const untrackedReport = yield* service.runNow;
      expect({
        outcome: untrackedReport.entries.find((entry) => entry.path === worktree)?.outcome,
        contents: (yield* fs.exists(`${child}/notes.txt`))
          ? yield* fs.readFileString(`${child}/notes.txt`)
          : null,
      }).toEqual({ outcome: "kept", contents: "notes after deinit\n" });
    }),
  ),
);

it.live(
  "rechecks stored history after the last gitlink disappears and a late local ref arrives",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        let inject: Effect.Effect<void> | undefined;
        let injected = false;
        const { service, repo, worktree, submodule, command } =
          yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                Effect.gen(function* () {
                  if (
                    inject &&
                    !injected &&
                    input.operation === "StorageCleanup.cleanupGit" &&
                    input.args.includes("--absolute-git-dir")
                  ) {
                    injected = true;
                    yield* inject;
                  }
                  return yield* git.execute(input);
                }),
            }),
          );
        const admin = (yield* command(submodule, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const local = (yield* command(submodule, [
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          "HEAD",
          "-m",
          "unpublished",
        ])).stdout.trim();
        yield* command(worktree, ["submodule", "deinit", "module"]);
        yield* command(worktree, ["rm", "module"]);
        yield* command(worktree, ["commit", "-am", "remove module"]);
        yield* command(repo, ["merge", "--ff-only", "feature"]);
        const stored = ["--git-dir", admin, "--work-tree", worktree];
        inject = command(worktree, [...stored, "update-ref", "refs/heads/local-only", local]).pipe(
          Effect.asVoid,
          Effect.orDie,
        );
        const result = yield* service.runNow;
        expect(injected).toBe(true);
        expect(result.entries.find((entry) => entry.path === worktree)?.outcome).not.toBe(
          "removed",
        );
        expect(
          (yield* command(worktree, [
            ...stored,
            "rev-parse",
            "refs/heads/local-only",
          ])).stdout.trim(),
        ).toBe(local);
      }),
    ),
);

it.live("keeps unpushed submodule history after checkout and deinitialization", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const { service, fs, worktree, submodule, child, command, recordSubmodules } =
        yield* submoduleCleanupFixture();
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished work\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(yield* fs.readFileString(`${child}/tracked.txt`)).toBe("unpublished work\n");

      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, [
          "--git-dir",
          childGit,
          "rev-parse",
          "refs/heads/local-only",
        ])).stdout.trim(),
      ).toBe(local);
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", "local-only:tracked.txt"]))
          .stdout,
      ).toBe("unpublished work\n");
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect(
        (yield* service.runNow).entries.find((entry) => entry.path === worktree),
      ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("remote-tracking") });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished work\n");
    }),
  ),
);

describe("subagent worktree ownership", () => {
  it.effect.each([
    "child",
    "grandchild",
    "immediate",
    "active-parent",
    "recent-settle",
    "settle-grace",
    "recent-child-activity",
    "running-child",
    "pending-child",
    "running-parent",
    "pending-parent",
    "unsettled-child",
    "pinned-child",
    "fork",
    "missing-parent",
    "cycle",
  ] as const)("checks isolated subagent settlement (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: scenario === "immediate" ? 0 : 8,
      });
      const root = shell({
        settledAt:
          scenario === "active-parent"
            ? null
            : scenario === "recent-settle" || scenario === "settle-grace"
              ? at(-30_000)
              : scenario === "immediate"
                ? at(-120_000)
                : at(-20 * DAY_MS),
        settledOverride: scenario === "active-parent" ? null : "settled",
        updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : ["grandchild", "running-parent", "pending-parent"].includes(scenario)
                  ? ThreadId.make("middle")
                  : root.id,
          rootThreadId: root.id,
          relationshipToParent: scenario === "fork" ? "fork" : "subagent",
        },
        status: scenario === "running-child" ? "running" : "completed",
        pendingBackgroundTasks:
          scenario === "pending-child" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt: scenario === "recent-child-activity" ? at(-2 * DAY_MS) : null,
        settledOverride: scenario === "unsettled-child" ? "active" : null,
        pinnedAt: scenario === "pinned-child" ? at(-DAY_MS) : null,
      });
      const middle = shell({
        id: ThreadId.make("middle"),
        status: scenario === "running-parent" ? "running" : "idle",
        pendingBackgroundTasks:
          scenario === "pending-parent" ? [{ taskId: "task", kind: "command" }] : [],
        lineage: {
          parentThreadId: root.id,
          rootThreadId: root.id,
          relationshipToParent: "subagent",
        },
      });
      fixture.setThreads([child, middle, root]);
      const report = yield* fixture.service.runNow;
      const removed = ["child", "grandchild", "immediate"].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: child.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? scenario === "immediate"
            ? "Settled for 0 days"
            : "Settled for 20 days"
          : scenario === "settle-grace"
            ? "Settled moments ago"
            : scenario === "recent-settle"
              ? "Settled for 0 of 8 days"
              : scenario === "recent-child-activity"
                ? "Settled for 2 of 8 days"
                : scenario === "running-child" || scenario === "pending-child"
                  ? "Thread is running or has pending work"
                  : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes an isolated subagent worktree whose branch reached the default branch through its parent's merged pull request (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent work\n");
        yield* command(worktree, ["commit", "-am", "subagent work"]);
        // The parent merges the subagent's branch into its own and ships one pull request.
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        if (strategy === "merge") {
          yield* command(repo, [
            "merge",
            "--no-ff",
            "-m",
            "merge parent pull request",
            "parent-branch",
          ]);
        } else {
          yield* command(repo, ["merge", "--squash", "parent-branch"]);
          yield* command(repo, ["commit", "-m", "squash parent pull request"]);
        }
        yield* command(repo, ["push", "origin", "main"]);
        const parentHead = (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim();
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: parentHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          createdAt: at(-3 * DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: at(-3 * DAY_MS),
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);

        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === child.id)).toMatchObject({
          outcome: "removed",
        });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes a detached review worktree whose commit is the head of a squash-merged pull request with its branch deleted",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        // Someone else's pull request branch, with two commits so the squash has its own patch id.
        yield* command(repo, ["branch", "pr-branch", "main"]);
        yield* command(repo, ["checkout", "pr-branch"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "first\n");
        yield* command(repo, ["commit", "-am", "first"]);
        yield* fs.writeFileString(`${repo}/tracked.txt`, "second\n");
        yield* command(repo, ["commit", "-am", "second"]);
        yield* command(repo, ["push", "origin", "pr-branch"]);
        const prHead = (yield* command(repo, ["rev-parse", "pr-branch"])).stdout.trim();
        // The review worktree checks out the pull request head detached.
        yield* command(worktree, ["checkout", "--detach", prHead]);
        yield* command(repo, ["checkout", "main"]);
        yield* command(repo, ["branch", "-D", "feature"]);
        yield* command(repo, ["merge", "--squash", "pr-branch"]);
        yield* command(repo, ["commit", "-m", "squash pull request"]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* command(repo, ["branch", "-D", "pr-branch"]);
        yield* command(repo, ["push", "origin", "--delete", "pr-branch"]);
        yield* command(repo, ["fetch", "--prune", "origin"]);
        fixture.setBranchPullRequests({
          "pr-branch": {
            number: 7,
            title: "Reviewed work",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "pr-branch",
            headSha: prHead,
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        fixture.setThreads([
          shell({
            branch: "t3/review-pr-branch",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            createdAt: at(-3 * DAY_MS),
            updatedAt: at(-DAY_MS),
          }),
        ]);

        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "parent-unsettled",
    "parent-resettled",
    "child-unsettled",
    "intermediate-running",
    "intermediate-pending",
  ] as const)("cancels inherited settlement during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 0,
        });
        const root = shell({ settledAt: at(-20 * DAY_MS), settledOverride: "settled" });
        const middle = shell({
          id: ThreadId.make("middle"),
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: middle.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          { ...child, settledOverride: change === "child-unsettled" ? "active" : null },
          {
            ...middle,
            status: change === "intermediate-running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "intermediate-pending" ? [{ taskId: "task", kind: "command" }] : [],
          },
          change === "child-unsettled" || change.startsWith("intermediate-")
            ? root
            : {
                ...root,
                settledAt: change === "parent-resettled" ? at(0) : null,
                settledOverride: change === "parent-resettled" ? "settled" : "active",
                updatedAt: at(0),
              },
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Parent settlement changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each([
    "idle",
    "grandchild",
    "branchless",
    "branchless-running",
    "null-branch",
    "stale-branch",
    "isolated-owner",
    "fork-owner",
    "missing-parent",
    "cycle",
    "two-tops",
    "wrong-root",
    "running",
    "pending",
    "unrelated",
    "fork",
    "side-chat",
    "recent-activity",
    "recent-inactive",
    "recent-grace",
    "recent-settle",
    "child-settled-now",
    "child-settled-only",
  ] as const)("checks the whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      fixture.setSettings({
        storageCleanup: {
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: scenario === "recent-inactive" ? null : 8,
          worktreeAfterDays: scenario === "recent-inactive" ? 8 : null,
        },
      });
      const root = shell({
        branch: ["branchless", "branchless-running"].includes(scenario) ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: scenario === "child-settled-only" ? null : at(-20 * DAY_MS),
        ...(scenario === "isolated-owner" || scenario === "fork-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent:
                  scenario === "fork-owner" ? ("fork" as const) : ("subagent" as const),
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch:
          scenario === "null-branch"
            ? null
            : scenario === "stale-branch"
              ? "t3/15a6e5ae"
              : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId:
            scenario === "missing-parent"
              ? ThreadId.make("missing")
              : scenario === "cycle"
                ? ThreadId.make("child")
                : scenario === "two-tops"
                  ? null
                  : root.id,
          rootThreadId:
            scenario === "wrong-root" ? ThreadId.make("other-root") : root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "fork" || scenario === "side-chat"
              ? "fork"
              : scenario === "unrelated"
                ? null
                : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: ["running", "branchless-running"].includes(scenario) ? "running" : "completed",
        pendingBackgroundTasks: scenario === "pending" ? [{ taskId: "task", kind: "command" }] : [],
        latestRunCompletedAt:
          scenario === "recent-activity" || scenario === "recent-inactive"
            ? at(-2 * DAY_MS)
            : scenario === "recent-grace"
              ? at(-30_000)
              : null,
        settledAt: scenario === "child-settled-only" ? at(-20 * DAY_MS) : null,
      });
      const grandchild = {
        ...child,
        id: ThreadId.make("grandchild"),
        lineage: { ...child.lineage, parentThreadId: child.id },
      };
      fixture.setThreads(
        scenario === "grandchild"
          ? [grandchild, child, root]
          : scenario === "isolated-owner" || scenario === "fork-owner"
            ? [child, root, shell({ id: ThreadId.make("ancestor") })]
            : [child, root],
      );
      if (scenario === "recent-settle" || scenario === "child-settled-now")
        fixture.setThreads([
          {
            ...child,
            settledAt: scenario === "recent-settle" ? at(0) : at(-20 * DAY_MS),
            updatedAt: at(0),
          },
          root,
        ]);
      const report = yield* fixture.service.runNow;
      const removed = ["idle", "grandchild", "isolated-owner", "fork-owner", "side-chat"].includes(
        scenario,
      );
      const shared = [
        "unrelated",
        "fork",
        "missing-parent",
        "cycle",
        "two-tops",
        "wrong-root",
      ].includes(scenario);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
      expect(report.entries[0]).toMatchObject({
        threadId: shared ? child.id : root.id,
        outcome: removed ? "removed" : "kept",
        reason: removed
          ? "Settled for 20 days"
          : ["running", "pending", "branchless-running"].includes(scenario)
            ? "Thread is running or has pending work"
            : shared
              ? "Shared by 2 threads"
              : scenario === "null-branch" || scenario === "stale-branch"
                ? "A subagent thread's branch differs from this worktree's branch"
                : scenario === "recent-activity"
                  ? "Settled for 2 of 8 days"
                  : scenario === "recent-inactive"
                    ? "Inactive for 2 of 8 days"
                    : ["recent-grace", "recent-settle", "child-settled-now"].includes(scenario)
                      ? "Settled moments ago"
                      : scenario === "branchless"
                        ? "Thread has no branch"
                        : "Not settled",
      });
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "running",
    "pending",
    "activity",
    "unrelated",
    "settled",
    "resettled",
    "null-branch",
    "stale-branch",
  ] as const)("cancels removal when a child changes during measurement (%s)", (change) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const root = shell({ branch: "feature", worktreePath: fixture.worktree });
        const child = {
          ...root,
          id: ThreadId.make("child"),
          settledAt: change === "resettled" ? at(-20 * DAY_MS) : null,
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent" as const,
          },
        };
        fixture.setThreads([child, root]);
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([
          root,
          {
            ...child,
            branch:
              change === "null-branch"
                ? null
                : change === "stale-branch"
                  ? "t3/15a6e5ae"
                  : child.branch,
            settledAt: change === "settled" ? at(-20 * DAY_MS) : child.settledAt,
            updatedAt: change === "settled" || change === "resettled" ? at(0) : child.updatedAt,
            status: change === "running" ? "running" : "idle",
            pendingBackgroundTasks:
              change === "pending" ? [{ taskId: "task", kind: "command" }] : [],
            latestRunCompletedAt: change === "activity" ? at(-DAY_MS) : null,
          },
          ...(change === "unrelated" ? [shell({ ...root, id: ThreadId.make("other") })] : []),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
});

describe("deleted thread worktrees", () => {
  const parent = (worktreePath: string) =>
    shell({ branch: "feature", worktreePath, deletedAt: at(-DAY_MS) });
  // Deleting the parent leaves its native subagent thread in the projection.
  const subagent = (
    owner: OrchestrationV2ThreadShell,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      id: ThreadId.make("child"),
      title: "Subagent",
      branch: "feature",
      worktreePath: owner.worktreePath,
      status: "completed",
      createdBy: "agent",
      creationSource: "provider",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      ...overrides,
    });

  it.effect.each(["no subagents", "native subagent", "a live thread in a subdirectory"] as const)(
    "cleans up a deleted thread's worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = parent(fixture.worktree);
        fixture.setDeletedThreads([owner]);
        const shared = scenario === "a live thread in a subdirectory";
        if (shared) {
          const checkoutPath = `${fixture.worktree}/packages/app`;
          yield* fixture.fs.makeDirectory(checkoutPath, { recursive: true });
          yield* fixture.fs.writeFileString(`${checkoutPath}/app.txt`, "app\n");
          yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
          const id = ThreadId.make("subdirectory-thread");
          fixture.setThreads([
            shell({
              id,
              worktreePath: checkoutPath,
              lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            }),
          ]);
        } else {
          fixture.setThreads(scenario === "native subagent" ? [subagent(owner)] : []);
        }
        const report = yield* fixture.service.runNow;
        expect(report.entries.find((entry) => entry.threadId === owner.id)).toMatchObject({
          outcome: shared ? "kept" : "removed",
          reason: shared ? "Shared by 2 threads" : "Thread was deleted",
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("inspects a dirty worktree shared by deleted threads once per sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const owner = parent(fixture.worktree);
      fixture.setThreads([]);
      fixture.setDeletedThreads([owner, subagent(owner, { deletedAt: at(-DAY_MS) })]);
      yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "uncommitted\n");

      const report = yield* fixture.service.runNow;
      expect(fixture.statusCommands()).toBe(1);
      expect(report.entries.filter((entry) => entry.path === fixture.worktree)).toMatchObject([
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
        { outcome: "kept", reason: "Has uncommitted changes (1 file)" },
      ]);

      yield* fixture.command(fixture.worktree, ["restore", "tracked.txt"]);
      yield* fixture.service.runNow;
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.live.each(["first", "second", "alias", "live"] as const)(
    "waits for every deleted owner of a checkout (unfinished owner: %s)",
    (unfinished) =>
      runCleanupTest(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fixture = yield* cleanupFixture(undefined, sql);
          const { fs, worktree, repo, service } = fixture;
          const link = `${yield* fs.makeTempDirectoryScoped()}/alias`;
          yield* fs.symlink(worktree, link);
          const now = DateTime.formatIso(at(0));
          yield* sql`INSERT INTO projection_projects ${sql.insert({
            project_id: shell().projectId,
            title: "Shared checkout",
            workspace_root: repo,
            scripts_json: "[]",
            created_at: now,
            updated_at: now,
            deleted_at: null,
          })}`;
          const root = (id: string, worktreePath = worktree) =>
            shell({
              id: ThreadId.make(id),
              branch: "feature",
              worktreePath,
              deletedAt: at(-DAY_MS),
              lineage: {
                rootThreadId: ThreadId.make(id),
                parentThreadId: null,
                relationshipToParent: null,
              },
            });
          const owners = [
            root("owner-a"),
            root("owner-b", unfinished === "alias" ? link : worktree),
          ];
          for (const owner of owners)
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: owner.id,
              project_id: owner.projectId,
              title: owner.title,
              default_provider: "codex",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: now,
              updated_at: now,
              archived_at: null,
              deleted_at: now,
              payload_json: JSON.stringify(owner),
            })}`;
          // An unrelated live thread on the checkout is the candidate, so neither deleted one is.
          fixture.setThreads(unfinished === "live" ? [{ ...root("live"), deletedAt: null }] : []);
          const owing = owners[unfinished === "first" ? 0 : 1]!;
          yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status,
           attempt_count, available_at, created_at, updated_at)
          VALUES ('cleanup', 'delete', ${owing.id}, 'terminal.cleanup', '{}', 'pending', 0, ${now}, ${now}, ${now})`;
          for (const status of ["pending", "failed"]) {
            yield* sql`UPDATE orchestration_v2_effect_outbox SET status = ${status}`;
            const report = yield* service.runNow;
            expect(
              report.entries
                .filter((entry) => entry.path === worktree || entry.path === link)
                .map((entry) => entry.reason),
            ).toContain("Thread deletion is still pending");
            expect(report.entries.some((entry) => entry.outcome === "removed")).toBe(false);
            expect(yield* fs.exists(worktree)).toBe(true);
          }
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.outcome === "removed")).toHaveLength(1);
          expect(yield* fs.exists(worktree)).toBe(false);
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );

  it.live("waits when a deleted owner of the checkout appears during inspection", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = yield* cleanupFixture(undefined, sql);
        const { fs, worktree, repo, service } = fixture;
        const now = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: shell().projectId,
          title: "Shared checkout",
          workspace_root: repo,
          scripts_json: "[]",
          created_at: now,
          updated_at: now,
          deleted_at: null,
        })}`;
        const owner = shell({
          id: ThreadId.make("late-owner"),
          branch: "feature",
          worktreePath: worktree,
          deletedAt: at(-DAY_MS),
          lineage: {
            rootThreadId: ThreadId.make("late-owner"),
            parentThreadId: null,
            relationshipToParent: null,
          },
        });
        // The thread is deleted and its deletion effect queued after the scan of unfinished
        // deleted owners but before removal, inside the same removal lease.
        fixture.afterBindingRead(
          Effect.gen(function* () {
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
              thread_id: owner.id,
              project_id: owner.projectId,
              title: owner.title,
              default_provider: "codex",
              runtime_mode: "full-access",
              interaction_mode: "default",
              created_at: now,
              updated_at: now,
              archived_at: null,
              deleted_at: now,
              payload_json: JSON.stringify(owner),
            })}`;
            yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status,
           attempt_count, available_at, created_at, updated_at)
          VALUES ('late-cleanup', 'delete', ${owner.id}, 'terminal.cleanup', '{}', 'pending', 0, ${now}, ${now}, ${now})`;
          }).pipe(Effect.orDie),
        );
        const blocked = yield* service.runNow;
        expect(
          blocked.entries.filter((entry) => entry.path === worktree).map((entry) => entry.reason),
        ).toContain("Thread deletion is still pending");
        expect(blocked.entries.some((entry) => entry.outcome === "removed")).toBe(false);
        expect(yield* fs.exists(worktree)).toBe(true);
        // The next sweep sees the owner in its first scan, so it is still held, and once its
        // deletion work settles the checkout can go.
        const stillBlocked = yield* service.runNow;
        expect(stillBlocked.entries.some((entry) => entry.outcome === "removed")).toBe(false);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.outcome === "removed")).toHaveLength(1);
        expect(yield* fs.exists(worktree)).toBe(false);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  // Releases one stopped-session event after the startup sweep and returns the snapshot reads it caused.
  const stopSessionAfterStartupSweep = (
    fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
    threadId: ThreadId,
    beforeStop: Effect.Effect<void> = Effect.void,
    cwd = fixture.worktree,
  ) =>
    Effect.gen(function* () {
      const startupSwept = yield* Deferred.make<void>();
      const delivered = yield* Deferred.make<void>();
      const stopped: OrchestrationV2DomainEvent = {
        id: EventId.make("event:session-stopped"),
        type: "provider-session.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "stopped",
          cwd,
          model: null,
          capabilities: CodexProviderCapabilities,
          createdAt: at(-DAY_MS),
          updatedAt: at(0),
          lastError: null,
        },
      };
      yield* fixture.activate(
        Stream.fromEffect(Deferred.await(startupSwept)).pipe(
          Stream.flatMap(() => Stream.make(stopped)),
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      yield* fixture.service.reports.pipe(
        Stream.filter((report) => report !== null),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* fixture.service.drain;
      yield* beforeStop;
      const readsBefore = fixture.snapshotReads();
      yield* Deferred.succeed(startupSwept, undefined);
      yield* Deferred.await(delivered);
      yield* fixture.service.drain;
      return fixture.snapshotReads() - readsBefore;
    });

  it.effect("does not sweep when a live thread's session stops and no deleted worktree waits", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture();
      const reads = yield* stopSessionAfterStartupSweep(fixture, ThreadId.make("thread-1"));
      expect(reads, "a live thread's stopped session re-read every thread").toBe(0);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted No project thread's scratch folder", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
        worktreeKeepWhen: "tracked-changes",
      });
      const scratchRoot = `${fixture.config.baseDir}/scratch`;
      const folder = `${scratchRoot}/quiet-otter`;
      yield* fixture.fs.makeDirectory(folder, { recursive: true });
      yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
      fixture.setProjectRoots([scratchRoot]);
      fixture.setStoredWorktreePaths([]);
      fixture.setThreads([]);
      fixture.setDeletedThreads([
        shell({ worktreePath: folder, branch: null, deletedAt: at(-DAY_MS) }),
      ]);
      const report = yield* fixture.service.runNow;
      expect(report.entries).toEqual([
        expect.objectContaining({ path: folder, outcome: "removed" }),
      ]);
      expect(yield* fixture.fs.exists(folder)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("removes a deleted thread's worktree once its session stops", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([]);
      fixture.setOpenSessionCwd(fixture.worktree);
      const reads = yield* stopSessionAfterStartupSweep(
        fixture,
        owner.id,
        Effect.sync(() => fixture.setSessionLive(false)),
      );
      expect(reads).toBeGreaterThan(0);
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect("waits out the settle grace of a subagent that just settled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeAfterDays: null,
        worktreeOnDelete: true,
      });
      const owner = parent(fixture.worktree);
      fixture.setDeletedThreads([owner]);
      fixture.setThreads([subagent(owner, { settledAt: at(0), updatedAt: at(0) })]);
      const report = yield* fixture.service.runNow;
      expect(report.entries[0]).toMatchObject({
        threadId: owner.id,
        outcome: "kept",
        reason: "Settled moments ago",
      });
      expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
    }).pipe(Effect.provide(cleanupTestLayer)),
  );
});

describe("orphan worktree reports", () => {
  it.live("reports a linked worktree inside a plain folder and probes only those", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setThreads([]);
        const replay = `${fixture.config.worktreesDir}/repository/replay`;
        const nested = `${replay}/1376`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "nested", nested]);
        for (const folder of [nested, replay]) yield* fixture.fs.utimes(folder, 1, 1);
        const { entries } = yield* fixture.service.runNow;
        expect(entries.map(({ path, reason }) => ({ path, reason }))).toEqual([
          { path: nested, reason: "No thread uses this worktree" },
        ]);
        const [call, ...rest] = fixture.worktreeListCalls();
        expect(rest).toEqual([]);
        expect(call?.include?.(nested)).toBe(true);
        expect(call?.include?.(fixture.worktree)).toBe(false);
      }),
    ),
  );

  it.live.each(["nested", "direct", "annexed"] as const)(
    "reports a linked orphan's size without removing its files (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const orphan = `${fixture.config.worktreesDir}/${location === "nested" ? "repository/" : ""}orphan`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") yield* annexWorktree(fixture, orphan);
          const sizes = yield* Effect.forEach(
            // Links are not measured, and the annexed `.git` is one.
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (name) => location !== "annexed" || name !== ".git",
            ),
            (name) => allocatedBytes(fixture.fs, `${orphan}/${name}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            {
              kind: "worktree",
              outcome: "kept",
              reason: "No thread uses this worktree",
              path: orphan,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: sizes.reduce((sum, size) => sum + size, 0),
              files: null,
            },
          ]);
          expect(report.bytesFreed).toBe(0);
          expect(yield* fixture.fs.readFileString(`${orphan}/tracked.txt`)).toBe("original\n");
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
          expect(
            (yield* fixture.command(orphan, ["rev-parse", "--is-inside-work-tree"])).stdout.trim(),
          ).toBe("true");
        }),
      ),
  );

  it.live("uses the worktree-path index and tolerates malformed payloads", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let query = "";
        const fixture = yield* cleanupFixture(
          undefined,
          new Proxy(sql, {
            apply(target, thisArg, args) {
              const text = args[0].join("");
              if (text.includes("SELECT DISTINCT") && text.includes('AS "worktreePath"'))
                query = text;
              return Reflect.apply(target, thisArg, args);
            },
          }),
        );
        const timestamp = DateTime.formatIso(at(0));
        for (const [id, payload] of [
          ["referenced", JSON.stringify({ worktreePath: fixture.worktree })],
          ["malformed", "{not-json"],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, payload_json)
            VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default',
                    ${timestamp}, ${timestamp}, ${timestamp}, ${payload})
          `;
        }
        fixture.setThreads([]);
        yield* fixture.fs.utimes(fixture.worktree, 1, 1);
        const orphan = `${fixture.config.worktreesDir}/repository/orphan`;
        yield* fixture.fs.makeDirectory(orphan, { recursive: true });
        yield* fixture.fs.utimes(orphan, 1, 1);
        const report = yield* fixture.service.runNow;
        expect(report.counts.failed).toBe(0);
        expect(
          report.entries
            .filter((entry) => entry.kind === "worktree" && entry.threadId === null)
            .map((entry) => entry.path),
        ).toEqual([orphan]);
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain(
          "USING COVERING INDEX orchestration_v2_projection_threads_worktree_path_idx",
        );
        expect(details).not.toContain("TEMP B-TREE");
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );

  it.live.each([
    { home: "an installed", worktreeHome: false, customFolderOutcome: "removed" },
    { home: "a git worktree's dev", worktreeHome: true, customFolderOutcome: "kept" },
  ] as const)(
    "on $home home, a custom worktrees folder ends $customFolderOutcome",
    ({ worktreeHome, customFolderOutcome }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? `${checkout}/.t3` : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: `${baseDir}/worktrees`,
            }),
          );
          const customFolder = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-real-worktrees-" }),
          );
          const realWorktree = `${customFolder}/seeded`;
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", realWorktree]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: realWorktree,
            }),
          ]);

          const { entries } = yield* fixture.service.runNow;

          expect(entries.find((entry) => entry.path === realWorktree)?.outcome).toBe(
            customFolderOutcome,
          );
          expect(yield* fs.exists(realWorktree)).toBe(customFolderOutcome === "kept");
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );

  it.live.each([["win32", "cwd"]] as const)(
    "matches a terminal at the worktree root with host casing rules (%s, %s)",
    ([platform, field]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, platform),
          );
          const upper = fixture.worktree.toUpperCase();
          yield* fixture.openTerminal(
            field === "cwd"
              ? { cwd: upper, worktreePath: null }
              : { cwd: fixture.repo, worktreePath: upper },
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries[0]).toMatchObject(
            platform === "win32"
              ? { outcome: "kept", reason: "Open terminal" }
              : { outcome: "removed" },
          );
        }),
      ),
  );

  it.live("keeps a worktree while its thread's settle script is queued", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* cleanupFixture();
        fixture.setPendingSettleScripts([shell().id]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settle script is queued",
        });
        fixture.setPendingSettleScripts([]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
});

describe("storage cleanup reports and local file policies", () => {
  it.effect("automatically removes an eligible archived thread checkout", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            archivedAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.activate(Stream.empty);
        const [report] = yield* fixture.service.reports.pipe(
          Stream.filter((report) => report !== null),
          Stream.take(1),
          Stream.runCollect,
        );
        yield* fixture.service.drain;
        expect(report).toMatchObject({
          trigger: "automatic",
          counts: { removed: 1, kept: 0, failed: 0 },
          entries: [
            {
              threadId: "thread-1",
              path: fixture.worktree,
              outcome: "removed",
              reason: "Inactive for 30 days",
            },
          ],
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(false);
      }),
    ),
  );
  it.effect(
    "keeps a worktree another thread reaches through a destination retargeted into it",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const outside = `${fixture.worktree.slice(0, fixture.worktree.lastIndexOf("/", fixture.worktree.lastIndexOf("/") - 1))}/outside`;
          const destination = `${outside}/destination`;
          const alias = `${outside}/alias`;
          yield* fixture.fs.makeDirectory(destination, { recursive: true });
          yield* fixture.fs.symlink(destination, alias);
          yield* fixture.fs.makeDirectory(`${fixture.worktree}/src`);
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
            shell({
              id: ThreadId.make("thread-2"),
              lineage: {
                rootThreadId: ThreadId.make("thread-2"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              worktreePath: alias,
            }),
          ]);
          let retargeted = false;
          // After the sweep resolved the alias, its destination becomes a link into the worktree.
          fixture.setTaskFolders({
            find: () =>
              Effect.gen(function* () {
                if (!retargeted) {
                  retargeted = true;
                  yield* fixture.fs.rename(destination, `${outside}/moved`);
                  yield* fixture.fs.symlink(`${fixture.worktree}/src`, destination);
                }
                return null;
              }).pipe(Effect.orDie),
            remove: () => Effect.succeed({ removed: [], kept: [] }),
          });
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === "thread-1")).toMatchObject({
            outcome: "kept",
            reason: "Shared by 2 threads",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect(
    "keeps a scratch folder when a project root symlink is retargeted into it before final removal",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          const nestedProject = `${folder}/project`;
          const outside = `${fixture.config.baseDir}/outside-project`;
          const projectLink = `${fixture.config.baseDir}/linked-project`;
          yield* fixture.fs.makeDirectory(nestedProject, { recursive: true });
          yield* fixture.fs.makeDirectory(outside, { recursive: true });
          yield* fixture.fs.symlink(outside, projectLink);
          fixture.setProjectRoots([scratchRoot, projectLink]);
          fixture.setStoredWorktreePaths([]);
          fixture.setPolicy("tracked-changes");
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          fixture.setOpenSessionCwd(folder);
          fixture.setSessionLive(false);
          let retargeted = false;
          // Retarget after pre-lease screening cached `projectLink -> outside`, before the leased check.
          fixture.setOnLiveCheck(
            Effect.gen(function* () {
              if (retargeted) return;
              retargeted = true;
              yield* fixture.fs.remove(projectLink);
              yield* fixture.fs.symlink(nestedProject, projectLink);
            }).pipe(Effect.orDie),
          );
          const report = yield* fixture.service.runNow;
          expect(report.entries).toEqual([
            expect.objectContaining({
              path: folder,
              outcome: "kept",
              reason: "Contains a project checkout",
            }),
          ]);
          expect(yield* fixture.fs.exists(nestedProject)).toBe(true);
        }),
      ),
  );
  it.effect("removes an idle No project thread's scratch folder past the retention", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        const scratchRoot = `${fixture.config.baseDir}/scratch`;
        const folder = `${scratchRoot}/quiet-otter`;
        yield* fixture.fs.makeDirectory(folder, { recursive: true });
        yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
        fixture.setProjectRoots([scratchRoot]);
        fixture.setStoredWorktreePaths([]);
        // Only this rule lets cleanup delete untracked files, which is all a scratch folder has.
        fixture.setPolicy("tracked-changes");
        fixture.setThreads([
          shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
        ]);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: folder, outcome: "removed" }),
        ]);
        expect(yield* fixture.fs.exists(folder)).toBe(false);
      }),
    ),
  );
  it.effect.each([
    {
      name: "a Git repository in a subfolder",
      policy: "tracked-changes",
      repository: "clone/.git",
      reason: "Contains a nested Git repository",
    },
    { name: "files under the default keep rule", reason: "Has local files (notes.md)" },
    {
      name: "a scheduled task",
      policy: "tracked-changes",
      scheduled: true,
      reason: "Thread has a scheduled task",
    },
  ] as const)(
    "keeps an idle No project thread's scratch folder with $name",
    ({
      policy,
      repository,
      scheduled,
      reason,
    }: {
      readonly policy?: WorktreeKeepWhen;
      readonly repository?: string;
      readonly scheduled?: boolean;
      readonly reason: string;
    }) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const scratchRoot = `${fixture.config.baseDir}/scratch`;
          const folder = `${scratchRoot}/quiet-otter`;
          yield* fixture.fs.makeDirectory(
            repository === undefined ? folder : `${folder}/${repository}`,
            { recursive: true },
          );
          yield* fixture.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          // No thread owns this one, so it is listed and never removed.
          const leftover = `${scratchRoot}/leftover`;
          yield* fixture.fs.makeDirectory(leftover);
          yield* fixture.fs.utimes(leftover, 1, 1);
          fixture.setProjectRoots([scratchRoot]);
          fixture.setStoredWorktreePaths([]);
          if (policy !== undefined) fixture.setPolicy(policy);
          if (scheduled) fixture.setScheduledThreadIds(["thread-1"]);
          fixture.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          const report = yield* fixture.service.runNow;
          expect(
            report.entries.map(({ path, outcome, reason }) => ({ path, outcome, reason })),
          ).toEqual([
            { path: leftover, outcome: "kept", reason: "No thread uses this folder" },
            { path: folder, outcome: "kept", reason },
          ]);
          expect(yield* fixture.fs.exists(`${folder}/notes.md`)).toBe(true);
        }),
      ),
  );
  it.effect("keeps a thread's worktree folder that lost its .git link", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture();
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree, archivedAt: at(-DAY_MS) }),
        ]);
        yield* fixture.fs.remove(`${fixture.worktree}/.git`);
        yield* fixture.fs.makeDirectory(`${fixture.worktree}/node_modules`);
        const report = yield* fixture.service.runNow;
        expect(report.entries).toEqual([
          expect.objectContaining({ path: fixture.worktree, outcome: "kept" }),
        ]);
        expect(yield* fixture.fs.exists(`${fixture.worktree}/node_modules`)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["before-check", "stored"],
    ["while-measuring", "stored"],
    ["before-check", "symlinked parent"],
    ["while-measuring", "symlinked parent"],
  ] as const)(
    "keeps a worktree protected by a missing project root (%s, %s spelling)",
    ([timing, spelling]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* pausedMeasurementFixture();
          let worktree = fixture.worktree;
          if (spelling === "symlinked parent") {
            const linkedParent = `${yield* fixture.fs.makeTempDirectoryScoped({ prefix: "cleanup-link-" })}/worktrees`;
            yield* fixture.fs.symlink(fixture.config.worktreesDir, linkedParent);
            worktree = `${linkedParent}/feature`;
            fixture.setThreads([shell({ branch: "feature", worktreePath: worktree })]);
          }
          if (timing === "before-check")
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          if (timing === "while-measuring") {
            yield* Deferred.await(fixture.measuring);
            fixture.setProjectRoots([fixture.repo, `${worktree}/removed-checkout`]);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a project checkout",
          });
          expect(yield* fixture.fs.readFileString(`${fixture.worktree}/tracked.txt`)).toBe(
            "original\n",
          );
        }),
      ),
  );
  // An agent can write this manifest. Statting its store sent the Windows
  // user's NTLM credentials to attacker.test during a background sweep.
  it.live.each([
    { storeDir: "\\\\attacker.test\\s" },
    { storeDir: "/local/store", virtualStoreDir: "//attacker.test/s" },
  ])("never stats a network pnpm store %o", (manifest) =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (target) => {
              statted.push(target);
              return fs.stat(target);
            },
          }),
        );
        setPolicy("tracked-changes");
        yield* fs.makeDirectory(`${worktree}/node_modules`);
        yield* fs.writeFileString(
          `${worktree}/node_modules/.modules.yaml`,
          JSON.stringify(manifest),
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        expect(statted.filter((target) => target.includes("attacker.test"))).toEqual([]);
      }),
    ),
  );
  it.live("never probes a WSL share", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sql = yield* SqlClient.SqlClient;
        const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
        const probed: Array<string> = [];
        const probe = <A>(target: string, result: A) =>
          Effect.sync(() => {
            probed.push(target);
            return result;
          });
        const { service, repo, setProjectRoots } = yield* cleanupFixture(undefined, sql).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            exists: (target) =>
              target.includes("wsl.localhost") ? probe(target, false) : fs.exists(target),
            realPath: (target) =>
              target.includes("wsl.localhost") ? probe(target, target) : fs.realPath(target),
          }),
        );
        setProjectRoots([repo, wslRoot]);
        const timestamp = DateTime.formatIso(at(0));
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: "project-wsl",
          title: "app",
          workspace_root: wslRoot,
          scripts_json: "[]",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-wsl",
          project_id: "project-wsl",
          title: "app",
          default_provider: "codex",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: timestamp,
          updated_at: timestamp,
          deleted_at: timestamp,
          payload_json: JSON.stringify(
            shell({
              id: ThreadId.make("thread-wsl"),
              branch: "wsl-feature",
              worktreePath: `${wslRoot}-worktree`,
            }),
          ),
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions ${sql.insert({
          provider_session_id: "session-wsl",
          provider: "codex",
          status: "error",
          updated_at: timestamp,
          payload_json: JSON.stringify({
            id: "session-wsl",
            driver: "codex",
            providerInstanceId: "codex",
            status: "error",
            cwd: wslRoot,
            model: null,
            capabilities: CodexProviderCapabilities,
            createdAt: timestamp,
            updatedAt: timestamp,
            lastError: null,
          }),
        })}`;
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(probed).toEqual([]);
      }).pipe(Effect.provide(Sqlite.layerMemory)),
    ),
  );
  it.effect.each([
    { days: 8, reason: "Inactive for 1 of 8 days" },
    { days: 1, reason: "Inactive for 1 of 1 day" },
    { days: null, reason: "No rules apply" },
  ])("keeps an ineligible age/delete-only worktree without Git ($days)", ({ days, reason }) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: days,
          worktreeOnDelete: true,
        });
        fixture.setThreads([
          shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            latestUserMessageAt: at(-DAY_MS),
          }),
        ]);
        yield* fixture.fs.writeFileString(`${fixture.worktree}/tracked.txt`, "local edit\n");
        const report = yield* fixture.service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason,
          bytes: null,
        });
        expect(fixture.gitInspections()).toBe(0);
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("lets a turn acquire the checkout during accounting and protects its new activity", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fixture = yield* pausedMeasurementFixture();
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        yield* withTurnStartLease(
          fixture.worktree,
          Effect.sync(() => {
            fixture.setThreads([
              shell({
                branch: "feature",
                worktreePath: fixture.worktree,
                status: "running",
              }),
            ]);
          }),
        );
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps a worktree when the inspection cannot read its directories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { service, worktree } = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory) => fs.readDirectory(`${directory}/missing-directory`),
          }),
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree could not be fully inspected",
          bytes: null,
          files: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.effect.each(["archived", "previously missing", "session", "terminal", "stable"] as const)(
    "resolves other aliases again under the lease (%s)",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const { worktree, fs, repo } = fixture;
          const alias = `${repo}/alias`;
          if (scenario !== "previously missing") yield* fs.symlink(repo, alias);
          if (scenario === "terminal")
            yield* fixture.openTerminal({ cwd: alias, worktreePath: null });
          else if (scenario === "session") fixture.setOpenSessionCwd(alias);
          else
            fixture.setThreads([
              shell({ branch: "feature", worktreePath: worktree }),
              shell({
                id: ThreadId.make("archived"),
                branch: null,
                worktreePath: scenario === "previously missing" ? `${alias}/child` : alias,
                archivedAt: at(-DAY_MS),
              }),
            ]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          if (scenario !== "stable") {
            if (scenario !== "previously missing") yield* fs.remove(alias);
            yield* fs.symlink(worktree, alias);
          }
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(cleanup);
          expect(report.entries[0]?.outcome).toBe(scenario === "stable" ? "removed" : "kept");
          expect(yield* fs.exists(worktree)).toBe(scenario !== "stable");
        }),
      ),
  );

  it.effect("does not remove a replacement directory with the same path and HEAD", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { fs, worktree, service, measuring, resume } = yield* pausedMeasurementFixture();
        const cleanup = yield* service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(measuring);
        yield* fs.rename(worktree, `${worktree}.previous`);
        yield* fs.copy(`${worktree}.previous`, worktree);
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.join(cleanup)).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Worktree was replaced since inspection",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );

  it.effect.each(["terminal", "turn", "binding"] as const)(
    "yields to a nested %s startup",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const { fs, worktree, service } = yield* cleanupFixture();
          const reserve =
            kind === "binding"
              ? withBindingReservation
              : kind === "turn"
                ? withTurnStartReservation
                : withTerminalStartReservation;
          const report = yield* reserve(fs, yield* Path.Path, `${worktree}/child`, service.runNow);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Workspace is reserved",
          });
          expect((yield* service.runNow).entries[0]?.outcome).toBe("removed");
        }),
      ),
  );

  it.effect.each(["terminal", "provider", "dangling", "nested"] as const)(
    "isolates an unresolved path and remembers a retargeted launch (%s)",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          const { fs, worktree, repo } = fixture;
          const alias = `${repo}/alias`;
          if (kind === "terminal" || kind === "provider") {
            yield* fs.symlink(worktree, alias);
            const paths =
              kind === "terminal" ? fixture.terminalLaunchPaths : fixture.providerLaunchPaths;
            paths.push(yield* fs.realPath(alias));
            if (kind === "terminal")
              yield* fixture.openTerminal({ cwd: alias, worktreePath: null });
            else fixture.setOpenSessionCwd(alias);
            yield* fs.remove(alias);
            yield* fs.symlink(repo, alias);
          } else {
            yield* fs.symlink(`${kind === "nested" ? worktree : repo}/missing`, alias);
            fixture.setThreads([
              shell({ branch: "feature", worktreePath: worktree }),
              shell({
                id: ThreadId.make("archived"),
                worktreePath: alias,
                archivedAt: at(-DAY_MS),
              }),
            ]);
          }
          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)?.outcome).toBe(
            kind === "dangling" ? "removed" : "kept",
          );
          if (kind === "terminal" || kind === "provider") {
            fixture.terminalLaunchPaths.length = fixture.providerLaunchPaths.length = 0;
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
          }
        }),
      ),
  );

  it.effect("bounds a stalled archived binding and retries with fresh ownership", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const entered = yield* Deferred.make<void>();
        const drain = yield* Deferred.make<void>();
        const drained = yield* Deferred.make<void>();
        let slow: string | undefined;
        const fixture = yield* pausedMeasurementFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            realPath: (target) =>
              target !== slow
                ? fs.realPath(target)
                : Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(drain);
                    return yield* fs.realPath(target);
                  }).pipe(Effect.ensuring(Deferred.succeed(drained, undefined))),
          }),
        );
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        slow = `${fixture.repo}/archived`;
        yield* fs.makeDirectory(slow);
        fixture.setThreads([
          shell({ branch: "feature", worktreePath: fixture.worktree }),
          shell({ id: ThreadId.make("archived"), worktreePath: slow, archivedAt: at(-DAY_MS) }),
        ]);
        yield* Deferred.succeed(fixture.resume, undefined);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("3 seconds");
        expect((yield* Fiber.join(run)).entries[0]?.outcome).toBe("kept");
        slow = undefined;
        yield* Deferred.succeed(drain, undefined);
        yield* Deferred.await(drained);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
  );

  it.effect("rechecks a changed owner stage and releases an untracked assignment", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const owner = shell({ branch: "feature", worktreePath: fixture.worktree, stage: "done" });
        fixture.setThreads([owner]);
        fixture.assignments.set(owner.id, {
          outcome: "implemented",
          nextAction: "Finish",
          evidence: [],
          attempts: 0,
          updatedAt: "2026-06-10T12:00:00.000Z",
        });
        const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads([{ ...owner, stage: null }]);
        yield* Deferred.succeed(fixture.resume, undefined);
        expect((yield* Fiber.join(run)).entries[0]?.reason).toBe("Assigned delivery is incomplete");
        const now = "2026-06-10T12:00:00.000Z";
        const delivered = {
          outcome: "merged" as const,
          nextAction: "Merge",
          attempts: 0,
          updatedAt: now,
          evidence: [{ stage: "merged" as const, at: now, detail: "Original change merged" }],
        };
        fixture.assignments.set(owner.id, delivered);
        fixture.setThreads([
          {
            ...owner,
            pullRequests: [
              {
                host: "github.com",
                repository: "example/repo",
                number: 2,
                source: "created",
                url: "https://github.com/example/repo/pull/2",
                linkedAt: now,
                snapshot: null,
                stack: null,
              },
            ],
          },
        ]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.setThreads([owner]);
        fixture.assignments.set(owner.id, {
          ...delivered,
          missingDependency: ThreadId.make("lost"),
        });
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
        fixture.assignments.clear();
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
      }),
    ),
  );

  it.effect.each(["ignored", "disabled", "malformed"] as const)(
    "rechecks policy after the final live session lookup (%s)",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setOpenSessionCwd(fixture.worktree);
          fixture.setSessionLive(false);
          fixture.setPolicy("any-local-files");
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          const file = `${fixture.worktree}/.env`;
          fixture.setOnLiveCheck(
            Effect.orDie(
              kind === "ignored"
                ? fixture.fs.writeFileString(file, "mine")
                : Effect.sync(() => {
                    if (kind === "disabled") fixture.disable();
                    else fixture.malformedTasks.add(shell().id);
                  }),
            ),
          );
          yield* Deferred.succeed(fixture.resume, undefined);
          expect((yield* Fiber.join(cleanup)).entries[0]?.outcome).toBe("kept");
          if (kind === "ignored") expect(yield* fixture.fs.readFileString(file)).toBe("mine");
          if (kind === "malformed") {
            fixture.setOnLiveCheck(Effect.void);
            fixture.malformedTasks.clear();
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
          }
        }),
      ),
  );

  it.effect.each(["pending", "running", "backoff", "delivery"] as const)(
    "holds a checkout for a late %s and rechecks after release",
    (scenario) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const owner = shell({ branch: "feature", worktreePath: fixture.worktree });
          const child = shell({
            id: ThreadId.make("child"),
            latestRunId: RunId.make("cut"),
            status: "cancelled",
            branch: owner.branch,
            worktreePath: owner.worktreePath,
            lineage: {
              rootThreadId: owner.id,
              parentThreadId: owner.id,
              relationshipToParent: "subagent",
            },
          });
          fixture.setThreads([owner, child]);
          const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          const now = "2026-06-10T12:00:00.000Z";
          if (scenario === "backoff") fixture.retryFor(child.id);
          else if (scenario === "delivery")
            fixture.assignments.set(child.id, {
              outcome: "installed",
              target: "test",
              nextAction: "Install",
              evidence: [],
              attempts: 0,
              updatedAt: now,
            });
          else fixture.setOutboxStatus(scenario);
          yield* Deferred.succeed(fixture.resume, undefined);
          expect((yield* Fiber.join(cleanup)).entries[0]).toMatchObject({
            outcome: "kept",
            reason:
              scenario === "delivery"
                ? "Assigned delivery is incomplete"
                : "Restart continuation is pending",
          });
          fixture.setOutboxStatus("cancelled");
          fixture.retryFor();
          const assignment = fixture.assignments.get(child.id);
          if (assignment)
            fixture.assignments.set(child.id, {
              ...assignment,
              evidence: [{ stage: "installed", target: "test", detail: "Installed", at: now }],
            });
          expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("removed");
        }),
      ),
  );

  it.effect.each(["age", "deleted"] as const)(
    "finds the %s owner through SQL and retains the checkout across WAL ownership changes",
    (route) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          const filename = `${directory}/statev2.sqlite`;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const reader = Context.get(
              yield* Layer.build(
                NodeSqliteClient.layer({
                  filename,
                  readonly: true,
                }),
              ),
              SqlClient.SqlClient,
            );
            expect((yield* reader`PRAGMA journal_mode`)[0]?.journal_mode).toBe("wal");
            const fixture = yield* cleanupFixture(undefined, sql);
            const owner = shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              deletedAt: route === "deleted" ? at(-DAY_MS) : null,
            });
            const child = shell({
              id: ThreadId.make("child"),
              branch: owner.branch,
              worktreePath: owner.worktreePath,
              lineage: {
                rootThreadId: owner.id,
                parentThreadId: owner.id,
                relationshipToParent: "subagent",
              },
            });
            fixture.setThreads(route === "deleted" ? [child] : [owner, child]);
            const now = DateTime.formatIso(at(0));
            yield* sql`INSERT INTO projection_projects ${sql.insert({
              project_id: owner.projectId,
              title: "WAL fixture",
              workspace_root: fixture.repo,
              scripts_json: "[]",
              created_at: now,
              updated_at: now,
              deleted_at: null,
            })}`;
            if (owner.deletedAt !== null) {
              yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
                thread_id: owner.id,
                project_id: owner.projectId,
                title: owner.title,
                default_provider: "codex",
                runtime_mode: "full-access",
                interaction_mode: "default",
                created_at: DateTime.formatIso(owner.createdAt),
                updated_at: DateTime.formatIso(owner.updatedAt),
                archived_at: null,
                deleted_at: DateTime.formatIso(owner.deletedAt),
                payload_json: JSON.stringify(owner),
              })}`;
            }
            const assertReport = (reason: string, removed = false) =>
              Effect.gen(function* () {
                const report = yield* fixture.service.runNow;
                expect(
                  report.entries.find((entry) => entry.path === fixture.worktree),
                ).toMatchObject({
                  threadId: owner.id,
                  projectPath: fixture.repo,
                  outcome: removed ? "removed" : "kept",
                  reason,
                });
                expect(yield* fixture.fs.exists(fixture.worktree)).toBe(!removed);
              });
            const run = (
              id: string,
              ordinal: number,
              payload = "{}",
            ) => sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${id}, ${child.id}, ${ordinal}, 'codex', 'codex', 'starting', ${now}, ${payload})`;
            yield* run("source", 1);
            yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES ('other','other-thread',1,'codex','codex','running',${now},'{}')`;
            const owners = StorageCleanup.readWorkspaceHolds(
              sql,
              JSON.stringify([owner.id, child.id]),
            );
            const independent = StorageCleanup.readWorkspaceHolds(
              reader,
              JSON.stringify([owner.id, child.id]),
            );
            const active = "Restart continuation or active work is pending";
            const retry = "Restart continuation is pending";
            yield* assertReport(active);
            // On main the failure can be visible before the retry writer even begins.
            fixture.retryFor(child.id);
            yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed',
          payload_json = '{"restartContinuationOfRunId":"interrupted"}' WHERE run_id = 'source'`;
            yield* assertReport(retry);
            for (const rollback of [true, false]) {
              const inserted = yield* Deferred.make<void>();
              const release = yield* Deferred.make<void>();
              const writer = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* sql`INSERT INTO orchestration_v2_effect_outbox
              (effect_id, command_id, thread_id, effect_type, payload_json, status,
               attempt_count, available_at, created_at, updated_at)
              VALUES ('effect:restart-continuation:source', 'launch', ${child.id},
                'provider-runtime.continue', '{}', 'pending', 0, ${now}, ${now}, ${now})`;
                    yield* Deferred.succeed(inserted, undefined);
                    yield* Deferred.await(release);
                    if (rollback) return yield* Effect.fail("rollback" as const);
                  }),
                )
                .pipe(Effect.result, Effect.forkChild);
              const deadline = Effect.callback<never>((resume) => {
                // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- real-time watchdog; the test clock owns Effect.sleep here.
                const id = setTimeout(() => {
                  Deferred.doneUnsafe(release, Effect.void);
                  resume(Effect.die("WAL reader did not progress during the write"));
                }, 5_000);
                return Effect.sync(() => clearTimeout(id));
              });
              yield* Effect.gen(function* () {
                yield* Deferred.await(inserted);
                const predecessor = [{ source: "failed-start", source_id: "source" }];
                expect(yield* independent).toMatchObject(predecessor);
                expect(yield* owners).toMatchObject(predecessor);
              }).pipe(
                Effect.raceFirst(deadline),
                Effect.ensuring(
                  Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(writer))),
                ),
              );
              const result = yield* Fiber.join(writer);
              if (rollback) {
                expect(result).toMatchObject({ _tag: "Failure", failure: "rollback" });
                yield* assertReport(retry);
              } else expect(result._tag).toBe("Success");
            }
            fixture.retryFor();
            for (const status of ["pending", "running"]) {
              yield* sql`UPDATE orchestration_v2_effect_outbox SET status = ${status}`;
              expect(yield* owners).toMatchObject([
                {
                  source: "retry",
                  source_id: "effect:restart-continuation:source",
                  status,
                },
              ]);
              yield* assertReport(retry);
            }
            yield* run("successor", 2, '{"restartContinuationOfRunId":"source"}');
            expect(yield* independent).toHaveLength(2);
            yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
            yield* assertReport(active);
            yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
          WHERE run_id = 'successor'`;
            // A week later the receipt is pruned while the failed start still looks retryable.
            fixture.retryFor(child.id);
            yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'successor'`;
            yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
            expect(yield* owners).toMatchObject([{ source: "failed-start", source_id: "source" }]);
            yield* sql`UPDATE orchestration_v2_projection_runs
          SET payload_json = '{"restartContinuationOfRunId":"source"}' WHERE run_id = 'successor'`;
            expect(yield* owners).toEqual([]);
            yield* sql`INSERT INTO worktree_launch_claims
          (thread_id,launch_key,project_id,project_root,checkout,physical_path,branch,ready,ticket)
          VALUES ('deleted-owner','attempt','project','root','alias',${fixture.worktree},'feature',1,'old')`;
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
            // The launch failed, but its setup shell still runs.
            yield* sql`UPDATE worktree_launch_claims SET failed = 1, shell_pid = ${process.pid}`;
            expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe("kept");
            yield* sql`UPDATE worktree_launch_claims SET shell_pid = 2147483646`;
            yield* assertReport(
              route === "deleted" ? "Thread was deleted" : "Inactive for 30 days",
              true,
            );
          }).pipe(Effect.provide(Sqlite.layerFromPath(filename)));
        }),
      ),
  );

  it.effect.each([".env", "notes.txt", "dist/proof", ".t3/setup-done"] as const)(
    "protects personal material during automatic removal (%s)",
    (file) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture();
          fixture.setPolicy("tracked-changes");
          if (file.includes("/"))
            yield* fixture.fs.makeDirectory(`${fixture.worktree}/${file.split("/")[0]}`);
          const personal = `${fixture.worktree}/${file}`;
          yield* fixture.fs.writeFileString(personal, "local");
          yield* fixture.activate(Stream.empty);
          const [report] = yield* fixture.service.reports.pipe(
            Stream.filter((report) => report !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          expect(report?.entries[0]?.outcome).toBe("kept");
          expect(yield* fixture.fs.readFileString(personal)).toBe("local");
        }),
      ),
  );

  it.effect("retains a stalled checkout and continues automatic cleanup with the next thread", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const second = `${fixture.config.worktreesDir}/second`;
        yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "second", second]);
        const first = shell({ branch: "feature", worktreePath: fixture.worktree });
        const later = shell({
          id: ThreadId.make("second"),
          branch: "second",
          worktreePath: second,
        });
        fixture.setThreads([first, later]);
        fixture.setStoredWorktreePaths([fixture.worktree, second]);
        yield* fixture.activate(Stream.empty);
        yield* Deferred.await(fixture.measuring);
        yield* TestClock.adjust("2 minutes");
        yield* fixture.service.drain;
        const report = yield* fixture.service.latestReport;
        expect(report?.entries).toMatchObject([
          { path: second, outcome: "removed" },
          {
            path: fixture.worktree,
            outcome: "kept",
            reason: "Worktree inspection made no progress for a minute",
            bytes: null,
          },
        ]);
        expect((yield* fixture.service.runNow).entries[0]?.reason).toBe(
          "Previous worktree inspection is still draining",
        );
        expect(fixture.rootReads()).toBe(1);
        expect(yield* Deferred.isDone(fixture.readSettled)).toBe(false);
        yield* Deferred.succeed(fixture.resume, undefined);
        yield* Deferred.await(fixture.readSettled);
        const tracked = `${fixture.worktree}/tracked.txt`;
        yield* fixture.fs.writeFileString(tracked, "changed during the hold");
        fixture.setThreads([{ ...first, status: "running" }, later]);
        yield* TestClock.adjust("1 hour");
        yield* fixture.service.drain;
        const retry = yield* fixture.service.latestReport;
        expect(retry?.trigger).toBe("automatic");
        expect(retry?.entries[0]?.reason).toBe("Thread is running or has pending work");
        fixture.setThreads([first, later]);
        expect((yield* fixture.service.runNow).entries[0]).toMatchObject({
          path: fixture.worktree,
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fixture.fs.readFileString(tracked)).toBe("changed during the hold");
      }),
    ),
  );

  it.effect.each(["automatic", "manual"] as const)(
    "finishes a progressing %s walk longer than a minute",
    (trigger) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fs = yield* FileSystem.FileSystem;
          const walking = yield* Deferred.make<void>();
          const nextBatch = yield* Deferred.make<void>();
          let slowPath: string | undefined;
          // Stands in for a flat Bun or npm node_modules with hundreds of thousands of files.
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (target) =>
                Effect.gen(function* () {
                  if (target === slowPath || target === `${slowPath}/pkg`) {
                    yield* Deferred.succeed(target === slowPath ? walking : nextBatch, undefined);
                    yield* Effect.sleep("31 seconds");
                  }
                  return yield* fs.lstat(target);
                }),
            }),
          );
          yield* writeViteMarker(fs, `${fixture.worktree}/node_modules/pkg`);
          slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules`;
          const run =
            trigger === "manual" ? yield* fixture.service.runNow.pipe(Effect.forkChild) : null;
          if (!run) yield* fixture.activate(Stream.empty);
          yield* Deferred.await(walking);
          yield* TestClock.adjust("31 seconds");
          yield* Deferred.await(nextBatch);
          yield* TestClock.adjust("31 seconds");
          yield* fixture.service.drain;
          const report = run ? yield* Fiber.join(run) : yield* fixture.service.latestReport;
          expect(report?.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(fixture.worktree)).toBe(false);
        }),
      ),
  );
  it.effect("counts progress within one automatic batch of eight slow siblings", () =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const pairs = yield* Effect.forEach([0, 1, 2, 3], () => Deferred.make<void>());
        let slowPath: string | undefined;
        let started = 0;
        // With two lanes a batch takes 124 seconds, with progress every 31 seconds.
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(HostProcess.Environment, {
            ...(yield* HostProcess.Environment),
            UV_THREADPOOL_SIZE: "4",
          }),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            lstat: (target) =>
              Effect.gen(function* () {
                if (slowPath && target.slice(0, target.lastIndexOf("/") + 1) === slowPath) {
                  started++;
                  if (started % 2 === 0)
                    yield* Deferred.succeed(pairs[started / 2 - 1]!, undefined);
                  yield* Effect.sleep("31 seconds");
                }
                return yield* fs.lstat(target);
              }),
          }),
        );
        for (let i = 0; i < 8; i++) {
          yield* writeViteMarker(fs, `${fixture.worktree}/node_modules/pkg-${i}`);
        }
        slowPath = `${yield* fs.realPath(fixture.worktree)}/node_modules/`;
        yield* fixture.activate(Stream.empty);
        for (const pair of pairs) {
          yield* Deferred.await(pair);
          yield* TestClock.adjust("31 seconds");
        }
        yield* fixture.service.drain;
        expect((yield* fixture.service.latestReport)?.entries[0]?.outcome).toBe("removed");
      }),
    ),
  );
  it.effect.each([
    [
      "another thread starts using it",
      (worktree: string) => [
        shell({ branch: "feature", worktreePath: worktree }),
        shell({ id: ThreadId.make("thread-2"), branch: "feature", worktreePath: worktree }),
      ],
    ],
  ] as const)("keeps a worktree when %s during size measurement", ([, threadsWhileMeasuring]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* pausedMeasurementFixture();
        const { fs, worktree } = fixture;
        fixture.setPolicy("tracked-changes");
        yield* writeViteMarker(fs, worktree + "/node_modules");
        const cleanup = yield* fixture.service.runNow.pipe(Effect.forkChild);
        yield* Deferred.await(fixture.measuring);
        fixture.setThreads(threadsWhileMeasuring(worktree));
        yield* Deferred.succeed(fixture.resume, undefined);
        const report = yield* Fiber.join(cleanup);
        expect(report.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Thread activity or shared worktree changed since check",
          bytes: null,
        });
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(true);
        expect(yield* fs.readFileString(worktree + "/node_modules/.vite/deps/package.json")).toBe(
          viteMarker,
        );
      }),
    ),
  );
  it.live("follows a branch switched while nothing watched the worktree", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, threadBranches } = yield* cleanupFixture();
        yield* command(worktree, ["switch", "-c", "renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Repository or branch changed",
        });
        expect(threadBranches()).toEqual(["renamed"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
      }),
    ),
  );
  it.live("removes a worktree whose earlier removal was stopped while it moved files", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const aside = `${worktree}.removing-abc123`;
        yield* fs.makeDirectory(aside);
        yield* fs.rename(`${worktree}/tracked.txt`, `${aside}/tracked.txt`);
        yield* fs.writeFileString(`${adminDir}/t3-removing`, aside);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        expect(yield* fs.exists(worktree)).toBe(false);
        expect(yield* fs.exists(aside)).toBe(false);
      }),
    ),
  );
  it.live("does not measure a worktree kept for an open provider session", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const walked: Array<string> = [];
        const fixture = yield* cleanupFixture().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (directory, options) => {
              walked.push(directory);
              return fs.readDirectory(directory, options);
            },
          }),
        );
        const root = yield* fs.realPath(fixture.worktree);
        fixture.setOpenSessionCwd(fixture.worktree);
        const kept = yield* fixture.service.runNow;
        expect(kept.entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Provider session is still open",
          bytes: null,
        });
        expect(walked.filter((directory) => directory.startsWith(root))).toEqual([]);
        fixture.setSessionLive(false);
        const removed = yield* fixture.service.runNow;
        expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
        expect(removed.entries[0]?.bytes).toBeGreaterThan(0);
        expect(walked).toContain(root);
      }),
    ),
  );
  it.live("keeps a branch's merge autostash when git status is clean", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["commit", "--allow-empty", "-m", "topic"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "local edit\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "main"]);
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("local edit\n");
      }),
    ),
  );
  it.live("removes a clean detached worktree only when every commit is on a branch", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command } = yield* cleanupFixture();
        yield* command(worktree, ["checkout", "--detach"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "unpushed\n");
        yield* command(worktree, ["commit", "-am", "unpushed"]);
        const unpushed = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* command(worktree, ["-c", "sequence.editor=echo break >>", "rebase", "-i", "HEAD"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["rebase", "--abort"]);
        yield* command(worktree, ["checkout", "-b", "topic", "main"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "topic"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "autostashed\n");
        yield* command(worktree, ["merge", "--autostash", "--no-ff", "--no-commit", "topic"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["merge", "--abort"]);
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("autostashed\n");
        yield* command(worktree, ["checkout", "--", "tracked.txt"]);
        yield* command(worktree, ["bisect", "start"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
        yield* command(worktree, ["bisect", "reset"]);
        // Git stops on the empty commit with nothing to show in status.
        yield* Effect.exit(command(worktree, ["cherry-pick", "topic"]));
        expect((yield* command(worktree, ["status", "--porcelain"])).stdout).toBe("");
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining("unfinished"),
        });
        yield* command(worktree, ["cherry-pick", "--abort"]);
        // Only this worktree's HEAD log still holds the first commit.
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining(unpushed.slice(0, 10)),
        });
        yield* command(worktree, ["branch", "saved", unpushed]);
        // The branch's own log keeps an amended commit, so everyday history does not block removal.
        yield* command(worktree, ["checkout", "feature"]);
        yield* command(worktree, ["commit", "--allow-empty", "-m", "draft"]);
        yield* command(worktree, ["commit", "--allow-empty", "--amend", "-m", "final"]);
        yield* command(worktree, ["checkout", "--detach", "main"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
        // Kept for a resume, which knows only the thread's branch.
        expect(
          (yield* command(repo, ["for-each-ref", "refs/t3/removed-worktrees/"])).stdout,
        ).toMatch(/\/detached\n$/);
      }),
    ),
  );
  it.live.each([["with its Git link broken"], ["with its Git link repaired"]] as const)(
    "keeps a worktree %s when its project folder was moved",
    ([state]) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command } = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeAfterDays: null,
          });
          const moved = `${yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-moved-" })}/repo`;
          yield* fs.rename(repo, moved);
          if (state === "with its Git link repaired")
            yield* command(moved, ["worktree", "repair", worktree]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            kind: "worktree",
            outcome: "kept",
            reason: "Project folder is missing",
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live("keeps a worktree whose branch ref was deleted instead of failing", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, repo, worktree, command } = yield* cleanupFixture();
        yield* command(repo, ["update-ref", "-d", "refs/heads/feature"]);
        expect((yield* command(worktree, ["symbolic-ref", "HEAD"])).stdout.trim()).toBe(
          "refs/heads/feature",
        );
        expect((yield* service.runNow).entries[0]).toMatchObject({
          kind: "worktree",
          outcome: "kept",
        });
      }),
    ),
  );
  it.live(
    "requires delivery even past both age limits and accepts squash integration on nightly",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setThreads, setBranchPullRequests } =
            yield* cleanupFixture({
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeAfterDays: 1,
              worktreeSettledAfterDays: 1,
            });
          setThreads([
            shell({
              branch: "feature",
              worktreePath: worktree,
              settledAt: at(-10 * DAY_MS),
              settledOverride: "settled",
            }),
          ]);
          setBranchPullRequests({ feature: unmergedRequest("feature", "closed") });
          expect(
            (yield* service.runNow).entries.find((entry) => entry.path === worktree)?.outcome,
          ).toBe("kept");
          setBranchPullRequests({});
          const git = yield* GitVcsDriver.GitVcsDriver;
          const settle = checkoutDelivered(git, worktree, "settle", {
            branch: "feature",
            pullRequests: [],
          });
          yield* command(repo, ["branch", "-m", "nightly"]);
          yield* command(repo, ["update-ref", "refs/heads/main", "HEAD"]);
          yield* command(repo, ["remote", "set-url", "fixture", repo + "/missing"]);
          expect(yield* settle).toBe(false);
          yield* command(repo, ["remote", "set-url", "fixture", repo]);
          yield* fs.writeFileString(worktree + "/tracked.txt", "feature");
          yield* command(worktree, ["commit", "-am", "feature"]);
          expect((yield* service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining("unproven"),
          });
          yield* command(repo, ["merge", "--squash", "feature"]);
          yield* command(repo, ["commit", "-m", "squashed"]);
          expect(yield* checkoutDelivered(git, worktree, "remove")).toBe(true);
          yield* fs.writeFileString(repo + "/tracked.txt", "post-merge edit");
          yield* command(repo, ["commit", "-am", "edit after squash"]);
          yield* fs.writeFileString(worktree + "/notes", "local");
          expect(yield* settle).toBe(false);
          yield* fs.remove(worktree + "/notes");
          yield* fs.writeFileString(worktree + "/tracked.txt", "later");
          expect(yield* settle).toBe(false);
          yield* command(worktree, ["commit", "-am", "later"]);
          const remote = yield* fs.makeTempDirectoryScoped();
          yield* command(repo, [
            "clone",
            "--bare",
            "--single-branch",
            "--branch",
            "nightly",
            repo,
            remote,
          ]);
          yield* command(repo, ["remote", "set-url", "fixture", remote]);
          expect(yield* settle).toBe(false);
          yield* command(worktree, ["reset", "--hard", "HEAD^"]);
          expect(yield* settle).toBe(false);
          expect(yield* checkoutDelivered(git, worktree, "remove")).toBe(false);
          let headSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          const mergeCommitSha = (yield* command(repo, ["rev-parse", "nightly^"])).stdout.trim();
          let remoteUrl = "https://github.com/example/repo.git";
          const advertised: GitVcsDriver.GitVcsDriver["Service"] = {
            ...git,
            execute: (input) =>
              git
                .execute(input)
                .pipe(
                  Effect.map((result) =>
                    input.args[0] === "remote" && input.args[1] === "get-url"
                      ? { ...result, stdout: remoteUrl + "\n" }
                      : result,
                  ),
                ),
          };
          const merged = () => ({
            number: 1,
            title: "Merged",
            url: "https://github.com/example/repo/pull/1",
            headRef: "feature",
            baseRef: "nightly",
            headSha,
            state: "merged" as const,
            repositoryKey: "github.com/example/repo",
            updatedAt: null,
          });
          const evidence = {
            projectId: ProjectId.make("project-1"),
            mergeBased: true,
            manager: {
              branchPullRequest: () => Effect.succeed(null),
              commitPullRequest: () => Effect.succeed(merged()),
              pullRequestDetail: () =>
                Effect.succeed({ ...merged(), baseBranch: "nightly", mergeCommitSha }),
            },
          };
          const remove = checkoutDelivered(advertised, worktree, "remove", undefined, evidence);
          const settled = checkoutDelivered(
            advertised,
            worktree,
            "settle",
            { branch: "feature", pullRequests: [] },
            evidence,
          );
          expect(yield* settled).toBe(true);
          expect(yield* remove).toBe(true);
          remoteUrl = "https://github.com/other/repo.git";
          expect(yield* remove).toBe(false);
          remoteUrl = "https://github.com/example/repo.git";
          // Rewriting the target can leave a similar snapshot but discard the actual squash.
          yield* command(repo, ["remote", "set-url", "fixture", repo]);
          yield* command(repo, ["reset", "--hard", "nightly~2"]);
          yield* fs.writeFileString(repo + "/tracked.txt", "feature");
          yield* command(repo, ["commit", "-am", "independent recreation"]);
          yield* command(repo, ["revert", "--no-edit", "HEAD"]);
          expect(yield* remove).toBe(false);
          expect(yield* settled).toBe(false);

          // Recreate the reverted content independently from the original base, with no PR.
          yield* command(worktree, ["reset", "--hard", "nightly~2"]);
          yield* fs.writeFileString(worktree + "/tracked.txt", "feature");
          yield* command(worktree, ["commit", "-am", "new work after revert"]);
          const noMerge = {
            ...evidence,
            manager: { ...evidence.manager, commitPullRequest: () => Effect.succeed(null) },
          };
          expect(yield* checkoutDelivered(advertised, worktree, "remove", undefined, noMerge)).toBe(
            false,
          );
          expect(
            yield* checkoutDelivered(
              advertised,
              worktree,
              "settle",
              { branch: "feature", pullRequests: [] },
              noMerge,
            ),
          ).toBe(false);

          // Restore the real squash, then introduce a later task base as a second parent.
          yield* command(repo, ["reset", "--hard", mergeCommitSha]);
          yield* fs.writeFileString(repo + "/tracked.txt", "later edit");
          yield* command(repo, ["commit", "-am", "edit again"]);
          yield* command(repo, ["checkout", "-b", "side", "nightly~2"]);
          yield* command(repo, ["commit", "--allow-empty", "-m", "side base"]);
          yield* command(repo, ["checkout", "nightly"]);
          yield* command(repo, ["merge", "--no-ff", "side", "-m", "merge side"]);
          yield* command(worktree, ["reset", "--hard", "side"]);
          yield* fs.writeFileString(worktree + "/tracked.txt", "feature");
          yield* command(worktree, ["commit", "-am", "independent feature"]);
          headSha = (yield* command(worktree, ["rev-parse", "HEAD"])).stdout.trim();
          expect(yield* remove).toBe(false);

          // Both merges add the same file, but each keeps a different parent's tracked.txt.
          const mergeTree = Effect.fnUntraced(function* (left: string, right: string) {
            yield* command(worktree, ["reset", "--hard", left]);
            yield* fs.writeFileString(worktree + "/shared.txt", "shared");
            yield* command(worktree, ["add", "shared.txt"]);
            const tree = (yield* command(worktree, ["write-tree"])).stdout.trim();
            return (yield* command(worktree, [
              "commit-tree",
              tree,
              "-p",
              left,
              "-p",
              right,
              "-m",
              "merge",
            ])).stdout.trim();
          });
          const first = yield* mergeTree(mergeCommitSha, "side");
          const second = yield* mergeTree("side", mergeCommitSha);
          expect(
            (yield* command(repo, ["merge-base", "--all", first, second])).stdout
              .trim()
              .split("\n"),
          ).toHaveLength(2);
          for (const [local, target] of [
            [first, second],
            [second, first],
          ] as const) {
            yield* command(worktree, ["reset", "--hard", local]);
            yield* command(repo, ["reset", "--hard", target]);
            expect(yield* checkoutDelivered(git, worktree, "remove")).toBe(false);
          }
        }),
      ),
  );
  it.live.each([
    ".data/state",
    ".data/node_modules/pkg/index.js",
    ".next/cache/.env",
    ".next/cache/users.sqlite.bak",
    ".vite/credentials.csv",
    ".vite/notes.md",
    ".vite/settings.js",
    ".vite/deps/package.json",
    "node_modules/pkg/credentials.ts",
    "node_modules/pkg/index.js",
    ".next/cache/backup.js",
    "node_modules/pkg/photos.zip",
    "node_modules/pkg/service_account_credentials.json",
    ".turbo/cache/.data/state",
    "unknown/file",
    "node_modules/pkg/.env",
    "node_modules/pkg/local.sqlite",
    "vendor/node_modules/pkg/index.js",
    "Sources/CSQLCipher/index.c",
  ])("reports protected ignored path %s", (file) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, command } = yield* cleanupFixture();
        yield* fs.writeFileString(
          worktree + "/.gitignore",
          "node_modules/\n.next/\n.vite/\n.next/\n.turbo/\n.data/\nunknown/\nvendor/\nSources/\n",
        );
        yield* command(worktree, ["commit", "-am", "ignore"]);
        yield* writeViteMarker(fs, worktree + "/node_modules");
        yield* fs.makeDirectory(worktree + "/" + file.slice(0, file.lastIndexOf("/")), {
          recursive: true,
        });
        yield* fs.writeFileString(worktree + "/" + file, "local");
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: expect.stringContaining(file),
        });
        expect(yield* fs.exists(worktree + "/" + file)).toBe(true);
      }),
    ),
  );
  it.live.each(["failed", "incomplete"])(
    "retains the checkout after a %s ignored listing",
    (failure) =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, fs, worktree } = yield* cleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) => {
                if (input.operation !== "StorageCleanup.ignoredFiles") return git.execute(input);
                if (failure === "failed")
                  return git.execute({ ...input, args: ["ls-files", "--invalid-listing-option"] });
                return git
                  .execute(input)
                  .pipe(
                    Effect.map((result) => ({ ...result, stderr: "could not open directory" })),
                  );
              },
            }),
          );
          expect((yield* service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: expect.stringContaining(
              failure === "failed" ? "listing failed" : "incomplete listing",
            ),
          });
          expect(yield* fs.exists(worktree)).toBe(true);
        }),
      ),
  );
  it.live.each(["unreadable", "reused"])("retains %s leftover Git registration", (scenario) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, worktree, command, setThreads } = yield* cleanupFixture();
        setThreads([]);
        const adminDir = (yield* command(worktree, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        if (scenario === "unreadable") yield* fs.remove(adminDir + "/gitdir");
        yield* fs.makeDirectory(config.stateDir, { recursive: true });
        const entry = {
          kind: "worktree",
          outcome: "failed",
          reason: "earlier failure",
          path: worktree + "-old",
          projectPath: null,
          threadId: null,
          threadTitle: null,
          bytes: null,
          files: null,
        };
        yield* fs.writeFileString(
          config.stateDir + "/storage-cleanup-leftovers.json",
          JSON.stringify([{ adminDir, entry }]),
        );
        expect((yield* service.runNow).entries).toContainEqual(
          expect.objectContaining({ outcome: "kept", path: entry.path }),
        );
        expect(yield* fs.exists(adminDir)).toBe(true);
      }),
    ),
  );
  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", ".env", "kept"],
    ["tracked-changes", ".env", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "kept"],
    ["tracked-changes", "tracked.txt", "kept"],
  ] as const)("applies %j", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        expect(yield* service.latestReport).toBeNull();
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        const report = yield* service.runNow;
        yield* service.drain;
        expect(report.trigger).toBe("manual");
        expect(report.entries.filter((entry) => entry.kind === "worktree")).toMatchObject([
          {
            outcome,
            path: worktree,
            threadId: "thread-1",
            threadTitle: "Thread",
            bytes: null,
            files: null,
          },
        ]);
        expect(report.bytesFreed).toBe(0);
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        expect(yield* service.latestReport).toEqual(report);
        if (outcome === "kept")
          expect(report.entries[0]?.reason).toContain(
            file === ".env" ? "ignored files (.env)" : "uncommitted changes (1 file)",
          );
      }),
    ),
  );
  it.effect.each([
    ["unchanged", "kept", "Integration into the default branch is unproven"],
    ["unmerged", "kept", "Has commits beyond the project branch"],
    ["detached", "kept", "Project branch is unavailable"],
    ["merged-only", "kept", "No remote is configured for merged-worktree cleanup"],
  ] as const)("cleans archived local-only worktrees: %s", ([state, outcome, reason]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: state !== "merged-only",
            worktreeOnMerge: true,
          });
        yield* command(repo, ["remote", "remove", "fixture"]);
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged work\n");
          yield* command(worktree, ["commit", "-am", "unmerged work"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome, reason });
        expect(yield* fs.exists(worktree)).toBe(outcome === "kept");
        // A full status walks the whole checkout; only a removable worktree pays for it.
        if (state !== "unchanged") expect(statusCommands()).toBe(0);
        expect(
          (yield* command(repo, ["show-ref", "--verify", "refs/heads/feature"])).stdout,
        ).not.toBe("");
      }),
    ),
  );
  it.effect.each(["thread", "subagent"] as const)(
    "removes a settled %s worktree whose commits landed on the default branch by cherry-pick",
    (kind) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeOnMerge: true,
            worktreeUnchanged: true,
            worktreeAfterDays: null,
          });
          const { repo, worktree, command, fs } = fixture;
          const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
          yield* command(remote, ["init", "--bare", "-b", "main"]);
          yield* command(repo, ["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${repo}/other.txt`, "someone else's work\n");
          yield* command(repo, ["add", "other.txt"]);
          yield* command(repo, ["commit", "-m", "other work"]);
          yield* command(repo, ["push", "origin", "main"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "landed work\n");
          yield* command(worktree, ["commit", "-am", "landed work"]);
          yield* command(repo, ["cherry-pick", "feature"]);
          yield* command(repo, ["push", "origin", "main"]);
          expect((yield* command(worktree, ["cherry", "origin/main", "HEAD"])).stdout).toMatch(
            /^- /,
          );
          const parent = shell({
            branch: "parent-branch",
            status: "completed",
            settledAt: at(-DAY_MS),
          });
          const thread = shell({
            id: ThreadId.make("landed"),
            branch: "feature",
            worktreePath: worktree,
            status: "completed",
            settledAt: at(-DAY_MS),
            ...(kind === "subagent"
              ? {
                  lineage: {
                    parentThreadId: parent.id,
                    rootThreadId: parent.id,
                    relationshipToParent: "subagent" as const,
                  },
                }
              : {}),
          });
          fixture.setThreads(kind === "subagent" ? [thread, parent] : [thread]);

          const report = yield* fixture.service.runNow;
          expect(report.entries.find((entry) => entry.threadId === thread.id)).toMatchObject({
            outcome: "removed",
          });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live("keeps an unsettled new thread's unchanged worktree after its first turn", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setThreads } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 11,
          worktreeOnMerge: true,
          worktreeUnchanged: true,
        });
        const now = yield* DateTime.now;
        const minutesAgo = (minutes: number) => DateTime.subtract(now, { minutes });
        const thread = shell({
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          createdAt: minutesAgo(40),
          latestUserMessageAt: minutesAgo(40),
          latestRunRequestedAt: minutesAgo(40),
          latestRunStartedAt: minutesAgo(40),
          latestRunCompletedAt: minutesAgo(20),
          updatedAt: minutesAgo(20),
        });
        setThreads([thread]);

        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);

        setThreads([{ ...thread, settledAt: minutesAgo(10), updatedAt: minutesAgo(10) }]);
        const settled = yield* service.runNow;
        expect(settled.entries[0]).toMatchObject({
          outcome: "removed",
          reason: "No commits beyond the default branch",
        });
      }),
    ),
  );
  it.live("keeps all files when a late tracked edit blocks removal", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, editBeforeRemoval } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        editBeforeRemoval();
        yield* writeViteMarker(fs, worktree + "/node_modules");
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed", bytes: null, files: null });
        expect(report.bytesFreed).toBe(0);
        expect(report.entries[0]?.reason).toContain("contains modified or untracked files");
        expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("late edit\n");
        expect(yield* fs.readFileString(`${worktree}/node_modules/.vite/deps/package.json`)).toBe(
          viteMarker,
        );
      }),
    ),
  );
  it.live.each([
    "head",
    "warning",
    "registration",
    "policy",
    "branch",
    "hidden",
    "ignored",
    "index warning",
    "index malformed",
  ])("keeps a checkout after a late %s change", (mode) =>
    runCleanupTest(
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        let changePolicy: (() => void) | undefined;
        let injected = false;
        const { service, worktree, setPolicy } = yield* cleanupFixture().pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              Effect.gen(function* () {
                if (
                  mode.startsWith("index") &&
                  input.args.includes("-v") &&
                  input.operation === "StorageCleanup.hiddenTrackedChanges"
                ) {
                  injected = true;
                  if (mode === "index malformed")
                    return yield* git.execute({ ...input, args: ["rev-parse", "HEAD"] });
                  return { ...(yield* git.execute(input)), stderr: "incomplete index" };
                }
                const result = yield* git.execute(input);
                if (!mode.startsWith("index") && input.args.includes("--porcelain")) {
                  injected = true;
                  if (mode === "ignored") {
                    yield* fs.writeFileString(input.cwd + "/.env", "local").pipe(Effect.orDie);
                    return result;
                  }
                  if (mode === "hidden") {
                    yield* git.execute({
                      cwd: input.cwd,
                      operation: "test.hide",
                      args: ["update-index", "--assume-unchanged", "tracked.txt"],
                    });
                    yield* fs
                      .writeFileString(input.cwd + "/tracked.txt", "hidden")
                      .pipe(Effect.orDie);
                    return result;
                  }
                  if (mode === "branch") {
                    yield* git.execute({
                      cwd: input.cwd,
                      operation: "test.switch",
                      args: ["checkout", "-b", "same-sha"],
                    });
                    return result;
                  }
                  if (mode === "policy") {
                    changePolicy?.();
                    return result;
                  }
                  if (mode === "registration") {
                    const dir = (yield* git.execute({
                      operation: "test.admin",
                      cwd: input.cwd,
                      args: ["rev-parse", "--absolute-git-dir"],
                    })).stdout.trim();
                    yield* fs
                      .writeFileString(dir + "/gitdir", input.cwd + "-elsewhere/.git\n")
                      .pipe(Effect.orDie);
                    return result;
                  }
                  if (mode === "warning") return { ...result, stderr: "could not read directory" };
                  yield* git.execute({
                    cwd: input.cwd,
                    operation: "test.lateHead",
                    args: ["commit", "--allow-empty", "-m", "later"],
                  });
                }
                return result;
              }),
          }),
        );
        changePolicy = () => setPolicy("any-local-files");
        setPolicy("uncommitted-changes");
        expect((yield* service.runNow).entries[0]?.outcome).not.toBe("removed");
        expect(injected).toBe(true);
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live("keeps staged edits in tracked-only mode", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy, command } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "staged\n");
        yield* command(worktree, ["add", "tracked.txt"]);
        expect((yield* service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Has uncommitted changes (1 file)",
        });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live.each(["--assume-unchanged", "--skip-worktree"] as const)(
    "keeps tracked edits that git status hides (%s)",
    (flag) =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, worktree, command } = yield* cleanupFixture();
          yield* command(worktree, ["update-index", flag, "tracked.txt"]);
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "hidden edit\n");
          expect((yield* service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fs.readFileString(`${worktree}/tracked.txt`)).toBe("hidden edit\n");
        }),
      ),
  );
  it.live("aggregates expired artifacts and rotated logs while retaining current logs", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, config, enableFiles, disable } = yield* cleanupFixture();
        disable();
        enableFiles();
        yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const screenshot = `${config.browserArtifactsDir}/one.png`;
        const video = `${config.browserArtifactsDir}/two.webm`;
        const currentLog = `${config.logsDir}/server.log`;
        const rotatedLog = `${currentLog}.1`;
        yield* fs.writeFileString(screenshot, "capture");
        yield* fs.writeFileString(video, "start");
        yield* fs.truncate(video, 1024 * 1024);
        yield* fs.writeFileString(currentLog, "current");
        yield* fs.writeFileString(rotatedLog, "log");
        yield* fs.link(currentLog, `${currentLog}.2`);
        for (const file of [screenshot, video, currentLog, rotatedLog]) {
          yield* fs.utimes(file, 1, 1);
        }
        const artifactBytes =
          (yield* allocatedBytes(fs, screenshot)) + (yield* allocatedBytes(fs, video));
        const logBytes = yield* allocatedBytes(fs, rotatedLog);
        const report = yield* service.runNow;
        expect(report.entries.filter((entry) => entry.kind !== "worktree")).toMatchObject([
          {
            kind: "browser-artifacts",
            outcome: "removed",
            reason: "Removed 2 browser artifacts",
            bytes: artifactBytes,
            files: 2,
          },
          {
            kind: "logs",
            outcome: "removed",
            reason: "Removed 2 rotated logs",
            bytes: logBytes,
            files: 2,
          },
        ]);
        expect(report.bytesFreed).toBe(artifactBytes + logBytes);
        expect(yield* fs.readDirectory(config.browserArtifactsDir)).toEqual([]);
        expect(yield* fs.readFileString(currentLog)).toBe("current");
        expect(yield* fs.exists(rotatedLog)).toBe(false);
        expect(yield* fs.exists(`${currentLog}.2`)).toBe(false);
      }),
    ),
  );
  it.live.each([
    { linked: "home", outcome: "removed", reason: "Removed 1 rotated log" },
    { linked: "logs folder", outcome: "kept", reason: "No expired files" },
  ] as const)(
    "rotated logs behind a symlinked $linked are $outcome",
    ({ linked, outcome, reason }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
          if (linked === "home") {
            yield* fs.symlink(`${disk}/real`, `${disk}/home`);
          } else {
            yield* fs.makeDirectory(`${disk}/home`);
            yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
          }
          yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
          yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
          const { service, enableFiles, disable } = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              logsDir: `${disk}/home/logs`,
            }),
          );
          disable();
          enableFiles();
          const report = yield* service.runNow;
          expect(report.entries.filter((entry) => entry.kind === "logs")).toMatchObject([
            { outcome, reason },
          ]);
          expect(yield* fs.exists(`${disk}/real/logs/server.log.1`)).toBe(outcome === "kept");
        }),
      ),
  );
  it.live("reports git failures without aborting the remaining categories", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, worktree, command, enableFiles } = yield* cleanupFixture();
        enableFiles();
        yield* command(worktree, ["worktree", "lock", worktree]);
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "failed" });
        expect(report.entries[0]?.reason).toContain("git worktree remove: fatal:");
        expect(report.entries.map((entry) => entry.kind)).toEqual([
          "worktree",
          "browser-artifacts",
          "logs",
        ]);
      }),
    ),
  );
  it.live("retains a tracked-changes worktree when listing untracked paths exceeds 1 MB", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        // A tracked sibling makes normal status list each untracked path individually.
        const deepDir = [
          "deep",
          "a".repeat(180),
          "b".repeat(180),
          "c".repeat(180),
          "d".repeat(180),
        ].join("/");
        yield* fs.makeDirectory(`${worktree}/${deepDir}`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/${deepDir}/keep.txt`, "tracked\n");
        yield* command(worktree, ["add", `${deepDir}/keep.txt`]);
        yield* command(worktree, ["commit", "-m", "add deep tracked dir"]);
        yield* command(repo, ["merge", "--ff-only", "feature"]);
        yield* Effect.forEach(
          Array.from({ length: 1_450 }, (_, index) => index),
          (index) =>
            fs.writeFileString(
              `${worktree}/${deepDir}/untracked-${String(index).padStart(4, "0")}.tmp`,
              "",
            ),
          { concurrency: 32 },
        );
        const report = yield* service.runNow;
        expect(report.entries[0]).toMatchObject({ outcome: "kept" });
        expect(yield* fs.exists(worktree)).toBe(true);
      }),
    ),
  );
  it.live(
    "streams past 64 KB of ignored node_modules entries including quoted paths and still detects other ignored files",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
          const platform = yield* HostProcess.Platform;
          setPolicy("any-local-files");
          const base = ["pkgs", "a".repeat(180), "b".repeat(180), "c".repeat(180)].join("/");
          const packageNames = [
            ...Array.from({ length: 130 }, (_, index) => `pkg-${String(index).padStart(3, "0")}`),
            ...(platform === "win32" ? [] : ['pkg-z"quoted"']),
          ];
          yield* Effect.forEach(
            packageNames,
            (name) =>
              Effect.gen(function* () {
                const pkgDir = `${worktree}/${base}/${name}`;
                yield* fs.makeDirectory(`${pkgDir}/node_modules`, { recursive: true });
                yield* fs.writeFileString(`${pkgDir}/keep.txt`, "tracked\n");
                yield* writeViteMarker(fs, pkgDir + "/node_modules");
              }),
            { concurrency: 16 },
          );
          yield* command(worktree, ["add", "pkgs"]);
          yield* command(worktree, ["commit", "-m", "add workspace packages"]);
          yield* command(repo, ["merge", "--ff-only", "feature"]);

          const ignoredRelPath =
            platform === "win32" ? `${base}/pkg-129/.env` : `${base}/pkg-z"quoted"/.env`;
          yield* fs.writeFileString(`${worktree}/${ignoredRelPath}`, "SECRET=1\n");
          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: `Has ignored files (${ignoredRelPath})`,
          });

          yield* fs.remove(`${worktree}/${ignoredRelPath}`);
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed" });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "removes a clean worktree past the byte-count entry limit while still catching nested repositories",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hugeCacheDir: string | undefined;
          const { service, worktree, command, setPolicy } = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (directory, options) =>
                directory === hugeCacheDir
                  ? Effect.succeed(Array.from({ length: 2_000_001 }, () => "entry"))
                  : fs.readDirectory(directory, options),
            }),
          );
          setPolicy("tracked-changes");
          const realWorktree = yield* fs.realPath(worktree);
          hugeCacheDir = `${realWorktree}/dist/cache`;
          yield* fs.makeDirectory(`${hugeCacheDir}/nested`, { recursive: true });
          yield* command(`${hugeCacheDir}/nested`, ["init", "-b", "main"]);

          const kept = yield* service.runNow;
          expect(kept.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has ignored files (dist/cache/nested/)",
          });
          expect(yield* fs.exists(worktree)).toBe(true);

          yield* fs.remove(`${hugeCacheDir}/nested/.git`, { recursive: true });
          const removed = yield* service.runNow;
          expect(removed.entries[0]).toMatchObject({ outcome: "removed", bytes: null });
          expect(yield* fs.exists(worktree)).toBe(false);
        }),
      ),
  );
  it.live(
    "reports submodule inspection truncation cleanly instead of throwing on output overflow",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const { service, worktree } = yield* submoduleCleanupFixture().pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              execute: (input) =>
                input.operation === "StorageCleanup.submodules" && input.args[0] === "submodule"
                  ? git.execute({
                      ...input,
                      args: [
                        "submodule",
                        "foreach",
                        "--recursive",
                        "--quiet",
                        `printf "%s%070000d\\0" "$toplevel/$sm_path" 0`,
                      ],
                    })
                  : git.execute(input),
            }),
          );
          const report = yield* service.runNow;
          expect(report.entries.find((entry) => entry.path === worktree)).toMatchObject({
            outcome: "kept",
            reason: "Submodule inspection exceeded the limit",
          });
        }),
      ),
  );
});

describe("worktrees kept for local changes", () => {
  const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";
  /** A due worktree with local edits, an install in two folders and a tagged build folder. */
  const installedFixture = Effect.fnUntraced(function* (onWalk?: () => Effect.Effect<unknown>) {
    const fixture = yield* cleanupFixture().pipe(withBigFiles(onWalk));
    const { fs, worktree } = fixture;
    fixture.setThreads([
      shell({
        branch: "feature",
        worktreePath: worktree,
        latestRunId: RunId.make("run-1"),
      }),
    ]);
    yield* fs.writeFileString(
      `${worktree}/.gitignore`,
      "dist/\nnode_modules/\nfixtures/**/\n!fixtures/node_modules/\n.env\ntarget/\ncache/\nlinked\n",
    );
    for (const folder of ["node_modules", "packages/a/node_modules", "target"])
      yield* fs.makeDirectory(`${worktree}/${folder}`, { recursive: true });
    yield* fs.writeFileString(`${worktree}/node_modules/big.bin`, "package\n");
    yield* fs.writeFileString(`${worktree}/packages/a/node_modules/tool.js`, "tool\n");
    yield* fs.writeFileString(`${worktree}/target/CACHEDIR.TAG`, CACHE_TAG);
    yield* fs.writeFileString(`${worktree}/target/big.bin`, "build\n");
    return fixture;
  });
  const present = (fs: FileSystem.FileSystem, root: string, files: ReadonlyArray<string>) =>
    Effect.filter(files, (file) => fs.exists(`${root}/${file}`));

  it.live("keeps installs and caches while a descendant binding is admitted", () =>
    runCleanupTest(
      Effect.gen(function* () {
        const measuring = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const { fs, worktree, service, notices } = yield* installedFixture(() =>
          Deferred.succeed(measuring, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        );
        const files = ["node_modules/big.bin", "target/big.bin"];
        const cleanup = yield* service.runNow.pipe(Effect.forkScoped);
        yield* Deferred.await(measuring);
        const report = yield* withBindingReservation(
          fs,
          yield* Path.Path,
          `${worktree}/packages/a`,
          Deferred.succeed(resume, undefined).pipe(Effect.andThen(Fiber.join(cleanup))),
        ).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)));
        expect(report.bytesFreed).toBe(0);
        expect(notices()).toEqual([]);
        expect(yield* present(fs, worktree, files)).toEqual(files);

        yield* service.runNow;
        expect(yield* present(fs, worktree, files)).toEqual([]);
      }),
    ),
  );

  it.live("frees only ignored installs and tagged caches, once", () =>
    runCleanupTest(
      Effect.gen(function* () {
        let walks = 0;
        const { service, fs, repo, worktree, command, notices, activate } = yield* installedFixture(
          () => Effect.sync(() => walks++),
        );
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-outside-" });
        yield* fs.writeFileString(`${outside}/mine.txt`, "mine\n");
        yield* fs.symlink(outside, `${worktree}/node_modules/linked-package`);
        yield* fs.symlink(outside, `${worktree}/linked`);
        yield* fs.makeDirectory(`${worktree}/dist`);
        yield* fs.makeDirectory(`${worktree}/fixtures/node_modules`, { recursive: true });
        yield* fs.makeDirectory(`${worktree}/cache`);
        yield* command(repo, ["clone", "--no-hardlinks", repo, `${worktree}/cache/clone`]);
        const kept = [
          "tracked.txt",
          "notes.txt",
          ".env",
          "dist/big.bin",
          "fixtures/node_modules/.env",
          "vendor/node_modules/patched.js",
          "cache/CACHEDIR.TAG",
          "cache/big.bin",
          "cache/clone/.git/HEAD",
          "linked/mine.txt",
        ];
        yield* fs.makeDirectory(`${worktree}/vendor/node_modules`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/vendor/node_modules/patched.js`, "theirs\n");
        yield* command(worktree, ["add", "-f", "vendor"]);
        yield* command(worktree, ["commit", "-m", "vendor"]);
        yield* command(worktree, ["rm", "-r", "--cached", "vendor"]);
        for (const file of [...kept.slice(1, 6), "cache/big.bin"])
          yield* fs.writeFileString(`${worktree}/${file}`, "mine\n");
        yield* fs.writeFileString(`${worktree}/cache/CACHEDIR.TAG`, CACHE_TAG);

        const report = yield* service.runNow;

        const freed = ["node_modules", "packages/a/node_modules", "target"];
        expect(yield* present(fs, worktree, freed)).toEqual([]);
        expect(yield* present(fs, worktree, kept)).toEqual(kept);
        const entry = report.entries.find(({ path }) => path === worktree);
        expect(entry).toMatchObject({
          outcome: "kept",
          reason:
            "Has uncommitted changes (3 files). Deleted node_modules and target to free disk space",
          bytes: null,
        });
        expect(entry?.bytesFreed).toBeGreaterThanOrEqual(2 * 64 * 1024 * 1024);
        expect(report.bytesFreed).toBe(entry?.bytesFreed);
        expect(notices()).toEqual([
          { threadId: "thread-1", message: expect.stringContaining("node_modules and target") },
        ]);

        // What stays is remembered: the hourly sweep does not walk it again.
        walks = 0;
        yield* activate(Stream.empty);
        const [repeat] = yield* service.reports.pipe(
          Stream.filter((next) => next?.trigger === "automatic"),
          Stream.take(1),
          Stream.runCollect,
        );
        expect(repeat?.entries.find(({ path }) => path === worktree)).toEqual({
          ...entry,
          reason: "Has uncommitted changes (3 files)",
          bytesFreed: undefined,
        });
        expect(walks).toBe(0);
        expect(notices()).toHaveLength(1);

        // A delete that was cut short is finished, however little is left.
        yield* fs.makeDirectory(`${worktree}/node_modules/.removing-abc123`, { recursive: true });
        yield* fs.writeFileString(`${worktree}/node_modules/.removing-abc123/tool.js`, "tool\n");
        yield* service.runNow;
        expect(yield* present(fs, worktree, ["node_modules", ...kept])).toEqual(kept);
      }),
    ),
  );

  it.live.each([
    ["a terminal opens during the walk", "has uncommitted changes", ["node_modules", "target"]],
    ["every ignored file counts as local", "has uncommitted changes", ["target"]],
    ["the user locks it during the walk", "has uncommitted changes", ["node_modules", "target"]],
    ["a merge starts during the walk", "repository or branch changed", ["node_modules", "target"]],
    [
      "another branch is checked out during the walk",
      "repository or branch changed",
      ["node_modules", "target"],
    ],
    ["a repository appears in it during the walk", "could not delete", ["node_modules", "target"]],
    ["one install folder cannot be emptied", "could not delete", ["node_modules", "target"]],
  ] as const)("when %s, keeps what that protects", ([protection, reason, protectedFolders]) =>
    runCleanupTest(
      Effect.gen(function* () {
        let onWalk: Effect.Effect<unknown> = Effect.void;
        const fixture = yield* installedFixture(() => onWalk);
        const { service, fs, repo, worktree, command } = fixture;
        const readOnly = `${worktree}/packages/a/node_modules`;
        if (protection === "a terminal opens during the walk")
          onWalk = fixture.openTerminal({ cwd: worktree, worktreePath: null });
        else if (protection === "every ignored file counts as local")
          fixture.setPolicy("any-local-files");
        else if (protection === "the user locks it during the walk")
          onWalk = command(repo, ["worktree", "lock", worktree]).pipe(Effect.ignore);
        else if (protection === "a merge starts during the walk") {
          yield* command(repo, ["commit", "--allow-empty", "-m", "main moved"]);
          onWalk = command(worktree, ["merge", "--no-ff", "--no-commit", "main"]).pipe(
            Effect.ignore,
          );
        } else if (protection === "another branch is checked out during the walk")
          onWalk = command(worktree, ["switch", "-c", "other"]).pipe(Effect.ignore);
        else if (protection === "a repository appears in it during the walk")
          onWalk = fs
            .writeFileString(`${worktree}/node_modules/.git`, "gitdir: elsewhere\n")
            .pipe(Effect.ignore);
        else yield* fs.chmod(readOnly, 0o555);

        const report = yield* service.runNow.pipe(
          Effect.ensuring(fs.chmod(readOnly, 0o755).pipe(Effect.ignore)),
        );

        expect(report.entries[0]?.reason.toLowerCase()).toContain(reason);
        const files = ["node_modules/big.bin", "target/big.bin"];
        expect(yield* present(fs, worktree, files)).toEqual(
          protectedFolders.map((folder) => `${folder}/big.bin`),
        );
        expect(fixture.notices()).toHaveLength(protectedFolders.length === 1 ? 1 : 0);
      }),
    ),
  );
});

describe("settled worktree rechecks", () => {
  it.effect.each(["autoResumeLimitedThreads"] as const)(
    "keeps a usage-limited checkout when %s is enabled during measurement",
    (preference) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          fixture.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
          fixture.setThreads([
            shell({
              branch: "feature",
              worktreePath: fixture.worktree,
              status: "failed",
              latestRunId: RunId.make("limited-run"),
              lastErrorClass: "usage_limit",
              usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
            }),
          ]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setSettings({ [preference]: true });
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settings changed since check",
          });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
  it.effect.each([{ settledAt: null }])(
    "keeps a checkout changed during measurement (%j)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture();
          const thread = shell({
            branch: "feature",
            worktreePath: fixture.worktree,
            settledAt: at(0),
          });
          fixture.setSettings({
            storageCleanup: {
              ...DEFAULT_SERVER_SETTINGS.storageCleanup,
              worktreeSettledAfterDays: 0,
            },
          });
          fixture.setThreads([thread]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads([{ ...thread, ...change }]);
          yield* Deferred.succeed(fixture.resume, undefined);
          const report = yield* Fiber.join(run);
          expect(report.entries[0]?.reason).toBe(
            "Thread activity or shared worktree changed since check",
          );
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});
