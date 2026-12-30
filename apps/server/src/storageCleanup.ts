// oxlint-disable effecttsgo/node-builtin-import -- readdir withFileTypes returns Dirents, which Effect's readDirectory does not
import * as NodeFSP from "node:fs/promises";
import {
  CheckpointScopeId,
  trimAsciiWhitespace,
  type ProjectId,
  type ThreadId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ProviderSessionJson,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorTask } from "@t3tools/contracts/orchestrators";
import {
  StorageCleanupReportEntry,
  type ServerSettings,
  type ServerSettingsError,
  type WorktreeCleanupRules,
  type StorageCleanupReport,
} from "@t3tools/contracts/settings";
import { type TaskFolder } from "@t3tools/contracts/workspaceFolders";

import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { usageLimitNoticeResetAt } from "@t3tools/shared/orchestrationV2ThreadError";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "./config.ts";
import { checkoutDelivered } from "./git/checkoutDelivery.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "./project/ManagedProjectFolders.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { continuationStartRetryDelayMs } from "./orchestration-v2/RestartBackgroundNote.ts";
import { deliveryFacts } from "@t3tools/shared/taskStages";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import { providerThreadLogPath } from "./provider/EventNdjsonLogger.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import { threadHasQueuedTurnStart } from "./orchestration-v2/ThreadSettlementService.ts";
import { MAX_OVERDUE_ARM_MS } from "./orchestration-v2/usageLimitRecovery.ts";
import * as WorktreeBranchSync from "./orchestration-v2/WorktreeBranchSync.ts";
import { forkParked } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { isFilesystemRoot, managedWorktreesDirectories } from "./worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "./vcs/GitVcsDriverCore.ts";
import {
  isLinkedWorktree,
  removeFolder,
  withoutFsmonitor,
  linkedAdminDir,
  PAUSED_OPERATION_STATES,
  REMOVAL_MARK,
  removeLinkedWorktree,
  removeWorktreeRebuildableFolders,
  undoStoppedRemoval,
  WORKTREE_REMOVE_TIMEOUT_MS,
} from "./vcs/worktreeRemoval.ts";
import { WORKTREE_CHANGED } from "./vcs/worktreeContentsWorker.ts";
import { isProcessAlive } from "./serverRuntimeState.ts";
import { threadPullRequestsOf } from "./sourceControl/threadPullRequests.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import {
  bindingRequested,
  overlaps,
  withRemovalReservation,
  withWorkspaceLease,
} from "./workspace/workspaceLease.ts";
import { launchMayWrite, launchOutgrown } from "./workspace/launchClaims.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isNetworkPath, isWslSharePath } from "@t3tools/shared/path";
import { SpawnExecutableLookupObserver } from "@t3tools/shared/shell";

export const readWorkspaceHolds = (sql: SqlClient.SqlClient, memberIds: string) =>
  sql<{
    thread_id: ThreadId;
    task: string | null;
    owner: string | null;
    source: "retry" | "run" | "task" | "failed-start";
    source_id: string;
    status: string;
  }>`
    WITH family(id) AS (SELECT value FROM json_each(${memberIds}))
    SELECT thread_id, NULL AS task, NULL AS owner, 'retry' AS source, effect_id AS source_id, status
      FROM orchestration_v2_effect_outbox
      WHERE thread_id IN family AND effect_type = 'provider-runtime.continue'
        AND status IN ('pending', 'running')
    UNION ALL SELECT thread_id, NULL, NULL, 'run', run_id, status
      FROM orchestration_v2_projection_runs
      WHERE thread_id IN family AND status IN ('preparing','queued','starting','running','waiting')
    UNION ALL SELECT r.thread_id, NULL, NULL, 'failed-start', r.run_id, r.status
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id IN family AND r.status = 'failed'
        AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.effect_id = 'effect:restart-continuation:' || r.run_id)
        -- The receipt is pruned after a week. The run its retry started stays.
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs s
          WHERE s.thread_id = r.thread_id AND json_valid(s.payload_json)
            AND json_extract(s.payload_json, '$.restartContinuationOfRunId') = r.run_id)
    UNION ALL SELECT a.thread_id, a.task, t.payload_json, 'task', a.thread_id, 'assigned'
      FROM orchestrator_agents a
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = a.thread_id
      WHERE a.thread_id IN family AND a.task IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);

// Several deleted threads can have used one checkout, and cleanup acts for only one of them. List
// the few that still have work to finish, so the caller resolves only those paths.
const readUnfinishedDeletedOwners = (sql: SqlClient.SqlClient) =>
  sql<{ thread_id: ThreadId; owned_path: string }>`
    SELECT thread_id, owned_path FROM (
      SELECT t.thread_id, CASE WHEN json_valid(t.payload_json)
          THEN json_extract(t.payload_json, '$.worktreePath') END AS owned_path
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NOT NULL
          AND (
            EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
              WHERE e.thread_id = t.thread_id AND e.status NOT IN ('succeeded', 'cancelled'))
            OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id
                AND (r.status IN ('preparing','queued','starting','running','waiting')
                  OR (r.status = 'failed'
                    AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)))
            OR EXISTS (SELECT 1 FROM orchestrator_agents a
              WHERE a.thread_id = t.thread_id AND a.task IS NOT NULL)
          )
    ) WHERE owned_path IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);

const decodeTask = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorTask));
const decodeCleanupThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
const decodeCleanupSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const decodeWorktreeLeftovers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ adminDir: Schema.String, entry: StorageCleanupReportEntry })),
  ),
);
// pnpm 11 writes this file as JSON, older versions as YAML.
const decodePnpmModulesManifest = Schema.decodeUnknownEffect(
  Schema.Struct({
    storeDir: Schema.String,
    virtualStoreDir: Schema.optional(Schema.String),
  }),
);

class PnpmModulesManifestParseError extends Schema.TaggedError<PnpmModulesManifestParseError>()(
  "PnpmModulesManifestParseError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not parse the pnpm modules manifest.";
  }
}

class WorktreeDirectoryReadError extends Schema.TaggedError<WorktreeDirectoryReadError>()(
  "WorktreeDirectoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read a worktree directory.";
  }
}

class ScratchFolderRemovalError extends Schema.TaggedError<ScratchFolderRemovalError>()(
  "ScratchFolderRemovalError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not delete the scratch folder.";
  }
}

const DAY_MS = 86_400_000;
const formatNames = (names: Iterable<string>) => new Intl.ListFormat("en").format(names);
const formatDays = (count: number | null) => (count === 1 ? "1 day" : `${count} days`);
// Give settle scripts time to open terminals that protect the worktree.
const SETTLE_SCRIPT_GRACE_MS = 60_000;
// Worktree creation can precede its thread row, including review-guide checkouts.
const ORPHAN_WORKTREE_GRACE_MS = 60 * 60 * 1_000;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const REPORT_ENTRY_LIMIT = 200;
const NO_INSPECTION_CAPACITY = "worktree inspection capacity is unavailable";
type CleanupLaunchClaim = {
  readonly thread_id: ThreadId;
  readonly launch_key: string;
  readonly bound_path: string;
  readonly checkout: string;
  readonly physical_path: string | null;
  readonly blocking: number;
  readonly failed: number;
  readonly owner_pid: number | null;
  readonly shell_pid: number | null;
};
const UNDELIVERED = "integration into the default branch is unproven";
const UNFINISHED = "has an unfinished merge, rebase, cherry-pick, revert or bisect";
const DRAINING_INSPECTION = "previous worktree inspection is still draining";
const STALLED_INSPECTION = "worktree inspection made no progress for a minute";

// Only fixed stages and counts go into automatic diagnostics, never report text or paths.
const sweepProgress = () => ({
  stage: "settings",
  candidate: 0,
  total: 0,
  holds: {} as Record<string, number>,
  failures: {} as Record<string, number>,
});
const countStage = (counts: Record<string, number>, stage: string) => {
  counts[stage] = (counts[stage] ?? 0) + 1;
};

const WORKTREE_BYTES_ENTRY_LIMIT = 2_000_000;
// Below this the space is not worth a reinstall. Packages that pnpm clones or hard links from its
// store measure near zero, so those installs stay.
const REBUILDABLE_MIN_BYTES = 50 * 1024 * 1024;
// https://bford.info/cachedir/: how Cargo, uv and others mark a folder they can fill again.
const CACHE_TAG_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const CACHE_TAG_MAX_BYTES = 4096n;
const isGitCommandError = Schema.is(GitCommandError);
const errorCode = (error: PlatformError.PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

function cleanupFailureReason(error: { readonly message: string }) {
  return isGitCommandError(error)
    ? `${error.command}: ${error.detail.split(/\r?\n/)[0]}${error.reason ? ` (${error.reason})` : ""}`
    : (error.message.split(/\r?\n/)[0] ?? error.message);
}

function reclaimableFileBytes(stat: FileSystem.File.Info) {
  // Removing a shared hardlink leaves its blocks allocated.
  if (Option.getOrElse(stat.nlink, () => 1n) !== 1n) return 0;
  return Option.match(stat.blocks, {
    onNone: () => Number(stat.size),
    onSome: (blocks) => Number(blocks * 512n),
  });
}

const worktreeCleanupEnabled = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

function anyWorktreePolicy(
  settings: ServerSettings,
  predicate: (rules: WorktreeCleanupRules) => boolean,
): boolean {
  return (
    predicate(resolveWorktreeCleanup(settings, null)) ||
    Object.keys(settings.projectSettingsOverrides).some((projectId) =>
      predicate(resolveWorktreeCleanup(settings, projectId as ProjectId)),
    )
  );
}

function sameProjectWorktreePolicies(left: ServerSettings, right: ServerSettings): boolean {
  return [
    ...new Set([
      ...Object.keys(left.projectSettingsOverrides),
      ...Object.keys(right.projectSettingsOverrides),
    ]),
  ].every((projectId) =>
    Equal.equals(
      left.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
      right.projectSettingsOverrides[projectId as ProjectId]?.worktreeCleanup,
    ),
  );
}

type LimitRecoverySettings = Pick<
  ServerSettings,
  "autoResumeLimitedThreads" | "snoozeLimitedThreads"
>;

export function storageCleanupThreadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return thread.worktreePath !== null && threadIdle(thread, now, settings);
}

function threadIdle(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  return (
    thread.activeRunId === null &&
    (thread.status === "idle" ||
      thread.status === "completed" ||
      thread.status === "interrupted" ||
      thread.status === "failed" ||
      thread.status === "cancelled" ||
      thread.status === "rolled_back") &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
    thread.pendingRuntimeRequest === null &&
    !threadHasQueuedTurnStart(thread, now) &&
    !heldForLimitRecovery(thread, now, settings)
  );
}

// A run held for its usage-limit reset has its work still ahead of it, and a
// fresh worktree would otherwise look unchanged and be removed before it runs.
function heldForLimitRecovery(
  thread: OrchestrationV2ThreadShell,
  now: number,
  settings: LimitRecoverySettings,
): boolean {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled"
  )
    return false;
  const stoppedAtMs = DateTime.toEpochMillis(
    thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
  );
  const recovery = thread.limitRecovery;
  // A refused continuation's armed retry stands in for a missing or expired reset.
  const resetAt = usageLimitNoticeResetAt({
    runId: thread.latestRunId,
    resetAt: thread.usageLimitResetAt,
    stoppedAtMs,
    recovery,
    snoozedUntilMs: thread.snoozedUntil ? DateTime.toEpochMillis(thread.snoozedUntil) : null,
    nowMs: now,
  });
  if (!resetAt) return false;
  const resetMs = Date.parse(resetAt);
  if (recovery?.runId === thread.latestRunId && recovery.resetAt === resetAt)
    // An auto-resume holds until its continuation replaces the failed run.
    return recovery.autoResume || (recovery.snooze === true && resetMs > now);
  // The recovery worker arms this failure on a later tick; hold it until then.
  // Like the worker, skip a reset that had already passed when the run ended
  // or that is too overdue to arm.
  if (!Number.isFinite(resetMs) || resetMs <= stoppedAtMs || now - resetMs > MAX_OVERDUE_ARM_MS)
    return false;
  return settings.autoResumeLimitedThreads || (settings.snoozeLimitedThreads && resetMs > now);
}

/** PR metadata refreshes must not reset the inactivity clock. */
export function storageCleanupActivityAt(thread: OrchestrationV2ThreadShell): number {
  return Math.max(
    ...[
      thread.createdAt,
      thread.latestUserMessageAt,
      thread.latestRunRequestedAt,
      thread.latestRunStartedAt,
      thread.latestRunCompletedAt,
    ].flatMap((value) => (value == null ? [] : [DateTime.toEpochMillis(value)])),
  );
}

/** Only a complete subagent or side chat chain within this worktree shares ownership. */
function worktreeOwner<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(
  threads: ReadonlyArray<T>,
) {
  if (threads.length === 1) return threads[0];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const tops = threads.filter((thread) => !byId.has(thread.lineage.parentThreadId!));
  if (tops.length !== 1) return undefined;
  const owner = tops[0]!;
  for (const thread of threads) {
    let current = thread;
    const seen = new Set<string>();
    while (current.id !== owner.id) {
      if (
        seen.has(current.id) ||
        (current.lineage.relationshipToParent !== "subagent" &&
          current.lineage.sideChat !== true) ||
        current.lineage.rootThreadId !== owner.lineage.rootThreadId
      )
        return undefined;
      seen.add(current.id);
      const parent = byId.get(current.lineage.parentThreadId!);
      if (parent === undefined) return undefined;
      current = parent;
    }
  }
  return owner;
}

function worktreeSettlementChain(
  thread: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: LimitRecoverySettings,
) {
  const chain = [thread];
  let current = thread;
  while (current.settledAt === null) {
    if (
      current.lineage.relationshipToParent !== "subagent" ||
      current.settledOverride === "active" ||
      current.pinnedAt != null
    )
      return [];
    const parent = byId.get(current.lineage.parentThreadId!);
    if (
      parent === undefined ||
      chain.some((member) => member.id === parent.id) ||
      parent.projectId !== thread.projectId ||
      parent.lineage.rootThreadId !== thread.lineage.rootThreadId ||
      !threadIdle(parent, now, settings)
    )
      return [];
    chain.push(parent);
    current = parent;
  }
  return chain;
}

/** Squash/rebase merges require the merged PR to name this exact head commit. */
export function storageCleanupPullRequestMerged(
  pullRequest: Pick<
    GitManager.GitBranchPullRequest,
    "state" | "headRef" | "baseRef" | "headSha"
  > | null,
  worktree: {
    readonly branch: string;
    readonly defaultBranch: string;
    readonly headSha: string;
    readonly integrated: boolean;
    /** T3 checked this pull request out onto the branch, under a fork-safe name. */
    readonly checkedOut?: boolean;
  },
): boolean {
  return (
    pullRequest?.state === "merged" &&
    (worktree.integrated ||
      ((pullRequest.headRef === worktree.branch || worktree.checkedOut === true) &&
        pullRequest.baseRef === worktree.defaultBranch &&
        pullRequest.headSha === worktree.headSha))
  );
}

export class StorageCleanup extends Context.Service<
  StorageCleanup,
  {
    readonly runNow: Effect.Effect<StorageCleanupReport, ServerSettingsError>;
    readonly latestReport: Effect.Effect<StorageCleanupReport | null>;
    readonly reports: Stream.Stream<StorageCleanupReport | null>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/storageCleanup") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* Settings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sql = yield* SqlClient.SqlClient;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const git = { ...driver, execute: yield* withoutFsmonitor(driver.execute) };
  const gitManager = yield* GitManager.GitManager;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const reconcileBranch = yield* WorktreeBranchSync.makeReconcile;
  const terminals = yield* TerminalManager.TerminalManager;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const orphanSizes = new Map<string, number | null>();

  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  // Node's callback realpath lstats every ancestor on each call; on Linux the native one does
  // a single lookup. Other platforms keep the adapter, whose case handling the walk relies on.
  const canonicalDirectory = (target: string) =>
    platform === "linux"
      ? Effect.tryPromise({
          try: () => NodeFSP.realpath(target),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(Effect.catch(() => fs.realPath(target)))
      : fs.realPath(target);
  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  const insideKey = (rootKey: string, targetKey: string) =>
    targetKey.length > rootKey.length &&
    targetKey.startsWith(rootKey) &&
    (rootKey.endsWith(path.sep) || targetKey[rootKey.length] === path.sep);
  const inside = (root: string, target: string) => insideKey(pathKey(root), pathKey(target));
  // libuv reads a decimal integer at startup. Ambiguous sizes could leave no worker
  // for unrelated I/O. Reserve one and let a second walk run on the default pool.
  const configured = (yield* HostProcess.Environment).UV_THREADPOOL_SIZE ?? "4";
  const poolSize = /^[1-9][0-9]{0,3}$/u.test(configured) ? Number(configured) : 0;
  const readBudget = poolSize >= 2 && poolSize <= 1024 ? Math.min(3, poolSize - 1) : 0;
  const inspections = new Map<string, { path: string; slots: number }>();
  const resolving = new Set<string>();
  const boundedPath = Effect.fnUntraced(function* <A>(target: string, read: Effect.Effect<A>) {
    const key = pathKey(target);
    const occupied = [...inspections.values()].reduce((count, scan) => count + scan.slots, 0);
    if (resolving.has(key) || occupied + resolving.size >= readBudget) return null;
    // Cancellation cannot release a native realpath call. Keep the slot until
    // the callback drains. No cleanup continuation is attached to this fiber.
    return yield* Effect.acquireUseRelease(
      Effect.forkDetach(Effect.uninterruptible(read), { startImmediately: true }).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            resolving.add(key);
            fiber.addObserver(() => {
              resolving.delete(key);
            });
          }),
        ),
      ),
      (fiber) =>
        Fiber.join(fiber).pipe(
          Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(null) }),
        ),
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    );
  });
  const draining = (target: string) => {
    const key = pathKey(target);
    return inspections.has(key) || [...inspections.values()].some((scan) => scan.path === key);
  };

  // pnpm imports packages by clone or reflink when its store shares a device
  // with the worktree. Those files have one link but share blocks with the
  // store, so removing them frees almost nothing. A store on another device
  // forces real copies, which still count.
  const sharedPnpmVirtualStore = Effect.fnUntraced(
    function* (root: string, read: typeof Effect.uninterruptible) {
      const nodeModules = path.join(root, "node_modules");
      const text = yield* read(fs.readFileString(path.join(nodeModules, ".modules.yaml")));
      const { parse: parseYaml } = yield* Effect.promise(() => import("yaml"));
      const manifest = yield* decodePnpmModulesManifest(
        yield* Effect.try({
          try: () => parseYaml(text),
          catch: (cause) => new PnpmModulesManifestParseError({ cause }),
        }),
      );
      // An agent can write this manifest, and statting a network path makes
      // Windows sign in to its host with the user's NTLM credentials.
      if (isNetworkPath(manifest.storeDir) || isNetworkPath(manifest.virtualStoreDir ?? "")) {
        return null;
      }
      const virtualStore = path.resolve(nodeModules, manifest.virtualStoreDir ?? ".pnpm");
      const store = yield* read(fs.stat(manifest.storeDir));
      const virtual = yield* read(fs.stat(virtualStore));
      return virtual.type === "Directory" && store.dev === virtual.dev ? virtualStore : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const worktreeSubmodules = Effect.fnUntraced(
    function* (root: string, read: typeof Effect.uninterruptible) {
      if (!(yield* read(fs.exists(path.join(root, ".gitmodules"))))) return [];
      const submodules = yield* git.execute({
        operation: "StorageCleanup.nestedRepositories",
        cwd: root,
        args: [
          "submodule",
          "foreach",
          "--recursive",
          "--quiet",
          'printf "%s\\0" "$toplevel/$sm_path"',
        ],
        maxOutputBytes: 64 * 1024,
      });
      if (submodules.stdoutTruncated || submodules.stderrTruncated) return null;
      return submodules.stdout.split("\0").filter(Boolean);
    },
    Effect.orElseSucceed(() => null),
  );

  const directoryIdentity = (info: FileSystem.File.Info) =>
    info.type === "Directory" && Option.isSome(info.ino) && info.ino.value !== 0n
      ? [info.dev, info.ino.value, Option.getOrNull(info.birthtime)?.getTime()].join(":")
      : null;

  const measureWorktree = Effect.fn("storageCleanup.measureWorktree")(
    function* (
      worktreePath: string,
      inspectRepositories: boolean | "plain-folder" = false,
      /** Relative paths of checkouts inspected and measured on their own; the walk skips them. */
      nestedCheckouts: ReadonlySet<string> = new Set(),
      automatic?: {
        key: string;
        slots: number;
        reads: number;
        progress: ReturnType<typeof sweepProgress>;
      },
      /** Measure only these folders inside the worktree. They must not hold any repository. */
      folders?: ReadonlyArray<string>,
    ) {
      if (!automatic && draining(worktreePath)) return { bytes: null, reason: DRAINING_INSPECTION };
      // Native callbacks can outlive cancellation. Wait for each submitted read before
      // releasing its walk's slots, but allow interruption between reads.
      const read: typeof Effect.uninterruptible = automatic
        ? (io) =>
            Effect.uninterruptible(
              Effect.map(io, (value) => {
                automatic.reads++;
                return value;
              }),
            )
        : (io) => io;
      const root = yield* read(fs.realPath(worktreePath));
      const incomplete = (cause: string) =>
        Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": cause }), {
          bytes: null,
          reason: "worktree could not be fully inspected",
        });
      if (automatic && pathKey(root) !== automatic.key)
        return yield* incomplete("identity_or_registration");
      if (!automatic && draining(root)) return { bytes: null, reason: DRAINING_INSPECTION };
      const identity =
        inspectRepositories === true ? directoryIdentity(yield* read(fs.lstat(root))) : null;
      if (inspectRepositories === true && identity === null)
        return yield* incomplete("identity_or_registration");
      const registered = automatic ? yield* worktreeSubmodules(root, read) : undefined;
      if (registered === null) return yield* incomplete("identity_or_registration");
      if (automatic) {
        if (pathKey(yield* read(fs.realPath(worktreePath))) !== automatic.key)
          return yield* incomplete("identity_or_registration");
        automatic.progress.stage = "inspection";
      }
      const skipped = yield* sharedPnpmVirtualStore(root, read);
      // A plain folder is not a checkout, so a repository at its root counts like one below it.
      const repositories = new Set(inspectRepositories === "plain-folder" ? [] : [pathKey(root)]);
      const ownCheckouts = new Set(
        Array.from(nestedCheckouts, (checkout) => pathKey(path.join(root, checkout))),
      );
      const moduleStores: string[] = [];
      if (inspectRepositories === true) {
        const submodules = registered ?? (yield* worktreeSubmodules(root, read));
        if (submodules === null) return yield* incomplete("registration");
        for (const submodule of submodules) {
          repositories.add(pathKey(path.resolve(submodule)));
          repositories.add(pathKey(path.resolve(submodule, ".git")));
          moduleStores.push(pathKey(path.resolve(submodule, ".git", "modules")));
        }
      }
      // Git status omits ignored repositories, and worktree remove deletes them.
      // Registered submodules have their own recursive safety checks.
      const isNestedRepository = (target: string, names: ReadonlyArray<string>) => {
        const key = pathKey(target);
        if (
          repositories.has(key) ||
          moduleStores.some((store) => key === store || inside(store, key))
        )
          return false;
        const markers = new Set(names.map((name) => name.toLowerCase()));
        return (
          markers.has(".git") ||
          (markers.has("head") && markers.has("objects") && markers.has("refs"))
        );
      };
      // A gitfile whose target is missing holds no repository data. An unreadable one counts.
      // Parsed and joined as Git does: only trailing CR/LF is stripped, and `..` is left to the
      // kernel so a symlinked parent resolves the same way.
      const isDanglingGitfile = Effect.fn("storageCleanup.isDanglingGitfile")(
        function* (directory: string, name: string) {
          const gitPath = path.join(directory, name);
          if ((yield* read(fs.lstat(gitPath))).type !== "File") return false;
          const contents = (yield* read(fs.readFileString(gitPath))).replace(/[\r\n]+$/u, "");
          if (!contents.startsWith("gitdir: ") || contents.length === 8) return false;
          const gitDir = contents.slice(8);
          // Statting a network path makes Windows sign in to its host with the user's credentials.
          if (isNetworkPath(gitDir)) return false;
          return !(yield* read(
            fs.exists(path.isAbsolute(gitDir) ? gitDir : `${directory}/${gitDir}`),
          ));
        },
        Effect.orElseSucceed(() => false),
      );
      // A bare-repository layout committed by the checkout (a test fixture) is its tracked content.
      // Asked from the parent: Git run inside the folder would open it as the repository.
      const isTrackedBareFixture = Effect.fn("storageCleanup.isTrackedBareFixture")(
        function* (directory: string, names: ReadonlyArray<string>) {
          if (inspectRepositories !== true) return false;
          if (names.some((name) => name.toLowerCase() === ".git")) return false;
          const markers = names.filter((name) =>
            ["head", "objects", "refs"].includes(name.toLowerCase()),
          );
          const folder = path.basename(directory);
          const result = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: [
              "--literal-pathspecs",
              "ls-files",
              "-z",
              "--",
              ...markers.map((marker) => `${folder}/${marker}`),
            ],
            maxOutputBytes: 64 * 1024,
          });
          const tracked = result.stdout.split("\0").filter(Boolean);
          // Without exclude rules this lists ignored files too: a local ref or object Git status hides.
          const untracked = yield* git.execute({
            operation: "StorageCleanup.trackedBareFixture",
            cwd: path.dirname(directory),
            args: ["--literal-pathspecs", "ls-files", "-z", "--others", "--", folder],
            maxOutputBytes: 1024,
          });
          if (untracked.stdout.length > 0) return false;
          return markers.every((marker) =>
            tracked.some(
              (file) => file === `${folder}/${marker}` || file.startsWith(`${folder}/${marker}/`),
            ),
          );
        },
        Effect.orElseSucceed(() => false),
      );
      const pending = [...(folders ?? [root])];
      let entries = 1;
      let directories = 1;
      let bytes = 0;
      let bytesExceeded = false;
      const readDirectoriesOnly = (target: string) =>
        Effect.tryPromise({
          try: () => NodeFSP.readdir(target, { withFileTypes: true }),
          catch: (cause) => new WorktreeDirectoryReadError({ cause }),
        }).pipe(
          Effect.map((dirents) => ({
            target,
            bytes: 0,
            names: dirents.map((entry) => entry.name),
            children: dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
            directoriesOnly: true,
            directory: true,
          })),
        );
      // Untraced: this runs once per entry, and a worktree can hold millions.
      const inspect = Effect.fnUntraced(function* (target: string) {
        const empty = {
          target,
          bytes: 0,
          names: [],
          children: [],
          directoriesOnly: false,
          directory: false,
        };
        const inStore = skipped !== null && (target === skipped || inside(skipped, target));
        if (inStore && !inspectRepositories) return empty;
        const stat = yield* read(fs.lstat(target));
        if (stat.type === "SymbolicLink" || (inStore && stat.type !== "Directory")) return empty;
        if (stat.type === "Directory") {
          // Only directories are walked further, so only they need the symlinked-parent check.
          if ((yield* read(canonicalDirectory(target))) !== target) return null;
          if (automatic || (!inStore && !bytesExceeded)) {
            const names = yield* read(fs.readDirectory(target));
            return {
              target,
              bytes: 0,
              names,
              children: names,
              directoriesOnly: false,
              directory: true,
            };
          }
          // Excluded from reclaimed bytes; only walk its directories for nested-repo safety.
          return yield* readDirectoriesOnly(target);
        }
        if (bytesExceeded || stat.type !== "File") return empty;
        return { ...empty, bytes: reclaimableFileBytes(stat) };
      });
      // Inspections that look for nested repositories stop at the first one, so they take eight paths at a time.
      const batchSize = inspectRepositories ? 8 : 128;
      while (pending.length > 0) {
        const targets = pending.splice(-batchSize);
        const inspected: Array<Effect.Success<ReturnType<typeof inspect>>> = [];
        const queue = targets.entries();
        // A few workers share the batch, so one slow path does not idle the rest or fork per path.
        const worker = Effect.gen(function* () {
          for (const [index, target] of queue) inspected[index] = yield* inspect(target);
        });
        yield* Effect.all(
          Array.from({ length: Math.min(automatic?.slots ?? 8, targets.length) }, () => worker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
        for (const result of inspected) {
          if (result === null) return yield* incomplete("symlinked_directory");
          if (inspectRepositories && isNestedRepository(result.target, result.names)) {
            const names = yield* Effect.filter(result.names, (name) =>
              folders === undefined && name.toLowerCase() === ".git"
                ? Effect.map(isDanglingGitfile(result.target, name), (dangling) => !dangling)
                : Effect.succeed(true),
            );
            if (
              isNestedRepository(result.target, names) &&
              !(yield* isTrackedBareFixture(result.target, names))
            ) {
              yield* Effect.annotateCurrentSpan({
                "storage_cleanup.keep_cause": "nested_repository",
                "storage_cleanup.nested_repository": path.relative(root, result.target),
              });
              return { bytes: null, reason: "contains a nested Git repository" };
            }
          }
          let children = result.children;
          if (!bytesExceeded) {
            bytes += result.bytes;
            entries += result.names.length;
            if (entries > WORKTREE_BYTES_ENTRY_LIMIT) {
              bytesExceeded = true;
              if (!inspectRepositories) return { bytes: null, reason: null };
            }
          }
          if (bytesExceeded && automatic) {
            // Never issue native withFileTypes reads outside the automatic read budget.
            if (result.directory && ++directories > WORKTREE_BYTES_ENTRY_LIMIT)
              return yield* incomplete("directory_limit");
          } else if (bytesExceeded) {
            if (!result.directoriesOnly && children.length > 0) {
              children = (yield* readDirectoriesOnly(result.target)).children;
            }
            directories += children.length;
            if (directories > WORKTREE_BYTES_ENTRY_LIMIT)
              return yield* incomplete("directory_limit");
          }
          for (const name of children) {
            const child = path.join(result.target, name);
            if (!inside(root, child)) return yield* incomplete("outside_worktree");
            if (ownCheckouts.size === 0 || !ownCheckouts.has(pathKey(child))) pending.push(child);
          }
        }
      }
      return { bytes: bytesExceeded ? null : bytes, reason: null, identity };
    },
    Effect.catch(() =>
      Effect.as(Effect.annotateCurrentSpan({ "storage_cleanup.keep_cause": "error" }), {
        bytes: null,
        reason: "worktree could not be fully inspected",
      }),
    ),
  );
  // A large healthy checkout can take minutes. Watch for stalled reads without putting a
  // timer on every batch, or racing the lease, final checks or any removal against a clock.
  const inspectAutomaticWorktree = Effect.fnUntraced(function* (
    worktreePath: string,
    key: string,
    progress: ReturnType<typeof sweepProgress>,
  ) {
    let available = readBudget - resolving.size;
    for (const pending of inspections.values()) available -= pending.slots;
    if (available < 1) return { bytes: null, reason: NO_INSPECTION_CAPACITY };
    progress.stage = "submodules";
    const scan = {
      path: pathKey(worktreePath),
      key,
      slots: Math.min(2, available),
      reads: 0,
      progress,
    };
    // Git resolves executables sequentially. Its deadline can interrupt the wait while
    // the last resolver promise is still issuing native reads.
    let lookup: Promise<string | undefined> | undefined;
    const walk = measureWorktree(worktreePath, true, undefined, scan).pipe(
      Effect.provideService(SpawnExecutableLookupObserver, (pending) => {
        lookup = pending;
      }),
    );
    const stalled = Effect.gen(function* () {
      while (true) {
        const before = scan.reads;
        yield* Effect.sleep("1 minute");
        if (scan.reads === before) return { bytes: null, reason: STALLED_INSPECTION };
      }
    });
    // Only this read-only walk may outlive the wait. Request interruption immediately,
    // but keep its reservation until the last outstanding native callback has settled.
    return yield* Effect.acquireUseRelease(
      Effect.forkDetach(walk, { startImmediately: true }).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            inspections.set(key, scan);
            fiber.addObserver(() => {
              const release = () => {
                inspections.delete(key);
              };
              if (!lookup) return release();
              scan.slots = 1;
              void lookup.then(release, release);
            });
          }),
        ),
      ),
      (fiber) => Effect.raceFirst(Fiber.join(fiber), stalled),
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    );
  });

  // For walks under a workspace lease, which provider startup waits on, or repeated under one.
  const measureWorktreeBounded = (...args: Parameters<typeof measureWorktree>) =>
    measureWorktree(...args).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.succeed({ bytes: null, reason: "worktree could not be fully inspected" }),
      }),
    );

  // Large snapshots take seconds; use the reader worker instead of blocking the event loop.
  const readThreads = Effect.fn("StorageCleanup.readThreads")(function* () {
    const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
    const projects = yield* projectStore.listShells();
    return { projects, threads: [...snapshot.threads, ...snapshot.archivedThreads] };
  });

  // A missing path can still name a child of a live checkout through a symlinked
  // parent. Resolve dangling links to their target before peeling missing components.
  const physicalPath = (target: string, links = 0): Effect.Effect<string | null> =>
    isWslSharePath(target)
      ? Effect.succeed(null)
      : fs.realPath(target).pipe(
          Effect.catchReason("PlatformError", "NotFound", () =>
            fs.lstat(target).pipe(
              Effect.flatMap((stat) =>
                stat.type !== "SymbolicLink" || links >= 32
                  ? Effect.succeed(null)
                  : fs
                      .readLink(target)
                      .pipe(
                        Effect.flatMap((link) =>
                          physicalPath(path.resolve(path.dirname(target), link), links + 1),
                        ),
                      ),
              ),
              Effect.catchReason("PlatformError", "NotFound", () => {
                const parent = path.dirname(target);
                return parent === target
                  ? Effect.succeed(null)
                  : physicalPath(parent, links).pipe(
                      Effect.map((root) =>
                        root === null ? null : path.join(root, path.basename(target)),
                      ),
                    );
              }),
            ),
          ),
          Effect.orElseSucceed(() => null),
        );

  const reportOrphanWorktrees = Effect.fn("StorageCleanup.reportOrphanWorktrees")(function* (
    roots: ReadonlyArray<string>,
    projects: ReadonlyArray<{ readonly workspaceRoot: string }>,
    entries: StorageCleanupReportEntry[],
    scratchRoot: string | null,
    trigger: StorageCleanupReport["trigger"],
  ) {
    // Matches orchestration_v2_projection_threads_worktree_path_idx (migration 089).
    const rows = yield* sql<{ worktreePath: string }>`
      SELECT DISTINCT
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
          AS "worktreePath"
      FROM orchestration_v2_projection_threads
      WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly);
    const referenced = new Set<string>();
    for (const row of rows) {
      const resolved = path.resolve(row.worktreePath);
      referenced.add(pathKey(resolved));
      if (isWslSharePath(row.worktreePath)) continue;
      const physical = yield* boundedPath(
        resolved,
        fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
      // Its folder may be one of these under another name, so none can be called unused.
      if (physical === null)
        return yield* Effect.logWarning(
          "storage cleanup did not look for unused worktrees: a thread's folder could not be resolved",
          { path: resolved },
        );
      referenced.add(pathKey(physical));
    }
    const referencedAncestors = new Set<string>();
    const scannedRoots = scratchRoot === null ? roots : [...roots, scratchRoot];
    for (let ancestor of referenced) {
      while (scannedRoots.some((root) => inside(root, ancestor))) {
        ancestor = pathKey(path.dirname(ancestor));
        referencedAncestors.add(ancestor);
      }
    }
    const resolvedProjects = yield* Effect.forEach(
      yield* Effect.filter(
        projects.filter((project) => !isWslSharePath(project.workspaceRoot)),
        (project) =>
          fs.exists(path.resolve(project.workspaceRoot)).pipe(Effect.orElseSucceed(() => true)),
      ),
      (project) => {
        const resolved = path.resolve(project.workspaceRoot);
        return fs.realPath(resolved).pipe(
          Effect.orElseSucceed(() => resolved),
          Effect.map((realPath) => ({ resolved, realPath })),
        );
      },
    );
    const projectRoots = resolvedProjects.flatMap(({ resolved, realPath }) => [resolved, realPath]);
    const inProject = (target: string, managedRoot: string) =>
      projectRoots.some(
        (root) =>
          !inside(root, managedRoot) && (pathKey(root) === pathKey(target) || inside(root, target)),
      );
    // The scratch root is itself a project, so its folders skip the project check.
    const directories = Effect.fnUntraced(function* (parent: string, managedRoot: string | null) {
      const skipped = (target: string) => managedRoot !== null && inProject(target, managedRoot);
      if (skipped(parent)) return [];
      const result: string[] = [];
      for (const { name, type } of yield* fs
        .readDirectoryEntries(parent)
        .pipe(Effect.orElseSucceed(() => []))) {
        if (type !== "Directory" && type !== "Unknown") continue;
        const target = path.join(parent, name);
        if (!inside(parent, target) || skipped(target)) continue;
        const directory = yield* Effect.gen(function* () {
          if (pathKey(yield* fs.realPath(target)) !== pathKey(target)) return false;
          return (yield* fs.stat(target)).type === "Directory";
        }).pipe(Effect.orElseSucceed(() => false));
        if (directory) result.push(target);
      }
      return result;
    });
    const now = yield* Clock.currentTimeMillis;
    const reported = new Map<string, { path: string; reason: string }>();
    const report = Effect.fnUntraced(
      function* (worktreePath: string, scratch = false) {
        const key = pathKey(worktreePath);
        if (
          reported.has(key) ||
          referenced.has(key) ||
          referencedAncestors.has(key) ||
          projectRoots.some((root) => pathKey(root) === key || inside(worktreePath, root))
        )
          return;
        const modified = Option.getOrNull((yield* fs.stat(worktreePath)).mtime);
        if (modified !== null && modified.getTime() > now - ORPHAN_WORKTREE_GRACE_MS) return;
        const gitPath = path.join(worktreePath, ".git");
        const linked = (yield* fs.exists(gitPath)) && (yield* isLinkedWorktree(worktreePath));
        reported.set(key, {
          path: worktreePath,
          reason: linked
            ? "No thread uses this worktree"
            : scratch
              ? "No thread uses this folder"
              : "No thread uses this folder, and it isn't a git worktree",
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    // Git runs with safe.bareRepository=explicit, so a project without a `.git` entry at its
    // root or any ancestor cannot list worktrees and only records not_a_repository failures.
    const gitRepositoryRoot = Effect.fnUntraced(function* (root: string) {
      let current = path.resolve(root);
      while (true) {
        if (yield* fs.exists(path.join(current, ".git")).pipe(Effect.orElseSucceed(() => false))) {
          return current;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    });
    // Linked worktrees can sit deeper inside a plain folder, like <repository>/replay/<n>. Ask
    // the projects' Git for them rather than walking folders that may hold large non-git trees.
    const steps: Array<
      { readonly target: string } | { readonly folder: string; readonly managedRoot: string }
    > = [];
    const plainFolders: string[] = [];
    for (const root of roots) {
      // Worktrees can be <root>/<repository>/<branch> or explicitly <root>/<name>.
      for (const projectDirectory of yield* directories(root, root)) {
        yield* Effect.gen(function* () {
          if (referenced.has(pathKey(projectDirectory))) return;
          const gitPath = path.join(projectDirectory, ".git");
          if (yield* fs.exists(gitPath)) {
            if (yield* isLinkedWorktree(projectDirectory)) steps.push({ target: projectDirectory });
            return;
          }
          for (const folder of yield* directories(projectDirectory, root)) {
            if (yield* fs.exists(path.join(folder, ".git"))) {
              steps.push({ target: folder });
              continue;
            }
            plainFolders.push(folder);
            steps.push({ folder, managedRoot: root });
          }
        }).pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    // Only registrations inside a plain folder can matter, so Git probes just those.
    let registered: ReadonlyArray<string> = [];
    if (plainFolders.length > 0) {
      const gitRoots = new Map<string, string>();
      for (const { realPath } of resolvedProjects) {
        const gitRoot = yield* gitRepositoryRoot(realPath);
        if (gitRoot === null) continue;
        const key = pathKey(gitRoot);
        if (!gitRoots.has(key)) gitRoots.set(key, realPath);
      }
      const inPlainFolder = (worktree: string) =>
        plainFolders.some((folder) => inside(folder, worktree));
      registered = (yield* Effect.forEach(gitRoots.values(), (root) =>
        git.listWorktreePaths(root, inPlainFolder).pipe(Effect.orElseSucceed((): string[] => [])),
      )).flat();
    }
    for (const step of steps) {
      if ("target" in step) {
        yield* report(step.target);
        continue;
      }
      // Locked registrations outlive their directory, whose path may since hold something else.
      const nested = yield* Effect.filter(
        registered.filter(
          (worktree) => inside(step.folder, worktree) && !inProject(worktree, step.managedRoot),
        ),
        (worktree) =>
          Effect.gen(function* () {
            if (pathKey(yield* fs.realPath(worktree)) !== pathKey(worktree)) return false;
            return yield* isLinkedWorktree(worktree);
          }).pipe(Effect.orElseSucceed(() => false)),
      );
      for (const target of nested.length > 0 ? nested : [step.folder]) yield* report(target);
    }
    if (scratchRoot !== null)
      for (const folder of yield* directories(scratchRoot, null)) yield* report(folder, true);

    // Discovery runs git probes, so the measurement budget starts after it.
    const measurementDeadline = (yield* Clock.currentTimeMillis) + 30_000;
    // Give the first new folder a full walk so every sweep can make progress.
    let firstMeasurement = true;
    const refresh = trigger === "manual" ? [...orphanSizes] : [];
    for (const [key, { path }] of reported) {
      if (orphanSizes.has(key)) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (!firstMeasurement && remaining <= 0) break;
      const measured = yield* firstMeasurement
        ? measureWorktreeBounded(path).pipe(Effect.asSome)
        : measureWorktree(path).pipe(Effect.timeoutOption(remaining));
      firstMeasurement = false;
      if (Option.isSome(measured)) orphanSizes.set(key, measured.value.bytes);
    }
    for (const [key, bytes] of refresh) {
      const orphan = reported.get(key);
      if (orphan === undefined || bytes === null) continue;
      const remaining = measurementDeadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const measured = yield* measureWorktree(orphan.path).pipe(Effect.timeoutOption(remaining));
      // A slow or failed refresh moves to the end too, so it cannot starve the next orphan.
      orphanSizes.delete(key);
      orphanSizes.set(key, Option.getOrUndefined(measured)?.bytes ?? bytes);
    }
    for (const [key, orphan] of reported) {
      entries.push({
        ...orphan,
        kind: "worktree",
        outcome: "kept",
        projectPath: null,
        threadId: null,
        threadTitle: null,
        bytes: orphanSizes.get(key) ?? null,
        files: null,
      });
    }
    for (const key of orphanSizes.keys()) {
      if (!reported.has(key)) orphanSizes.delete(key);
    }
  });

  // Reftable repositories store a single stopped pick or revert as a ref, with no file.
  const pausedOperationRef = Effect.fn("StorageCleanup.pausedOperationRef")(function* (
    cwd: string,
    repositoryArgs: ReadonlyArray<string> = [],
  ) {
    for (const ref of ["CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
      const result = yield* git.execute({
        operation: "StorageCleanup.pausedOperationRef",
        cwd,
        args: [...repositoryArgs, "show-ref", "--exists", ref],
        allowNonZeroExit: true,
      });
      // Exit code 2 means the ref is missing. Keep the worktree on any other failure.
      if (result.exitCode !== 2) return true;
    }
    return false;
  });

  // Use two small Git reads: statusDetailsLocal also diffs and counts for every worktree.
  // Task-folder checkouts pass undefined to accept any branch: no thread branch follows them,
  // and removal keeps branches. "detached" is a detached HEAD on no branch, which only a merged
  // pull request can hold: `mergedHead` is the commit one was found to hold.
  const branchChanged = Effect.fn("StorageCleanup.branchChanged")(function* (
    cwd: string,
    branch: string | null | undefined,
    mergedHead?: string,
  ) {
    const failure = (detail: string) =>
      new GitCommandError({
        operation: "StorageCleanup.branchChanged",
        command: "git",
        cwd,
        detail,
      });
    // Return null for missing/non-repository cwd; force untranslated git diagnostics for matching.
    const read = Effect.fnUntraced(function* (args: string[], allowedExitCode?: number) {
      const result = yield* git
        .execute({
          operation: "StorageCleanup.branchChanged",
          cwd,
          args,
          env: { LC_ALL: "C" },
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(fs.exists(cwd), (exists) =>
              exists ? Effect.fail(error) : Effect.succeed(null),
            ),
          ),
        );
      if (result === null) return null;
      if (result.exitCode === 0 || result.exitCode === allowedExitCode) return result;
      if (isNonRepositoryGitStderr(result.stderr)) return null;
      return yield* failure(
        result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      );
    });
    const paths = yield* read([
      "rev-parse",
      "--git-path",
      "index",
      "--git-path",
      "reftable",
      ...PAUSED_OPERATION_STATES.flatMap((name) => ["--git-path", name]),
    ]);
    if (paths === null) return true;
    const [index, reftable, ...states] = paths.stdout.trimEnd().split(/\r?\n/);
    if (!index || !reftable || states.length !== PAUSED_OPERATION_STATES.length) return true;
    if (yield* fs.exists(`${path.resolve(cwd, index)}.lock`))
      return yield* failure(
        "Git index is locked. Status will resume when the index lock is removed.",
      );
    for (const state of states) {
      if (yield* fs.exists(path.resolve(cwd, state))) return "unfinished";
    }
    if ((yield* fs.exists(path.resolve(cwd, reftable))) && (yield* pausedOperationRef(cwd)))
      return true;
    // Detached HEAD exits 1; full refs avoid shortening when a tag shares the branch name.
    const head = yield* read(["symbolic-ref", "--quiet", "HEAD"], 1);
    if (head === null) return true;
    // Removal keeps branches but drops a detached HEAD, so only commits held elsewhere are safe.
    if (head.exitCode !== 0) {
      const unreachable = yield* read([
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--branches",
        "--remotes",
      ]);
      if (unreachable === null) return true;
      // The first commit listed is HEAD itself: a reachable HEAD has no unreachable ancestor.
      const detachedHead = unreachable.stdout.trim();
      return detachedHead !== "" && detachedHead !== mergedHead && "detached";
    }
    const ref = trimAsciiWhitespace(head.stdout);
    // A deleted branch ref leaves HEAD unborn: nothing can resolve its commit.
    const born = yield* read(["rev-parse", "--verify", "--quiet", ref], 1);
    if (born === null) return true;
    if (born.exitCode !== 0) return "unborn";
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
    return branch !== undefined && name !== branch;
  });

  // A linked worktree's HEAD log and per-worktree refs go with it. The main worktree's and the
  // branches' logs stay, so amended and rebased-away commits of a branch need nothing here.
  const privateCommitsReason = Effect.fn("StorageCleanup.privateCommitsReason")(function* (
    cwd: string,
  ) {
    const read = Effect.fnUntraced(function* (args: ReadonlyArray<string>, stdin?: string) {
      const result = yield* git.execute({
        operation: "StorageCleanup.privateCommits",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 16 * 1024 * 1024,
        appendTruncationMarker: true,
      });
      return result.stdoutTruncated ? null : result.stdout.trim();
    });
    const head = yield* read(["rev-parse", "HEAD"]);
    const commonDir = yield* read(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const log = yield* read(["log", "--walk-reflogs", "--format=%H", "HEAD", "--"]);
    const refs = yield* read([
      "for-each-ref",
      "--format=%(objecttype) %(objectname)",
      "refs/worktree",
      "refs/bisect",
      "refs/rewritten",
    ]);
    if (!head || !commonDir || log === null || refs === null)
      return "worktree history could not be verified";
    const candidates = new Set(log.split("\n"));
    for (const ref of refs.split("\n").filter(Boolean)) {
      const [type, id] = ref.split(" ");
      if (type !== "commit" || !id) return "has refs that exist only in this worktree";
      candidates.add(id);
    }
    candidates.delete(head);
    candidates.delete("");
    if (candidates.size === 0) return null;
    const lost = yield* read(
      [
        `--git-dir=${commonDir}`,
        "rev-list",
        "--max-count=1",
        "--stdin",
        // From the common directory this leaves out every linked worktree's own log and refs.
        "--single-worktree",
        "--not",
        head,
        // Checkpoint refs are pruned on their own schedule, so they keep nothing for good.
        "--exclude=refs/t3/*",
        "--all",
        "--reflog",
      ],
      [...candidates, ""].join("\n"),
    );
    if (lost === null) return "worktree history could not be verified";
    return lost === ""
      ? null
      : `has commits that only this worktree's history keeps (${lost.slice(0, 10)})`;
  });

  // Nothing watches an idle worktree, so its threads still record the branch it left.
  // Record the checked-out one so the next sweep can apply the rules to it.
  const followBranch = Effect.fn("StorageCleanup.followBranch")(
    function* (worktreePath: string) {
      const cwd = yield* fs.realPath(worktreePath);
      yield* reconcileBranch({ cwd, refName: yield* gitWorkflow.currentBranch(cwd) });
    },
    (effect, worktreePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to reconcile worktree branch", { cwd: worktreePath, cause }),
        ),
      ),
  );

  // The removal worker refuses anything in the folder that changed after this was made, so no
  // file written during an inspection, or after it, can go with the folder.
  const inspectionMarker = (root: string) =>
    Effect.acquireRelease(
      fs.makeTempDirectory({
        directory: path.dirname(root),
        prefix: `${path.basename(root)}.inspecting-`,
      }),
      (marker) => fs.remove(marker, { recursive: true, force: true }).pipe(Effect.ignore),
    );

  type Gitlink = { readonly repository: string; readonly file: string; readonly id: string };

  // Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
  const hiddenTrackedChange = Effect.fn("StorageCleanup.hiddenTrackedChange")(function* (
    cwd: string,
    gitlinks?: Gitlink[],
  ) {
    const inspect = (args: string[], stdin?: string) =>
      git.execute({
        operation: "StorageCleanup.hiddenTrackedChanges",
        cwd,
        args,
        ...(stdin === undefined ? {} : { stdin }),
        maxOutputBytes: 1024 * 1024,
      });
    const sparse = yield* inspect([
      "config",
      "--type=bool",
      "--default=false",
      "core.sparseCheckout",
    ]);
    // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
    const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
    const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> =
      [];
    let overflow: string | null = null;
    const listing = yield* git.execute({
      operation: "StorageCleanup.hiddenTrackedChanges",
      cwd,
      args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
      keepLineCallbacksAfterTruncation: true,
      progress: {
        onStdoutLine: (line) =>
          Effect.sync(() => {
            const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
            if (match === null || !match[4] || !/^[A-Za-z]$/.test(match[1]!)) {
              overflow = "malformed index listing";
              return;
            }
            if (match[2] === "160000") {
              if (!gitlinks) return;
              const file = match[4]!;
              if (gitlinks.length >= 10_000) overflow = "submodule inspection exceeded the limit";
              else
                gitlinks.push({
                  repository: cwd,
                  id: match[3]!,
                  file: file.startsWith('"') ? unquoteGitPatchPath(file) : file,
                });
              return;
            }
            if (!hiddenTag.test(match[1]!)) return;
            if (flagged.length < 10_000)
              flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
            else overflow = "hidden tracked files exceed the inspection limit";
          }),
      },
    });
    if (listing.stderr || listing.stderrTruncated) return "incomplete index listing";
    if (overflow !== null) return overflow;
    const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
    // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
    // decode to text that is not the path on disk.
    const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
    if (unreadable !== undefined) return reason(unreadable.file);
    const onDisk = yield* Effect.forEach(
      flagged,
      (entry) => {
        const file = path.join(cwd, entry.file);
        return fs.readLink(file).pipe(
          Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
          Effect.catchIf(
            (error) => errorCode(error) === "EINVAL",
            () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
          ),
          Effect.catchIf(
            (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
            () => Effect.succeed(null),
          ),
        );
      },
      { concurrency: 16 },
    );
    const files: Array<{ readonly id: string; readonly file: string }> = [];
    // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
    const linkFiles: typeof files = [];
    for (const entry of onDisk) {
      if (entry === null) continue;
      if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
      else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
      // Hashing a link's path would hash the file it points to.
      else if (
        (yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id
      )
        return reason(entry.file);
    }
    const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
      entries.length === 0
        ? Effect.succeed([])
        : inspect(
            ["hash-object", ...flags, "--stdin-paths"],
            entries.map(({ file }) => `${file}\n`).join(""),
          ).pipe(Effect.map((result) => result.stdout.split("\n")));
    const worktreeIds = yield* hashPaths(files, []);
    const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
    const changed =
      files.find(({ id }, i) => worktreeIds[i] !== id) ??
      linkFiles.find(({ id }, i) => linkIds[i] !== id);
    return changed === undefined ? null : reason(changed.file);
  });

  // A worktree can outlive its project moving to another clone. Git removes a
  // worktree through the repository that registered it, not through the
  // project's current checkout, so resolve the owning repository first.
  const worktreeRepository = Effect.fn("StorageCleanup.worktreeRepository")(function* (
    worktreePath: string,
  ) {
    const commonDir = yield* git.execute({
      operation: "StorageCleanup.worktreeRepository",
      cwd: worktreePath,
      args: ["rev-parse", "--git-common-dir"],
    });
    const resolved = path.resolve(worktreePath, commonDir.stdout.trim());
    return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
  });

  // Vite's dependency optimizer writes this constant marker. Directory names alone cannot
  // distinguish generated files from edits, credentials or local databases.
  const viteMarker = '{\n  "type": "module"\n}\n';
  const rebuildableIgnoredFile = Effect.fnUntraced(
    function* (cwd: string, entry: string, prefix: string) {
      const relative = prefix + entry;
      if (
        !/(?:^|\/)\.vite\/deps\/package\.json$/.test(relative) ||
        /(?:^|\/)(?:\.data|vendor|CSQLCipher|\.env[^/]*|\.ssh|\.aws|\.config|credentials?|secrets?|settings)(?:\/|$)/i.test(
          relative,
        ) ||
        entry.includes("\uFFFD")
      )
        return false;
      const root = yield* fs.realPath(cwd);
      const target = path.resolve(root, entry);
      if (!inside(root, target) || (yield* fs.realPath(target)) !== target) return false;
      const info = yield* fs.stat(target);
      return (
        info.type === "File" &&
        Number(info.size) === viteMarker.length &&
        (yield* fs.readFileString(target)) === viteMarker
      );
    },
    Effect.orElseSucceed(() => false),
  );

  type FileRules = WorktreeCleanupRules & { readonly keepSubmodules?: boolean };

  const localChangesReason = Effect.fn("StorageCleanup.localChangesReason")(function* (
    cwd: string,
    _rules: WorktreeCleanupRules,
    /** Paths of checkouts inspected on their own; a gitlink there may differ only on disk. */
    nestedCheckouts: ReadonlySet<string> = new Set(),
    /** Reuse the streamed index listing when submodule inspection follows. */
    gitlinks?: Gitlink[],
    prefix = "",
  ) {
    const status = yield* git.execute({
      operation: "StorageCleanup.localChanges",
      cwd,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--ignore-submodules=none",
        "--untracked-files=normal",
      ],
      maxOutputBytes: 64 * 1024,
      appendTruncationMarker: true,
    });
    if (status.stderr || status.stderrTruncated) return "git status reported a warning";
    if (status.stdoutTruncated) return "local changes exceed the inspection limit";
    const records = status.stdout.split("\0").filter(Boolean);
    let count = 0;
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!;
      if (record[0] === " " && nestedCheckouts.has(record.slice(3))) continue;
      count++;
      if (/^[RC]|^.[RC]/.test(record)) i++;
    }
    if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
    const hidden = yield* hiddenTrackedChange(cwd, gitlinks);
    if (hidden !== null) return hidden;

    const file = yield* Effect.scoped(
      Effect.gen(function* () {
        const found = yield* Deferred.make<string | null, GitCommandError>();
        const fiber = yield* git
          .execute({
            operation: "StorageCleanup.ignoredFiles",
            cwd,
            args: [
              "-c",
              "core.quotePath=false",
              "ls-files",
              "--others",
              "--ignored",
              "--exclude-standard",
            ],
            maxOutputBytes: 64 * 1024,
            appendTruncationMarker: true,
            keepLineCallbacksAfterTruncation: true,
            progress: {
              onStdoutLine: (line) => {
                const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
                if (
                  entry === "" ||
                  (entry.endsWith("/") && nestedCheckouts.has(entry.slice(0, -1)))
                )
                  return Effect.void;
                return rebuildableIgnoredFile(cwd, entry, prefix).pipe(
                  Effect.flatMap((verified) =>
                    verified
                      ? Effect.void
                      : Deferred.succeed(found, prefix + entry).pipe(Effect.asVoid),
                  ),
                );
              },
            },
          })
          .pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Deferred.succeed(
                    found,
                    exit.value.stderr || exit.value.stderrTruncated ? "incomplete listing" : null,
                  )
                : Deferred.failCause(found, exit.cause),
            ),
            Effect.forkScoped,
          );
        const firstIgnored = yield* Deferred.await(found).pipe(
          Effect.orElseSucceed(() => "listing failed"),
        );
        yield* Fiber.interrupt(fiber);
        return firstIgnored;
      }),
    );
    return file === null ? null : `has ignored files (${file})`;
  });

  // Ignored `node_modules`, and ignored folders their own tool tagged as a cache. Any other may be
  // handmade. Git lists only folders that track nothing, never a symlink or a repository. HEAD
  // counts as tracked too: after `git rm --cached`, an edit to the file exists only on disk.
  // Folders are grouped by what has to go together.
  const rebuildableFolders = Effect.fn("StorageCleanup.rebuildableFolders")(function* (
    root: string,
    rules: WorktreeCleanupRules,
  ) {
    // Bound to this folder, so `core.worktree` can't make Git answer for another one.
    const env = { GIT_DIR: path.join(root, ".git"), GIT_WORK_TREE: root };
    const ignored = yield* git.execute({
      operation: "StorageCleanup.rebuildableFolders",
      cwd: root,
      args: [
        "-c",
        "core.quotePath=true",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "--with-tree=HEAD",
      ],
      env,
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (ignored.stdoutTruncated) return [];
    // By the path Git is asked about below.
    const packages = new Map<string, string>();
    const caches = new Map<string, string>();
    for (const line of ignored.stdout.split("\n")) {
      const entry = line.startsWith('"') ? unquoteGitPatchPath(line) : line;
      // A name that is not valid UTF-8 decodes to text that is not the path on disk.
      if (!entry.endsWith("/") || entry.includes("\uFFFD")) continue;
      const name = entry.slice(0, -1);
      const folder = path.join(root, name);
      // Windows Git lists a junction as a folder, and its target can be anywhere.
      const real = yield* canonicalDirectory(folder).pipe(Effect.orElseSucceed(() => null));
      if (real !== folder) continue;
      if (path.basename(folder) === "node_modules") {
        packages.set(name, folder);
        continue;
      }
      // This rule promises to keep every ignored file outside node_modules.
      if (rules.worktreeKeepWhen === "any-local-files") continue;
      const tagged = yield* Effect.gen(function* () {
        const tag = path.join(folder, "CACHEDIR.TAG");
        const { type, size } = yield* fs.lstat(tag);
        if (type !== "File" || size > CACHE_TAG_MAX_BYTES) return false;
        const start = (yield* fs.readFile(tag)).subarray(0, CACHE_TAG_SIGNATURE.length);
        return Buffer.from(start).toString("latin1") === CACHE_TAG_SIGNATURE;
      }).pipe(Effect.orElseSucceed(() => false));
      if (tagged) caches.set(name, folder);
    }
    const found = [...packages.keys(), ...caches.keys()];
    if (found.length === 0) return [];
    // Git also lists a folder its rules keep when everything inside happens to be ignored, such as
    // a lone .env. Only a rule for the folder itself says that all of it can go.
    const checked = yield* git.execute({
      operation: "StorageCleanup.ignoredFolders",
      cwd: root,
      args: ["check-ignore", "-z", "--stdin"],
      env,
      stdin: found.map((name) => `${name}\0`).join(""),
      allowNonZeroExit: true,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    const names = checked.stdout.split("\0");
    const installed = names.flatMap((name) => packages.get(name) ?? []);
    const cached = names.flatMap((name) => (caches.has(name) ? [[caches.get(name)!]] : []));
    return installed.length === 0 ? cached : [installed, ...cached];
  });

  // A delete that was cut short left its rest here (see `removeRebuildableFolders`).
  const holdsCutDelete = (folder: string) =>
    fs.readDirectory(folder).pipe(
      Effect.map((names) => names.some((name) => name.startsWith(".removing-"))),
      Effect.orElseSucceed(() => true),
    );
  // Remembers folders that had to stay, so the hourly sweep does not walk them again until the
  // thread is used. A manual run always looks.
  const keptRebuildable = new Map<string, string>();
  /** The rebuildable folders worth deleting, and the space they free as far as it was measured. */
  const measureRebuildable = Effect.fn("StorageCleanup.measureRebuildable")(function* (
    root: string,
    rules: WorktreeCleanupRules,
    activityAt: number,
    trigger: StorageCleanupReport["trigger"],
  ) {
    const chosen = { folders: new Array<string>(), bytes: 0 };
    for (const group of yield* rebuildableFolders(root, rules)) {
      const modified = yield* Effect.forEach(group, (folder) =>
        Effect.map(
          fs.stat(folder),
          ({ mtime }) => `${folder}:${Option.getOrNull(mtime)?.getTime()}`,
        ),
      );
      const fingerprint = [activityAt, ...modified].join("\0");
      if (trigger === "automatic" && keptRebuildable.get(group[0]!) === fingerprint) continue;
      const { bytes, reason } = yield* measureWorktree(
        root,
        "plain-folder",
        undefined,
        undefined,
        group,
      );
      const worthIt =
        bytes === null ||
        bytes >= REBUILDABLE_MIN_BYTES ||
        (yield* Effect.filter(group, holdsCutDelete)).length > 0;
      if (!worthIt || reason !== null) {
        keptRebuildable.set(group[0]!, fingerprint);
        continue;
      }
      chosen.folders.push(...group);
      chosen.bytes += bytes ?? 0;
    }
    return chosen;
  });

  // The only trace in the thread of why its packages are gone: setup runs again for a recreated
  // worktree, but not here, where it could overwrite the local files the worktree was kept for.
  const noteFreed = Effect.fn("StorageCleanup.noteFreed")(
    function* (thread: OrchestrationV2ThreadShell, names: Iterable<string>) {
      const runId = thread.latestRunId;
      if (runId === null) return;
      const threadId = thread.id;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "storage-cleanup" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Worktree cleaned up",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "info",
              message: `Cleanup deleted ${formatNames(names)} to save space. Reinstall or rebuild to continue. Your local changes were kept.`,
            },
          },
        ],
      });
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not note deleted packages in the thread", { error }),
    ),
  );

  // Git removes a worktree whose nested checkout's gitlink is gone only with force. Force only
  // then: status cannot see files inside any other gitlink directory.
  const nestedGitlinksOnly = Effect.fn("StorageCleanup.nestedGitlinksOnly")(function* (
    cwd: string,
    nestedCheckouts: ReadonlySet<string>,
  ) {
    if (nestedCheckouts.size === 0) return false;
    const index = yield* git.execute({
      operation: "StorageCleanup.nestedGitlinks",
      cwd,
      args: ["ls-files", "--stage", "-z"],
      maxOutputBytes: 16 * 1024 * 1024,
      appendTruncationMarker: true,
    });
    if (index.stdoutTruncated || index.stderrTruncated) return false;
    let nested = false;
    for (const entry of index.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const file = entry.slice(entry.indexOf("\t") + 1);
      if (nestedCheckouts.has(file)) nested = true;
      else if (yield* fs.exists(path.join(cwd, file))) return false;
    }
    return nested;
  });

  const emptyGitlinks = Effect.fnUntraced(function* (root: string, unchecked: string[]) {
    let inspected = unchecked.length;
    while (unchecked.length > 0) {
      if (inspected > 10_000) return "submodule inspection exceeded the limit";
      const target = unchecked.pop()!;
      if (
        (yield* fs.realPath(target)) !== path.resolve(target) ||
        (yield* fs.stat(target)).type !== "Directory"
      )
        return `submodule has local files (${path.relative(root, target)})`;
      const names = yield* fs.readDirectory(target);
      inspected += names.length;
      for (const name of names) unchecked.push(path.join(target, name));
    }
    return null;
  });

  const submoduleRemoval = Effect.fn("StorageCleanup.submoduleRemoval")(
    function* (
      cwd: string,
      rules: FileRules,
      inspectedTasks?: ReadonlySet<string>,
      deferFiles = false,
      taskPrefix = "",
    ) {
      const inspect = (args: string[], maxOutputBytes = 64 * 1024) =>
        git.execute({
          operation: "StorageCleanup.submodules",
          cwd,
          args,
          maxOutputBytes,
          appendTruncationMarker: true,
        });
      const admin = yield* inspect(["rev-parse", "--absolute-git-dir"]);
      if (admin.stdoutTruncated || admin.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const modules = path.join(admin.stdout.replace(/\n$/, ""), "modules");
      const metadata = (directory: string) =>
        fs
          .lstat(directory)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      const stored = (yield* metadata(modules)) !== null;
      const registered = stored || (yield* fs.exists(path.join(cwd, ".gitmodules")));
      const populated = registered
        ? yield* inspect([
            "submodule",
            "foreach",
            "--recursive",
            "--quiet",
            'printf "%s\\0" "$toplevel/$sm_path"',
          ])
        : { stdout: "", stdoutTruncated: false, stderrTruncated: false };
      if (populated.stdoutTruncated || populated.stderrTruncated)
        return { force: false, reason: "submodule inspection exceeded the limit" };
      const paths = populated.stdout.split("\0").filter(Boolean);
      const force = stored || paths.length > 0;
      // Git deletes a submodule's private repository with the worktree. A stash or branch made
      // there after the last look changes no file in the worktree, so nothing could veto it.
      if (force && rules.keepSubmodules)
        return { force: false, reason: "contains submodules, which only Delete now removes" };
      const stores = [modules];
      const rootPath = yield* fs.realPath(cwd);
      const populatedIdentities: string[] = [];
      for (const submodule of paths) {
        const physical = yield* fs.realPath(submodule);
        const identity = directoryIdentity(yield* fs.lstat(submodule));
        if (!identity || !inside(rootPath, physical) || pathKey(physical) !== pathKey(submodule))
          return { force: false, reason: "submodule path could not be verified" };
        populatedIdentities.push(identity);
        const directory = yield* inspect(["-C", submodule, "rev-parse", "--absolute-git-dir"]);
        if (directory.stdoutTruncated || directory.stderrTruncated)
          return { force: false, reason: "submodule inspection exceeded the limit" };
        stores.push(directory.stdout.replace(/\n$/, ""));
      }
      const storedHistory = Effect.gen(function* () {
        const pending = [...stores];
        const visited = new Set<string>();
        while (pending.length > 0) {
          const directory = pending.pop()!;
          const info = yield* metadata(directory);
          if (!info) continue;
          if (info.type !== "Directory") return "submodule repository could not be inspected";
          const canonical = yield* fs.realPath(directory);
          if (visited.has(canonical)) continue;
          visited.add(canonical);
          if (visited.size > 10_000) return "submodule inspection exceeded the limit";
          if ((yield* fs.stat(directory)).type !== "Directory")
            return "submodule repository could not be inspected";
          if (yield* fs.exists(path.join(directory, "HEAD"))) {
            const unpushed = yield* inspect([
              "--git-dir",
              directory,
              "--work-tree",
              cwd,
              "rev-list",
              "--max-count=1",
              "HEAD",
              // Checkpoint refs hold workspace snapshots, not commits a user could lose.
              "--exclude=refs/t3/*",
              "--all",
              "--reflog",
              "--not",
              "--remotes",
            ]);
            if (unpushed.stdoutTruncated || unpushed.stderrTruncated)
              return "submodule inspection exceeded the limit";
            if (unpushed.stdout.trim() !== "")
              return "submodule has commits not on a remote-tracking ref";
            for (const state of PAUSED_OPERATION_STATES) {
              if (yield* fs.exists(path.join(directory, state)))
                return "submodule has a git operation in progress";
            }
            if (
              (yield* fs.exists(path.join(directory, "reftable"))) &&
              (yield* pausedOperationRef(cwd, ["--git-dir", directory, "--work-tree", cwd]))
            )
              return "submodule has a git operation in progress";
            // Its linked worktrees can be anywhere, and stop working without this repository.
            const linked = path.join(directory, "worktrees");
            if ((yield* metadata(linked)) !== null && (yield* fs.readDirectory(linked)).length > 0)
              return "submodule has linked worktrees";
            pending.push(path.join(directory, "modules"));
          } else {
            for (const name of yield* fs.readDirectory(directory))
              pending.push(path.join(directory, name));
          }
        }
        return null;
      });
      const history = yield* storedHistory;
      if (history !== null) return { force: false, reason: history };
      // Check files after walking stored history to shorten the gap before forced removal.
      const submodulePrefix = (submodule: string) =>
        taskPrefix + path.relative(rootPath, submodule).split(path.sep).join("/") + "/";
      if (!deferFiles)
        for (const submodule of paths) {
          const changes = yield* localChangesReason(
            submodule,
            rules,
            undefined,
            undefined,
            submodulePrefix(submodule),
          );
          if (changes !== null) return { force: false, reason: `submodule ${changes}` };
        }
      const links: Array<readonly [string, string, boolean]> = [];
      const inactive: string[] = [];
      {
        const root = rootPath;
        // Git status and foreach omit files inside deinitialized gitlink directories.
        const populatedPaths = new Set(paths.map(pathKey));
        const unchecked: string[] = [];
        for (const repository of [root, ...paths]) {
          const index = yield* inspect(
            ["-C", repository, "ls-files", "--stage", "-z"],
            16 * 1024 * 1024,
          );
          if (index.stdoutTruncated || index.stderrTruncated)
            return { force: false, reason: "submodule inspection exceeded the limit" };
          for (const entry of index.stdout.split("\0")) {
            if (!entry.startsWith("160000 ")) continue;
            const match = /^160000 ([a-f0-9]+) 0\t([\s\S]+)$/.exec(entry);
            if (!match || match[2]!.includes("\uFFFD"))
              return { force: false, reason: "submodules could not be inspected" };
            const submodule = path.resolve(repository, match[2]!);
            links.push([submodule, match[1]!, populatedPaths.has(pathKey(submodule))]);
            if (!inside(root, submodule))
              return { force: false, reason: "submodules could not be inspected" };
            if (populatedPaths.has(pathKey(submodule))) {
              const head = yield* inspect(["-C", submodule, "rev-parse", "HEAD"]);
              if (head.stdoutTruncated || head.stderrTruncated || head.stdout.trim() !== match[1])
                return { force: false, reason: "submodule gitlink differs from checkout" };
            } else {
              const entryInfo = yield* fs
                .lstat(submodule)
                .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
              // Only teardown inspects registered child worktrees separately.
              // During actual removal even these paths must already be empty.
              if (
                repository === root &&
                inspectedTasks?.has(match[2]!) &&
                entryInfo?.type === "Directory" &&
                (yield* fs.lstat(path.join(submodule, ".git"))).type === "File" &&
                (yield* isLinkedWorktree(submodule))
              ) {
                const identity = directoryIdentity(entryInfo);
                if (!identity || (yield* fs.realPath(submodule)) !== submodule)
                  return { force: false, reason: "nested worktree changed" };
                populatedIdentities.push(identity);
              } else {
                inactive.push(submodule);
                if (entryInfo !== null) unchecked.push(submodule);
              }
            }
          }
        }
        const indexed = new Set(links.map(([target]) => pathKey(target)));
        if (paths.some((entry) => !indexed.has(pathKey(entry))))
          return { force: false, reason: "submodule registration changed" };
        const reason = yield* emptyGitlinks(rootPath, unchecked);
        if (reason !== null) return { force: false, reason };
      }
      // Reuse the exact inspected set. Do not repeat measurement or owner enumeration at the
      // deletion boundary. Git status omits empty gitlinks.
      const verifyFiles = Effect.fn("verifyFiles")(function* (
        nested: ReadonlySet<string> = new Set(),
      ) {
        const current: Gitlink[] = [];
        const expected = new Map(links.map(([directory, head]) => [pathKey(directory), head]));
        for (const [index, directory] of paths.entries()) {
          if (
            directoryIdentity(yield* fs.lstat(directory)) !== populatedIdentities[index] ||
            pathKey(yield* fs.realPath(directory)) !== pathKey(directory)
          )
            return "submodule was replaced";
          const head = yield* inspect(["-C", directory, "rev-parse", "HEAD"]);
          if (
            head.stdoutTruncated ||
            head.stderrTruncated ||
            head.stdout.trim() !== expected.get(pathKey(directory))
          )
            return "submodule changed during inspection";
          const reason = yield* localChangesReason(
            directory,
            rules,
            undefined,
            current,
            submodulePrefix(directory),
          );
          if (reason !== null) return `submodule ${reason}`;
        }
        const reason = yield* localChangesReason(cwd, rules, nested, current, taskPrefix);
        if (reason !== null) return reason;
        if (current.length !== expected.size) return "gitlinks changed since inspection";
        for (const link of current) {
          const root = link.repository === cwd ? rootPath : link.repository;
          const target = pathKey(path.resolve(root, link.file));
          if (expected.get(target) !== link.id || !expected.delete(target))
            return "gitlinks changed since inspection";
        }
        const missing: string[] = [];
        for (const name of inactive) if (yield* metadata(name)) missing.push(name);
        // A stash or branch made since the first walk is lost with the submodule's repository.
        return (yield* emptyGitlinks(rootPath, missing)) ?? (yield* storedHistory);
      });
      return { force, reason: null, links, populatedIdentities, verifyFiles };
    },
    Effect.orElseSucceed(() => ({ force: false, reason: "submodules could not be inspected" })),
  );

  const cleanupGit = Effect.fn("StorageCleanup.cleanupGit")(function* (
    args: ReadonlyArray<string>,
    cwd: string,
  ) {
    const result = yield* git.execute({
      operation: "StorageCleanup.cleanupGit",
      cwd,
      args,
      allowNonZeroExit: true,
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      appendTruncationMarker: true,
    });
    if (result.exitCode !== 0)
      return yield* new GitCommandError({
        operation: "StorageCleanup.cleanupGit",
        command: "git worktree remove",
        cwd,
        detail: result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 1000) || "command failed",
      });
  });

  // Git deletes a checkout before its metadata under `<repository>/.git/worktrees`. When the
  // metadata then cannot be deleted, no checkout is left for a sweep to find and Git may no longer
  // list the worktree, so the leftover is reported here until it is gone.
  const leftoversPath = path.join(config.stateDir, "storage-cleanup-leftovers.json");
  // Only a missing file is empty: an unreadable one may hold records a write would replace.
  const readLeftovers = fs.readFileString(leftoversPath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
    Effect.flatMap(decodeWorktreeLeftovers),
  );
  const writeLeftovers = (
    leftovers: ReadonlyArray<{
      readonly adminDir: string;
      readonly entry: StorageCleanupReportEntry;
    }>,
  ) =>
    leftovers.length === 0
      ? fs.remove(leftoversPath, { force: true })
      : writeFileStringAtomically({
          filePath: leftoversPath,
          contents: `${JSON.stringify(leftovers, null, 2)}\n`,
        });
  const worktreeAdminDir = Effect.fn("StorageCleanup.worktreeAdminDir")(function* (
    worktreePath: string,
  ) {
    const gitDir = yield* git.execute({
      operation: "StorageCleanup.worktreeAdminDir",
      cwd: worktreePath,
      args: ["rev-parse", "--absolute-git-dir"],
    });
    return gitDir.stdout.trim();
  });
  const noteLeftover = Effect.fn("StorageCleanup.noteLeftover")(
    function* (adminDir: string, entry: StorageCleanupReportEntry) {
      if (entry.path === null || path.basename(path.dirname(adminDir)) !== "worktrees") return;
      // A removal Git refused keeps its checkout, and the next sweep looks at it again.
      if (yield* fs.exists(entry.path).pipe(Effect.orElseSucceed(() => true))) return;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) return;
      const others = (yield* readLeftovers).filter((leftover) => leftover.adminDir !== adminDir);
      yield* writeLeftovers([...others, { adminDir, entry }]);
    },
    Effect.catch((error) =>
      Effect.logWarning("storage cleanup could not record leftover git metadata", { error }),
    ),
  );
  const reportLeftovers = Effect.fn("StorageCleanup.reportLeftovers")(function* (
    entries: StorageCleanupReportEntry[],
  ) {
    const leftovers = yield* readLeftovers;
    const remaining: Array<(typeof leftovers)[number]> = [];
    for (const leftover of leftovers) {
      const { adminDir, entry } = leftover;
      if (!(yield* fs.exists(adminDir).pipe(Effect.orElseSucceed(() => true)))) continue;
      // Legacy records carry no registration identity. Even an identical backlink can be reused.
      remaining.push(leftover);
      entries.push({
        ...entry,
        outcome: "kept",
        reason: `Cannot verify original Git registration at ${adminDir}`,
      });
    }
    if (remaining.length !== leftovers.length)
      yield* writeLeftovers(remaining).pipe(
        Effect.catch((error) =>
          Effect.logWarning("storage cleanup could not update leftover git metadata", { error }),
        ),
      );
  });

  const cleanWorktrees = Effect.fn("StorageCleanup.cleanWorktrees")(function* (
    serverSettings: ServerSettings,
    now: number,
    entries: StorageCleanupReportEntry[],
    trigger: StorageCleanupReport["trigger"],
    progress: ReturnType<typeof sweepProgress>,
  ) {
    if (!anyWorktreePolicy(serverSettings, worktreeCleanupEnabled))
      return { waiting: false, kept: [] };
    let waiting = false;
    const kept: string[] = [];
    const roots: Array<string> = [];
    // A git worktree's dev home is seeded from real data, so its threads and any
    // copied settings can point at the developer's real worktrees.
    const isWorktreeDevHome =
      (yield* resolveWorktreeT3Home(config.baseDir)) === path.resolve(config.baseDir);
    for (const directory of isWorktreeDevHome
      ? [config.worktreesDir]
      : managedWorktreesDirectories(
          serverSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        )) {
      const root = yield* fs.exists(directory).pipe(
        Effect.flatMap((exists) => (exists ? fs.realPath(directory) : Effect.succeed(null))),
        Effect.orElseSucceed(() => null),
      );
      if (root !== null && !isFilesystemRoot(root, path)) roots.push(root);
    }
    const scratchRoot = yield* fs
      .realPath(scratchFolderRoot(config.baseDir, path))
      .pipe(Effect.orElseSucceed(() => null));
    // Nothing can bring a scratch folder's files back, so these hold whatever the retention says.
    let cachedScheduledThreadIds: ReadonlySet<string> | undefined;
    const readScheduledThreadIds = Effect.fn("StorageCleanup.readScheduledThreadIds")(function* () {
      const scheduled = yield* sql<{ threadId: string }>`
        SELECT thread_id AS "threadId" FROM scheduled_tasks
        WHERE enabled = 1 AND thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      return new Set(scheduled.map((task) => task.threadId));
    });
    const scratchKeepReason = Effect.fn("StorageCleanup.scratchKeepReason")(function* (
      folder: string,
      threadIds: ReadonlyArray<string>,
      rules: WorktreeCleanupRules,
      fresh = true,
    ) {
      const realParent = yield* fs.realPath(path.dirname(folder));
      if ((yield* fs.realPath(folder)) !== path.join(realParent, path.basename(folder)))
        return "folder is a symbolic link";
      // Every file here is untracked, and only "tracked-changes" lets cleanup delete those.
      if (rules.worktreeKeepWhen !== "tracked-changes") {
        for (const name of yield* fs.readDirectory(folder)) {
          if (
            name !== "node_modules" ||
            (yield* fs.lstat(path.join(folder, name))).type !== "Directory"
          )
            return `has local files (${name})`;
        }
      }
      // Each run of a scheduled task works on what its earlier runs left in the folder.
      const scheduledIds = fresh
        ? yield* readScheduledThreadIds()
        : (cachedScheduledThreadIds ??= yield* readScheduledThreadIds());
      if (threadIds.some((threadId) => scheduledIds.has(threadId)))
        return "thread has a scheduled task";
      return null;
    });
    const worktreePathReason = Effect.fn("StorageCleanup.worktreePathReason")(function* (
      worktreePath: string,
      expectedKey?: string,
    ) {
      // Allow symlinked parents, never a symlinked worktree directory.
      const realPath = yield* fs.realPath(worktreePath);
      if (expectedKey !== undefined && pathKey(realPath) !== expectedKey)
        return "worktree path changed since check";
      const realParent = yield* fs.realPath(path.dirname(worktreePath));
      if (realPath !== path.join(realParent, path.basename(worktreePath)))
        return "worktree is a symbolic link";
      if (!roots.some((root) => inside(root, realPath)))
        return "outside the managed worktree folder";
      const linked = yield* isLinkedWorktree(worktreePath).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      );
      if (!linked) return "not a linked worktree";
      return null;
    });
    // The project checkout passed the rule at `projectHead`; any other checkout's commits must
    // be on a remote or on its repository's own branch, or removing it loses them.
    const unshippedReason = Effect.fn("StorageCleanup.unshippedReason")(function* (
      taskFolder: TaskFolder,
      checkout: { readonly worktreePath: string; readonly repositoryPath: string },
      projectHead: string,
      trackedHeads: ReadonlyMap<string, string> | null,
    ) {
      const checkoutHead = (yield* git.resolveCommit({
        cwd: checkout.worktreePath,
        revision: "HEAD",
      })).commitSha;
      // A merged pull request vouches for one commit only; a later one may be pushed but unmerged.
      const checkedHead =
        checkout.worktreePath === taskFolder.projectPath
          ? projectHead
          : trackedHeads?.get(checkout.worktreePath);
      if (checkedHead !== undefined)
        return checkoutHead === checkedHead ? null : "commit changed since check";
      const pushed = yield* git.execute({
        operation: "StorageCleanup.checkoutPushed",
        cwd: checkout.worktreePath,
        args: [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          "--contains",
          checkoutHead,
          "refs/remotes",
        ],
      });
      if (pushed.stdout.trim() !== "") return null;
      const merged = yield* git.execute({
        operation: "StorageCleanup.checkoutMerged",
        cwd: checkout.repositoryPath,
        args: ["merge-base", "--is-ancestor", checkoutHead, "HEAD"],
        allowNonZeroExit: true,
      });
      return merged.exitCode === 0 ? null : "has commits that are not merged or pushed";
    });
    // A path can be registered again as another worktree, on the same commit, during inspection.
    const registrationGuard = Effect.fn("StorageCleanup.registrationGuard")(function* (
      cwd: string,
    ) {
      const admin = yield* worktreeAdminDir(cwd);
      const registration = yield* fs.stat(admin);
      const ref = yield* fs.readFileString(path.join(admin, "HEAD"));
      const backlink = yield* fs.readFileString(path.join(admin, "gitdir"));
      return Effect.gen(function* () {
        const current = yield* fs.stat(admin);
        return (
          Option.isSome(registration.ino) &&
          Equal.equals(current.ino, registration.ino) &&
          Equal.equals(current.birthtime, registration.birthtime) &&
          current.dev === registration.dev &&
          (yield* worktreeAdminDir(cwd)) === admin &&
          (yield* fs.readFileString(path.join(admin, "HEAD"))) === ref &&
          (yield* fs.readFileString(path.join(admin, "gitdir"))) === backlink
        );
      });
    });
    const launchAbandoned = Effect.fn("StorageCleanup.launchAbandoned")(function* (
      claim: CleanupLaunchClaim,
    ) {
      if (launchMayWrite(claim)) return false;
      const thread = yield* projections.getThreadShell(claim.thread_id);
      const { runs } =
        thread === null || thread.deletedAt !== null
          ? { runs: [] }
          : yield* projections.getThreadRecords(claim.thread_id, ["runs"]);
      return launchOutgrown(claim, thread, runs);
    });
    // The checks a single worktree passes before removal, for one checkout of a task folder.
    const inspectCheckout = Effect.fn("StorageCleanup.inspectCheckout")(
      function* (
        checkoutPath: string,
        taskRoot: string,
        projectId: ProjectId,
        phase: "teardown" | "remove",
        owner: Pick<OrchestrationV2ThreadShell, "branch" | "pullRequests"> | undefined,
        rules: FileRules,
        settingsChanged: Effect.Effect<boolean, ServerSettingsError>,
        checkOwnership: Effect.Effect<string | null>,
        checkDelivery: Effect.Effect<string | null>,
        /** Under the merge and unchanged rules, why this checkout's commits would be lost. */
        unshippedReason: Effect.Effect<string | null, GitCommandError>,
        nestedCheckouts: ReadonlySet<string>,
        mergedHead: string | undefined,
        marker: Effect.Effect<string, PlatformError.PlatformError>,
      ) {
        const inspectedSince = yield* marker;
        const relative = path.relative(taskRoot, checkoutPath).split(path.sep).join("/");
        const taskPrefix = relative ? relative + "/" : "";
        const initialHead = (yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" }))
          .commitSha;
        const delivered = checkoutDelivered(git, checkoutPath, "remove", owner, {
          expectedHead: initialHead,
          projectId,
          manager: gitManager,
        });
        const registered = yield* registrationGuard(checkoutPath);
        const changed = yield* branchChanged(checkoutPath, undefined, mergedHead);
        const moved =
          (yield* worktreePathReason(checkoutPath)) ??
          (changed === "unfinished" ? UNFINISHED : changed ? "repository or branch changed" : null);
        if (moved !== null) return { keep: moved, force: false, bytes: null };
        const changes = yield* localChangesReason(
          checkoutPath,
          rules,
          nestedCheckouts,
          undefined,
          taskPrefix,
        );
        const reason = (yield* unshippedReason) ?? (yield* privateCommitsReason(checkoutPath));
        if (changes !== null)
          return {
            keep: changes,
            force: false,
            bytes: null,
            freeableAt: reason === null ? initialHead : null,
          };
        if (reason !== null) return { keep: reason, force: false, bytes: null };
        const initialBranch = yield* gitWorkflow.currentBranch(checkoutPath);
        const initialRoot = pathKey(yield* fs.realPath(checkoutPath));
        const initialAdmin = yield* worktreeAdminDir(checkoutPath);
        const inspection = yield* measureWorktreeBounded(
          checkoutPath,
          true,
          phase === "teardown" ? nestedCheckouts : undefined,
        );
        const { bytes, reason: measureReason } = inspection;
        if (measureReason !== null) return { keep: measureReason, force: false, bytes };
        if (
          !("identity" in inspection) ||
          inspection.identity !== directoryIdentity(yield* fs.lstat(checkoutPath))
        )
          return { keep: "worktree was replaced since inspection", force: false, bytes };
        // Measuring takes time, and what follows deletes ignored files under these rules.
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        if (!(yield* delivered)) return { keep: UNDELIVERED, force: false, bytes };
        // Before anything is deleted: a submodule may be the reason this checkout stays whole.
        const inspectedTasks = phase === "teardown" ? nestedCheckouts : undefined;
        const submodules = yield* submoduleRemoval(
          checkoutPath,
          rules,
          inspectedTasks,
          false,
          taskPrefix,
        );
        if (submodules.reason !== null)
          return { keep: submodules.reason, force: submodules.force, bytes };
        const force =
          submodules.force || (yield* nestedGitlinksOnly(checkoutPath, nestedCheckouts));
        const blocked = yield* checkOwnership;
        if (blocked !== null) return { keep: blocked, force: false, bytes };
        if (inspection.identity !== directoryIdentity(yield* fs.lstat(checkoutPath)))
          return { keep: "worktree was replaced since inspection", force: false, bytes };
        const finalModules = yield* submoduleRemoval(
          checkoutPath,
          rules,
          inspectedTasks,
          true,
          taskPrefix,
        );
        if (finalModules.reason !== null) return { keep: finalModules.reason, force: false, bytes };
        if (
          // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings and numbers.
          JSON.stringify(finalModules) !== JSON.stringify(submodules) ||
          force !==
            (finalModules.force || (yield* nestedGitlinksOnly(checkoutPath, nestedCheckouts)))
        )
          return { keep: "gitlinks changed since inspection", force: false, bytes };
        if (yield* settingsChanged)
          return { keep: "settings changed since check", force: false, bytes };
        if (inspection.identity !== directoryIdentity(yield* fs.lstat(checkoutPath)))
          return { keep: "worktree was replaced since inspection", force: false, bytes };
        const latest =
          (yield* checkOwnership) ??
          (yield* worktreePathReason(checkoutPath, initialRoot)) ??
          (yield* unshippedReason);
        if (latest !== null) return { keep: latest, force: false, bytes };
        if (
          (yield* branchChanged(checkoutPath, initialBranch, mergedHead)) ||
          (yield* gitWorkflow.currentBranch(checkoutPath)) !== initialBranch ||
          (yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" })).commitSha !==
            initialHead ||
          (yield* worktreeAdminDir(checkoutPath)) !== initialAdmin ||
          inspection.identity !== directoryIdentity(yield* fs.lstat(checkoutPath)) ||
          (yield* settingsChanged)
        )
          return { keep: "checkout changed during inspection", force: false, bytes };
        const hold = yield* checkDelivery;
        if (hold !== null) return { keep: hold, force: false, bytes };
        if (!("verifyFiles" in finalModules) || !finalModules.verifyFiles)
          return { keep: "submodules could not be inspected", force: false, bytes };
        const files = finalModules.verifyFiles(nestedCheckouts);
        const beforeRemove = Effect.gen(function* () {
          // Teardown and the removal queue can outlive the original remote inspection.
          if (!(yield* delivered)) return UNDELIVERED;
          if (
            pathKey(yield* fs.realPath(checkoutPath)) !== initialRoot ||
            inspection.identity !== directoryIdentity(yield* fs.lstat(checkoutPath))
          )
            return "checkout was replaced";
          const changes = yield* files;
          if (changes !== null) return changes;
          if (
            (yield* git.resolveCommit({ cwd: checkoutPath, revision: "HEAD" })).commitSha !==
              initialHead ||
            (yield* branchChanged(checkoutPath, initialBranch, mergedHead)) ||
            !(yield* registered) ||
            (yield* settingsChanged)
          )
            return "checkout or settings changed";
          return (yield* privateCommitsReason(checkoutPath)) ?? (yield* checkDelivery);
        }).pipe(Effect.orElseSucceed(() => "checkout could not be verified"));
        return {
          keep: null,
          force,
          bytes,
          beforeRemove,
          inspectedSince,
        };
      },
      Effect.catch((error) =>
        Effect.succeed({ keep: cleanupFailureReason(error), force: false, bytes: null }),
      ),
    );
    // Threads may store one checkout through different symlinked spellings; compare real paths.
    // Keys are only compared, never opened, so they take pathKey's Windows case folding.
    const canonicalPaths = new Map<string, string>();
    let resolutionBudget = 8_000;
    const canonical = Effect.fnUntraced(function* (target: string) {
      if (isWslSharePath(target)) return pathKey(target);
      const resolved = path.resolve(target);
      const cached = canonicalPaths.get(resolved);
      if (cached !== undefined) return cached;
      const start = yield* Clock.currentTimeMillis;
      // After repeated unrelated stalls use a spelling for grouping only.
      // Destructive checks always resolve afresh or hold the candidate.
      const realPath =
        resolutionBudget <= 0
          ? null
          : yield* trigger === "manual" && !readBudget
              ? physicalPath(resolved)
              : boundedPath(resolved, physicalPath(resolved));
      resolutionBudget -= Math.max(0, (yield* Clock.currentTimeMillis) - start);
      const key = pathKey(realPath ?? resolved);
      canonicalPaths.set(resolved, key);
      return key;
    });
    const deletedRows = yield* sql<{ payload_json: string; workspaceRoot: string }>`
          SELECT t.payload_json, p.workspace_root AS "workspaceRoot"
          FROM orchestration_v2_projection_threads t
            INDEXED BY orchestration_v2_projection_threads_deleted_worktree_idx
          JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NOT NULL
            AND CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.worktreePath') END IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
    // A deleted thread without a branch owns only a scratch folder; any other path is not its own.
    const deletedThreads = yield* Effect.filter(
      yield* Effect.forEach(deletedRows, (row) =>
        decodeCleanupThread(row.payload_json).pipe(
          Effect.map((thread) => ({ ...thread, workspaceRoot: row.workspaceRoot })),
        ),
      ),
      (thread) =>
        thread.worktreePath === null
          ? Effect.succeed(false)
          : thread.branch !== null
            ? Effect.succeed(true)
            : canonical(thread.worktreePath).pipe(
                Effect.map(
                  (key) =>
                    scratchRoot !== null && pathKey(path.dirname(key)) === pathKey(scratchRoot),
                ),
              ),
    );
    const snapshot = yield* readThreads();
    const threadsById = new Map(snapshot.threads.map((thread) => [thread.id, thread]));
    const projectsById = new Map(snapshot.projects.map((entry) => [entry.id, entry]));
    // Failures are cached too, so one broken repository costs one fetch per sweep.
    const refreshedDefaultRefs = new Map<string, Map<string, Exit.Exit<void, GitCommandError>>>();
    const defaultBranches = new Map<string, string | null>();
    const resolveDefaultBranch = Effect.fnUntraced(function* (
      repositoryCwd: string,
      remote: string,
    ) {
      const defaultBranchKey = `${repositoryCwd}\0${remote}`;
      let branch = defaultBranches.get(defaultBranchKey);
      if (branch !== undefined) return branch;
      branch = yield* git.resolveDefaultBranchName(repositoryCwd, remote);
      // Without a local HEAD ref, only the remote can identify its default;
      // a conventional name may be a feature branch.
      if (branch === null) {
        branch = yield* git
          .execute({
            operation: "StorageCleanup.resolveDefaultBranch",
            cwd: repositoryCwd,
            args: ["ls-remote", "--symref", "--", remote, "HEAD"],
            timeoutMs: 20_000,
          })
          .pipe(
            Effect.map(
              (result) => /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null,
            ),
            Effect.orElseSucceed(() => null),
          );
      }
      defaultBranches.set(defaultBranchKey, branch);
      return branch;
    });
    // A cwd in a deleted folder cannot be resolved, so stored spellings are compared too.
    const occupies = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      target: string,
      resolve: (target: string) => Effect.Effect<string | null> = canonical,
    ) {
      const key = yield* resolve(target);
      return (
        key === null ||
        worktreePaths.some((worktree) =>
          [target, key].some((cwd) => pathKey(cwd) === pathKey(worktree) || inside(worktree, cwd)),
        )
      );
    });
    const hasTerminal = Effect.fnUntraced(function* (
      worktreePaths: ReadonlyArray<string>,
      resolve: (target: string) => Effect.Effect<string | null> = canonical,
    ) {
      for (const cwd of yield* terminals.liveWorkspacePaths) {
        if (worktreePaths.some((root) => pathKey(root) === pathKey(cwd) || inside(root, cwd)))
          return true;
      }
      for (const terminal of yield* terminals.listMetadata) {
        if (terminal.status !== "starting" && terminal.status !== "running") continue;
        if (
          (terminal.worktreePath !== null &&
            (yield* occupies(worktreePaths, terminal.worktreePath, resolve))) ||
          (yield* occupies(worktreePaths, terminal.cwd, resolve))
        )
          return true;
      }
      return false;
    });
    const readActiveSessions = Effect.fn("StorageCleanup.readActiveSessions")(function* () {
      const sessionRows = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_provider_sessions
        WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_sessions
            INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
          WHERE status <> 'stopped'
        )
      `.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(sessionRows, (row) => decodeCleanupSession(row.payload_json));
    });
    let sweepSessions: Effect.Success<ReturnType<typeof readActiveSessions>> | undefined;
    const liveThreads = snapshot.threads.filter((thread) => thread.worktreePath !== null);
    const liveKeys = yield* Effect.forEach(
      liveThreads,
      (thread) => canonical(thread.worktreePath!),
      { concurrency: 8 },
    );
    const groups = Map.groupBy(liveThreads, (_thread, index) => liveKeys[index]!);
    const deletedKeys = yield* Effect.forEach(deletedThreads, (thread) =>
      canonical(thread.worktreePath!),
    );
    const deletedByPath = Map.groupBy(deletedThreads, (_thread, index) => deletedKeys[index]!);
    const candidates = [
      ...[...groups].map(
        ([worktreeKey, group]) =>
          // A deleted thread still owns the worktree its remaining subagents share,
          // but only deletion cleanup acts on it; otherwise the live rules apply.
          deletedByPath
            .get(worktreeKey)
            ?.find(
              (deleted) =>
                resolveWorktreeCleanup(serverSettings, deleted.projectId).worktreeOnDelete &&
                worktreeOwner([deleted, ...group]) === deleted,
            ) ??
          worktreeOwner(group) ??
          group[0]!,
      ),
      ...deletedThreads.filter((_thread, index) => !groups.has(deletedKeys[index]!)),
    ];
    progress.total = candidates.length;
    // Deleted threads can share a checkout. Reuse only reasons to keep it, never permission to remove it.
    const dirtyWorktrees = new Map<string, string>();
    for (const thread of candidates) {
      progress.candidate++;
      progress.stage = "eligibility";
      const settings = resolveWorktreeCleanup(serverSettings, thread.projectId);
      if (!worktreeCleanupEnabled(settings) || isWslSharePath(thread.worktreePath!)) continue;
      // A successful setup may release the last terminal hold. Never let that
      // silently authorize removing personal files in a background sweep.
      const fileRules: FileRules =
        trigger === "automatic"
          ? {
              ...settings,
              worktreeKeepWhen: "any-local-files",
              keepSubmodules: true,
            }
          : settings;
      const worktreePath = path.resolve(thread.worktreePath!);
      const worktreeKey = yield* canonical(worktreePath);
      const worktreePaths = [worktreePath, worktreeKey];
      const group = groups.get(worktreeKey) ?? [];
      // No project threads have no branch; their folders sit directly in the scratch root.
      const scratch =
        thread.branch === null &&
        scratchRoot !== null &&
        pathKey(path.dirname(worktreeKey)) === pathKey(scratchRoot);
      const activityAt = Math.max(...group.map(storageCleanupActivityAt));
      const deleted = "workspaceRoot" in thread;
      const settlementChain = deleted
        ? []
        : worktreeSettlementChain(thread, threadsById, now, serverSettings);
      const settledThread = settlementChain.at(-1);
      const members = deleted ? [thread, ...group] : group;
      const project = deleted
        ? { workspaceRoot: thread.workspaceRoot }
        : projectsById.get(thread.projectId);
      const entry: StorageCleanupReportEntry = {
        kind: "worktree",
        outcome: "kept",
        reason: "",
        path: worktreePath,
        projectPath: project?.workspaceRoot ?? null,
        threadId: thread.id,
        threadTitle: thread.title,
        bytes: null,
        files: null,
      };
      const keep = (reason: string, hold = progress.stage) => {
        countStage(progress.holds, hold);
        if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
        entries.push({ ...entry, reason: sentence(reason) });
      };
      // Reasons a provider session stop or finished deletion work can clear.
      const waitForStop = (reason: string) => {
        if (deleted && settings.worktreeOnDelete) waiting = true;
        return reason;
      };
      yield* Effect.gen(function* () {
        if (draining(worktreePath) || draining(worktreeKey))
          return keep(DRAINING_INSPECTION, "draining");
        const findFolder = taskFolders.find(worktreePath).pipe(
          Effect.map((folder) => ({ folder })),
          Effect.orElseSucceed(() => null),
        );
        const located = yield* trigger === "automatic"
          ? boundedPath(worktreePath, findFolder)
          : findFolder;
        if (!located) return keep("task folder could not be verified");
        const taskFolder = located.folder;
        // Terminals, sessions and project folders anywhere in a task folder protect all of it.
        const guardedPath = taskFolder?.root ?? worktreePath;
        const guardedPaths =
          taskFolder === null ? worktreePaths : [guardedPath, yield* canonical(guardedPath)];
        const checkExists = fs.exists(guardedPath).pipe(
          // A stored path under a regular file cannot exist, but access() fails with ENOTDIR.
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              error.cause.code === "ENOTDIR",
            () => Effect.succeed(false),
          ),
        );
        const exists = yield* trigger === "automatic"
          ? boundedPath(guardedPath, checkExists.pipe(Effect.orElseSucceed(() => null)))
          : checkExists;
        if (exists === null) return keep("worktree existence could not be verified");
        // Threads bound to another checkout or a subdirectory inside the removed folder share it.
        // A key is resolved again on first use: its folder may since have become a link into this one.
        // Untraced, and reads the cache directly: it visits every thread for every folder on disk.
        const threadsElsewhereInFolder = Effect.fnUntraced(function* (keys: ReadonlyArray<string>) {
          const guardedKeys = [...new Set(guardedPaths.map(pathKey))];
          let count = 0;
          for (const key of keys) {
            if (key === worktreeKey) continue;
            const latestKey = canonicalPaths.get(key) ?? (yield* canonical(key));
            if (
              guardedKeys.some((root) =>
                [key, latestKey].some((value) => root === value || insideKey(root, value)),
              )
            )
              count++;
          }
          return count;
        });
        const withRemovalLease = <A, E, R>(
          busy: Effect.Effect<A>,
          effect: Effect.Effect<A, E, R>,
        ) =>
          withWorkspaceLease(
            worktreePath,
            withRemovalReservation(path, guardedPaths[1]!, busy, effect),
          );
        const workspaceReserved = Effect.sync(() => keep("workspace is reserved"));
        if (!exists) return;
        if (deleted && !settings.worktreeOnDelete) return keep("no rules apply");
        const scope = yield* Effect.scope;
        const newMarker = inspectionMarker(guardedPaths[1]!).pipe(Scope.provide(scope));
        const elsewhere = yield* threadsElsewhereInFolder(liveKeys);
        if (elsewhere > 0 || (members.length > 1 && worktreeOwner(members) === undefined))
          return keep(`shared by ${members.length + elsewhere} threads`, "shared");
        if (project === undefined) return keep("project is unavailable");
        if (!group.every((member) => storageCleanupThreadIdle(member, now, serverSettings)))
          return keep(waitForStop("thread is running or has pending work"));
        if (thread.branch === null && !scratch) return keep("thread has no branch");
        if (group.some((member) => member.branch !== thread.branch))
          return keep("a subagent thread's branch differs from this worktree's branch");
        if (yield* hasTerminal(guardedPaths)) return keep(waitForStop("open terminal"), "terminal");
        if (members.some((member) => pendingSettleScripts.has(member.id)))
          return keep(waitForStop("settle script is queued"));
        if (
          [...group, ...settlementChain.slice(1)].some(
            (member) =>
              member.settledAt !== null &&
              now - Math.max(DateTime.toEpochMillis(member.updatedAt), activityAt) <
                SETTLE_SCRIPT_GRACE_MS,
          )
        )
          return keep(waitForStop("settled moments ago"), "settlement-grace");
        const old =
          !deleted &&
          settings.worktreeAfterDays !== null &&
          activityAt < now - settings.worktreeAfterDays * DAY_MS;
        const settledFor =
          settledThread?.settledAt == null
            ? null
            : now - Math.max(DateTime.toEpochMillis(settledThread.settledAt), activityAt);
        const settledDays = settledFor === null ? null : Math.floor(settledFor / DAY_MS);
        const settled =
          settledFor !== null &&
          settings.worktreeSettledAfterDays !== null &&
          settledFor >= settings.worktreeSettledAfterDays * DAY_MS;
        // A worktree is unchanged before its first commit, so only finished threads qualify.
        const unchangedApplies =
          settings.worktreeUnchanged && (settledThread !== undefined || thread.archivedAt !== null);
        let eligible = deleted || old || settled;
        let removalReason = deleted
          ? "thread was deleted"
          : old
            ? `inactive for ${formatDays(Math.floor((now - activityAt) / DAY_MS))}`
            : `settled for ${formatDays(settledDays)}`;
        const notDueReason =
          !deleted && settings.worktreeAfterDays !== null
            ? `inactive for ${Math.floor((now - activityAt) / DAY_MS)} of ${formatDays(settings.worktreeAfterDays)}`
            : settings.worktreeSettledAfterDays !== null
              ? settledFor === null
                ? "not settled"
                : `settled for ${settledDays} of ${formatDays(settings.worktreeSettledAfterDays)}`
              : settings.worktreeOnMerge
                ? "not merged"
                : unchangedApplies
                  ? "has commits beyond the default branch"
                  : settings.worktreeUnchanged
                    ? "not settled"
                    : "no rules apply";
        // The merge and unchanged rules read Git, which a scratch folder does not have.
        if (scratch && !eligible)
          return keep(
            settings.worktreeAfterDays !== null || settings.worktreeSettledAfterDays !== null
              ? notDueReason
              : "no rules apply",
          );
        // Only Git-based rules can make a not-yet-due worktree eligible, so skip Git otherwise.
        if (!eligible && !unchangedApplies && !settings.worktreeOnMerge) return keep(notDueReason);
        // Re-read this path's threads and sessions so new activity cancels removal; full per-worktree snapshots take seconds.
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings.
        const memberIds = JSON.stringify(members.map((member) => member.id));
        // Grows under the lease by the other deleted owners that still have work to finish.
        let custodyIds = memberIds;
        const launchClaims =
          sql<CleanupLaunchClaim>`SELECT thread_id, launch_key, checkout AS bound_path,
                 COALESCE(scope_root, checkout) AS checkout,
                 COALESCE(physical_scope, physical_path) AS physical_path,
                 blocking, failed, owner_pid, shell_pid FROM worktree_launch_claims
             WHERE checkout <> '' AND (blocking = 1 OR shell_pid IS NOT NULL)`.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) =>
              rows.filter(
                (claim) =>
                  claim.blocking || (claim.shell_pid !== null && isProcessAlive(claim.shell_pid)),
              ),
            ),
          );
        const holdsPath = (checkout: string) =>
          guardedPaths.some((root) => overlaps(path, root, checkout));
        const deliveryHold = Effect.gen(function* () {
          for (const claim of yield* launchClaims) {
            if (
              (holdsPath(claim.checkout) ||
                (claim.physical_path && holdsPath(claim.physical_path))) &&
              !(yield* launchAbandoned(claim))
            )
              return "workspace preparation is incomplete";
          }
          // The continuation and successor can exchange ownership between SELECTs.
          const rows = yield* readWorkspaceHolds(sql, custodyIds);
          for (const row of rows) {
            // Main records a failed start and its retry separately. Hold the exact
            // retryable failure until durable ownership appears, even past backoff.
            if (row.source === "failed-start") {
              const runId = RunId.make(row.source_id);
              const projection = yield* projections.getThreadRecords(
                row.thread_id,
                ["runs", "providerTurns", "turnItems"],
                { turnItemTypes: ["error"], turnItemRunIds: [runId] },
              );
              const run = projection.runs.find((candidate) => candidate.id === runId);
              if (!run) return "worktree ownership could not be verified";
              if (
                continuationStartRetryDelayMs(run, projection) !== undefined &&
                !(yield* projections.hasRunInterruptRequest(row.thread_id, runId))
              )
                return waitForStop("restart continuation is pending");
              continue;
            }
            if (row.task === null)
              return waitForStop("restart continuation or active work is pending");
            const assignment = Option.getOrNull(decodeTask(row.task));
            if (!assignment || !row.owner) return "assigned delivery could not be verified";
            // Stage and pull request evidence may change without a new run.
            const owner = yield* decodeCleanupThread(row.owner);
            if (owner.id !== row.thread_id) return "assigned delivery could not be verified";
            if (
              assignment.missingDependency ||
              !deliveryFacts(assignment, {
                ...owner,
                pullRequests: threadPullRequestsOf(owner),
              }).complete
            )
              return "assigned delivery is incomplete";
          }
          if (guardedPaths.some((root) => bindingRequested(path, root)))
            return "workspace binding is pending";
          return null;
        }).pipe(Effect.orElseSucceed(() => "worktree ownership could not be verified"));
        const blockedSinceCheck = Effect.fnUntraced(function* (leased = false) {
          // Reuse identities only inside this recheck. Even an unrelated archived
          // binding can have been redirected into the inspected tree.
          const checked = new Map<string, string>();
          const deadline = (yield* Clock.currentTimeMillis) + 8_000;
          const resolve = Effect.fnUntraced(function* (target: string) {
            if (!leased || isWslSharePath(target)) return yield* canonical(target);
            const absolute = path.resolve(target);
            const cached = checked.get(absolute);
            if (cached !== undefined) return cached;
            if ((yield* Clock.currentTimeMillis) >= deadline) return null;
            const physical = yield* trigger === "manual" && !readBudget
              ? physicalPath(absolute)
              : boundedPath(absolute, physicalPath(absolute));
            if (physical === null) return null;
            const key = pathKey(physical);
            checked.set(absolute, key);
            return key;
          });
          if ((yield* resolve(guardedPath)) !== guardedPaths[1])
            return "worktree path changed since check";
          const latestProjects = leased ? yield* projectStore.listShells() : snapshot.projects;
          for (const root of [project, ...latestProjects]) {
            if (yield* occupies(guardedPaths, root.workspaceRoot, resolve))
              return "contains a project checkout";
          }
          const bindings = leased
            ? yield* projections.getThreadWorktreePaths({ includeArchived: true })
            : [];
          for (const claim of yield* launchClaims) {
            const current = yield* resolve(claim.checkout);
            if (
              (!current ||
                holdsPath(current) ||
                holdsPath(claim.checkout) ||
                (claim.physical_path && holdsPath(claim.physical_path))) &&
              !(yield* launchAbandoned(claim))
            )
              return "workspace preparation is incomplete";
          }
          const bindingKeys: string[] = [];
          for (const binding of bindings) {
            const key = yield* resolve(binding.worktreePath);
            if (key === null) {
              yield* Effect.logDebug("Unresolved worktree binding", { threadId: binding.threadId });
              return "worktree ownership could not be verified";
            }
            bindingKeys.push(key);
          }
          const latest = bindings.filter((_binding, index) => bindingKeys[index] === worktreeKey);
          const latestElsewhere = yield* threadsElsewhereInFolder(bindingKeys);
          if (latestElsewhere > 0) return `shared by ${members.length + latestElsewhere} threads`;
          if (yield* hasTerminal(guardedPaths, resolve)) return waitForStop("open terminal");
          const latestThreadIds = leased
            ? latest.map((binding) => binding.threadId)
            : group.map((member) => member.id);
          if (latestThreadIds.some((threadId) => pendingSettleScripts.has(threadId)))
            return waitForStop("settle script is queued");
          const deletedOwners = new Set<ThreadId>(deleted ? [thread.id] : []);
          const scannedOwners = new Set<ThreadId>();
          if (leased) {
            for (const owner of yield* readUnfinishedDeletedOwners(sql)) {
              const key = yield* resolve(owner.owned_path);
              if (key === null) return "worktree ownership could not be verified";
              if (holdsPath(key) || holdsPath(owner.owned_path)) {
                deletedOwners.add(owner.thread_id);
                scannedOwners.add(owner.thread_id);
              }
            }
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings.
            custodyIds = JSON.stringify([
              ...new Set([...members.map((member) => member.id), ...deletedOwners]),
            ]);
          }
          if (
            deleted &&
            !resolveWorktreeCleanup(yield* settingsService.getSettings, thread.projectId)
              .worktreeOnDelete
          )
            return "thread or cleanup settings changed since check";
          if (deletedOwners.size > 0) {
            // Durable deletion cleanup must succeed or be explicitly cancelled before removing its checkout.
            const pendingCleanup = yield* sql<{ status: string }>`
              SELECT status FROM orchestration_v2_effect_outbox
              WHERE thread_id IN (SELECT value FROM json_each(${
                // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings.
                JSON.stringify([...deletedOwners])
              }))
                AND status NOT IN ('succeeded', 'cancelled')
            `.pipe(NodeSqliteClient.readOnly);
            // Failed effects never retry, so only running work can finish and free the path.
            if (pendingCleanup.some((row) => row.status !== "failed"))
              return waitForStop("thread deletion is still pending");
            if (pendingCleanup.length > 0) return "thread deletion is still pending";
          }
          // Read the outbox before the shells. A continuation that settles while we
          // read can already have dispatched its successor into the projection.
          const [continuation] = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_effect_outbox
            WHERE thread_id IN (SELECT value FROM json_each(${memberIds}))
              AND effect_type = 'provider-runtime.continue' AND status IN ('pending', 'running')
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          if (continuation) return waitForStop("restart continuation is pending");
          if (leased) {
            const latestShells = yield* Effect.forEach(
              latest,
              (entry) => projections.getThreadShell(entry.threadId),
              { concurrency: 8 },
            );
            const latestGroup = latestShells.filter((shell) => shell !== null);
            const latestKeys = yield* Effect.forEach(latestGroup, (shell) =>
              shell.worktreePath === null ? Effect.succeed(null) : resolve(shell.worktreePath),
            );
            const latestOwner = worktreeOwner(deleted ? [thread, ...latestGroup] : latestGroup);
            if (
              latest.length !== latestGroup.length ||
              latestGroup.length !== group.length ||
              latestOwner?.id !== thread.id ||
              latestOwner?.branch !== thread.branch ||
              latestGroup.some((shell, index) => {
                const previous = group.find((member) => member.id === shell.id);
                return (
                  previous === undefined ||
                  shell.branch !== thread.branch ||
                  !Equal.equals(shell.settledAt, previous.settledAt) ||
                  (shell.settledAt !== null &&
                    !Equal.equals(shell.updatedAt, previous.updatedAt)) ||
                  !storageCleanupThreadIdle(shell, now, serverSettings) ||
                  latestKeys[index] !== worktreeKey ||
                  storageCleanupActivityAt(shell) !== storageCleanupActivityAt(previous)
                );
              })
            )
              return waitForStop("thread activity or shared worktree changed since check");
            if (settlementChain.length > 1) {
              const ancestors = yield* Effect.forEach(
                settlementChain.slice(1),
                (ancestor) => projections.getThreadShell(ancestor.id),
                { concurrency: 8 },
              );
              const latestSettlement = worktreeSettlementChain(
                latestGroup.find((shell) => shell.id === thread.id)!,
                new Map(
                  [...latestGroup, ...ancestors.filter((ancestor) => ancestor !== null)].map(
                    (ancestor) => [ancestor.id, ancestor],
                  ),
                ),
                now,
                serverSettings,
              ).at(-1);
              if (
                latestSettlement?.id !== settledThread?.id ||
                !Equal.equals(latestSettlement?.settledAt, settledThread?.settledAt) ||
                !Equal.equals(latestSettlement?.updatedAt, settledThread?.updatedAt)
              )
                return "parent settlement changed since check";
            }
          }
          // Sessions can outlive their run and can be shared across app threads.
          const sessions = leased
            ? yield* readActiveSessions()
            : (sweepSessions ??= yield* readActiveSessions());
          for (const cwd of yield* providerSessions.liveWorkspacePaths) {
            if (guardedPaths.some((root) => pathKey(root) === pathKey(cwd) || inside(root, cwd)))
              return waitForStop("provider session is still open");
          }
          // Ready persisted sessions may have released their runtime; only live sessions protect the path.
          for (const session of sessions) {
            if (
              (yield* occupies(guardedPaths, session.cwd, resolve)) &&
              (yield* providerSessions.isLive(session.id))
            ) {
              progress.stage = "provider";
              return waitForStop("provider session is still open");
            }
          }
          if (leased) {
            const current = yield* projections.getThreadWorktreePaths({ includeArchived: true });
            const prior = new Map(bindings.map((entry) => [entry.threadId, entry.worktreePath]));
            if (
              current.length !== bindings.length ||
              current.some((entry) => prior.get(entry.threadId) !== entry.worktreePath)
            )
              return "worktree bindings changed during inspection";
            const latest = yield* trigger === "automatic"
              ? boundedPath(worktreePath, findFolder)
              : findFolder;
            if (!latest || (latest.folder?.root ?? null) !== (taskFolder?.root ?? null))
              return "task folder changed during inspection";
            if (latest.folder && taskFolder) {
              const known = new Map(
                taskFolder.repositories.map((repo) => [repo.worktreePath, repo.repositoryPath]),
              );
              if (
                latest.folder.repositories.length !== taskFolder.repositories.length ||
                latest.folder.projectPath !== taskFolder.projectPath ||
                latest.folder.projectRoot !== taskFolder.projectRoot ||
                latest.folder.repositories.some(
                  (repo) => known.get(repo.worktreePath) !== repo.repositoryPath,
                )
              )
                return "task checkout changed during inspection";
            }
          }
          if (leased) {
            // A thread deleted since the first scan queues its deletion effects unseen, so
            // recheck for owners that scan could not have known about. Owners it already
            // found are waiting on the holds above, and owners whose work finished since
            // are safe to leave out.
            for (const owner of yield* readUnfinishedDeletedOwners(sql)) {
              if (scannedOwners.has(owner.thread_id) || deletedOwners.has(owner.thread_id))
                continue;
              const key = yield* resolve(owner.owned_path);
              if (key === null) return "worktree ownership could not be verified";
              if (holdsPath(key) || holdsPath(owner.owned_path))
                return waitForStop("thread deletion is still pending");
            }
          }
          return yield* deliveryHold;
        });
        const settingsChangedSinceCheck = Effect.gen(function* () {
          const currentSettings = yield* settingsService.getSettings;
          const current = resolveWorktreeCleanup(currentSettings, thread.projectId);
          return (
            currentSettings.autoResumeLimitedThreads !== serverSettings.autoResumeLimitedThreads ||
            currentSettings.snoozeLimitedThreads !== serverSettings.snoozeLimitedThreads ||
            Object.keys(settings).some(
              (key) =>
                current[key as keyof typeof settings] !== settings[key as keyof typeof settings],
            )
          );
        });
        const freedNames = new Set<string>();
        // A worktree that stays for its local changes still gives back what can be reinstalled.
        const keepAndFree = Effect.fnUntraced(function* (
          checkoutPath: string,
          reason: string,
          /** The commit that passed the rules. */
          checkedHead: string,
          /** As `branchChanged` takes them. */
          branch: string | null | undefined,
          mergedHead?: string,
        ) {
          const blocked = Effect.fnUntraced(function* (fresh: boolean) {
            return (
              (yield* worktreePathReason(checkoutPath)) !== null ||
              // A lock asks Git to leave the worktree alone, and removal honors it.
              (yield* fs.exists(path.join(yield* worktreeAdminDir(checkoutPath), "locked"))) ||
              (yield* blockedSinceCheck(fresh)) !== null ||
              (yield* settingsChangedSinceCheck)
            );
          });
          const freed = yield* Effect.gen(function* () {
            if (yield* blocked(false)) return null;
            const root = yield* fs.realPath(checkoutPath);
            const chosen = yield* measureRebuildable(root, settings, activityAt, trigger);
            const { folders } = chosen;
            if (folders.length === 0) return null;
            return yield* withRemovalLease(
              Effect.succeed(null),
              Effect.gen(function* () {
                // The walk takes time: a turn may have started, or a file may have entered Git.
                if (yield* blocked(true)) return null;
                if (yield* branchChanged(root, branch, mergedHead)) return "changed";
                const head = yield* git.resolveCommit({ cwd: root, revision: "HEAD" });
                if (head.commitSha !== checkedHead) return null;
                const current = new Set((yield* rebuildableFolders(root, settings)).flat());
                if (!folders.every((folder) => current.has(folder))) return null;
                const whole = yield* Effect.filter(folders, (folder) =>
                  Effect.map(holdsCutDelete(folder), (cut) => !cut),
                );
                yield* removeWorktreeRebuildableFolders(root, folders).pipe(
                  // Once it starts deleting, a delete that fails still took the install.
                  Effect.tapError(() =>
                    Effect.map(Effect.filter(whole, holdsCutDelete), (cut) => {
                      for (const folder of cut) freedNames.add(path.basename(folder));
                    }),
                  ),
                );
                yield* Effect.logInfo("storage cleanup freed a kept worktree", {
                  threadId: thread.id,
                  folders: folders.length,
                });
                return chosen;
              }),
            );
          }).pipe(Effect.result);
          const keptEntry = { ...entry, path: checkoutPath, reason: sentence(reason) };
          if (freed._tag === "Failure") {
            entries.push({
              ...keptEntry,
              outcome: "failed",
              reason: `${keptEntry.reason}. ${cleanupFailureReason(freed.failure)}`,
            });
            yield* Effect.logWarning("storage cleanup could not free a kept worktree", {
              threadId: thread.id,
              error: freed.failure,
            });
            return;
          }
          if (freed.success === null) {
            entries.push(keptEntry);
            return;
          }
          if (freed.success === "changed") {
            entries.push({ ...keptEntry, reason: sentence("repository or branch changed") });
            return;
          }
          const names = new Set(freed.success.folders.map((folder) => path.basename(folder)));
          for (const name of names) freedNames.add(name);
          entries.push({
            ...keptEntry,
            reason: `${keptEntry.reason}. Deleted ${formatNames(names)} to free disk space`,
            ...(freed.success.bytes > 0 ? { bytesFreed: freed.success.bytes } : {}),
          });
        });
        const noteFreedInThread = Effect.suspend(() => {
          const shell = group.find((member) => member.id === thread.id);
          return shell === undefined || freedNames.size === 0
            ? Effect.void
            : noteFreed(shell, freedNames);
        });
        if (scratch) {
          progress.stage = "scratch";
          const threadIds = group.map((member) => member.id);
          const blocked =
            (yield* scratchKeepReason(worktreePath, threadIds, fileRules, false)) ??
            (yield* blockedSinceCheck(false));
          if (blocked !== null) return keep(blocked);
          const inspectedSince = yield* newMarker;
          const inspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
          if (inspection.reason !== null) return keep(inspection.reason);
          return yield* withRemovalLease(
            workspaceReserved,
            Effect.gen(function* () {
              // Walked again under the lease: a repository deleted with the folder is gone for good.
              const finalInspection = yield* measureWorktreeBounded(worktreePath, "plain-folder");
              if (finalInspection.reason !== null) return keep(finalInspection.reason);
              // The walk takes time, so the cheap checks run last, right before removal.
              const blockedWhileMeasuring =
                (yield* scratchKeepReason(worktreePath, threadIds, fileRules, true)) ??
                (yield* blockedSinceCheck(true));
              if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const hold = yield* deliveryHold;
              if (hold !== null) return keep(hold);
              const failure = yield* removeFolder(worktreePath, inspectedSince);
              if (failure?.includes(WORKTREE_CHANGED)) return keep(WORKTREE_CHANGED);
              if (failure !== undefined)
                return yield* new ScratchFolderRemovalError({ cause: failure });
              entries.push({
                ...entry,
                outcome: "removed",
                reason: sentence(removalReason),
                bytes: inspection.bytes,
              });
              // The stored path stays so the next turn recreates the folder, empty.
              yield* Effect.logInfo("storage cleanup removed scratch folder", {
                threadId: thread.id,
              });
            }),
          );
        }
        // `projectHead` is the project checkout's commit the merge or unchanged rule passed; null
        // when age, settling or deletion removes the folder whatever its commits. `mergedHead` is
        // set when that commit is on no branch and a merged pull request holds it. `trackedHeads`
        // are the tracked checkouts' commits whose merged pull requests passed the merge rule.
        const removeTaskFolder = Effect.fnUntraced(function* (
          taskFolder: TaskFolder,
          projectHead: string | null,
          mergedHead?: string,
          trackedHeads: ReadonlyMap<string, string> | null = null,
        ) {
          progress.stage = "task-folder";
          const blockedTaskFolder = yield* blockedSinceCheck();
          if (blockedTaskFolder !== null) return keep(blockedTaskFolder);
          const freeableCheckouts = new Map<string, string>();
          const keptChanged: Array<Parameters<typeof keepAndFree>> = [];
          yield* withRemovalLease(
            workspaceReserved,
            Effect.gen(function* () {
              const blockedSinceLease = yield* blockedSinceCheck(true);
              if (blockedSinceLease !== null) return keep(blockedSinceLease);
              if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
              const checkoutBytes = new Map<string, number | null>();
              const adminDirs = new Map<string, string>();
              // Each checkout passes the checks a single worktree does, or it stays.
              const result = yield* taskFolders.remove({
                root: taskFolder.root,
                force: false,
                forget: deleted,
                checkLayoutFiles: true,
                unattended: trigger === "automatic",
                resumeBranch: deleted ? undefined : thread.branch,
                projectCommands: TaskFolders.projectCommandsForLink(thread.linkOrigin),
                inspect: (checkout, phase) =>
                  worktreeAdminDir(checkout.worktreePath).pipe(
                    Effect.map((adminDir) => adminDirs.set(checkout.worktreePath, adminDir)),
                    Effect.ignore,
                    Effect.andThen(
                      inspectCheckout(
                        checkout.worktreePath,
                        taskFolder.root,
                        thread.projectId,
                        phase,
                        checkout.worktreePath === taskFolder.projectPath ? thread : undefined,
                        fileRules,
                        settingsChangedSinceCheck,
                        blockedSinceCheck(true).pipe(
                          Effect.orElseSucceed(() => "worktree ownership could not be verified"),
                        ),
                        deliveryHold,
                        projectHead === null
                          ? Effect.succeed(null)
                          : unshippedReason(taskFolder, checkout, projectHead, trackedHeads),
                        // Removed before the checkout holding them, which then sees their gitlinks gone.
                        new Set(
                          taskFolder.repositories
                            .filter((nested) => inside(checkout.worktreePath, nested.worktreePath))
                            .map((nested) =>
                              path
                                .relative(checkout.worktreePath, nested.worktreePath)
                                .split(path.sep)
                                .join("/"),
                            ),
                        ),
                        checkout.worktreePath === taskFolder.projectPath ? mergedHead : undefined,
                        newMarker,
                      ),
                    ),
                    Effect.tap((inspected) =>
                      Effect.sync(() => {
                        checkoutBytes.set(checkout.worktreePath, inspected.bytes);
                        if ("freeableAt" in inspected && inspected.freeableAt !== null)
                          freeableCheckouts.set(checkout.worktreePath, inspected.freeableAt);
                        else freeableCheckouts.delete(checkout.worktreePath);
                      }),
                    ),
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  ),
              });
              for (const removedPath of result.removed)
                entries.push({
                  ...entry,
                  path: removedPath,
                  outcome: "removed",
                  reason: sentence(removalReason),
                  bytes: checkoutBytes.get(removedPath) ?? null,
                });
              for (const keptCheckout of result.kept) {
                const checkedHead = freeableCheckouts.get(keptCheckout.path);
                if (checkedHead !== undefined) {
                  keptChanged.push([
                    keptCheckout.path,
                    keptCheckout.reason,
                    checkedHead,
                    undefined,
                    keptCheckout.path === taskFolder.projectPath ? mergedHead : undefined,
                  ]);
                  continue;
                }
                entries.push({
                  ...entry,
                  path: keptCheckout.path,
                  reason: sentence(keptCheckout.reason),
                });
                const adminDir = adminDirs.get(keptCheckout.path);
                if (adminDir !== undefined)
                  yield* noteLeftover(adminDir, { ...entry, path: keptCheckout.path });
              }
              if (result.kept.length > 0 && deleted && settings.worktreeOnDelete)
                kept.push(worktreePath);
              yield* gitManager.invalidateStatus(project.workspaceRoot);
              yield* Effect.logInfo("storage cleanup removed task folder", {
                threadId: thread.id,
                removed: result.removed.length,
                kept: result.kept.length,
              });
            }),
          );
          // After the lease: measuring packages takes time, and a starting turn waits on it.
          for (const checkout of keptChanged) yield* keepAndFree(...checkout);
          yield* noteFreedInThread;
        });
        if (taskFolder !== null && eligible) return yield* removeTaskFolder(taskFolder, null);
        // The merge and unchanged rules read the thread's branch in the project checkout.
        if (taskFolder !== null && !taskFolder.projectIsWorktree) return keep(notDueReason);
        // Only the task folder's root was checked above; its checkout may already be gone.
        if (taskFolder !== null && !(yield* fs.exists(worktreePath))) return;
        const checkoutKey = `${thread.projectId}\0${thread.branch}\0${worktreeKey}`;
        const dirtyReason = dirtyWorktrees.get(checkoutKey);
        if (dirtyReason !== undefined) return keep(dirtyReason);
        progress.stage = "repository";
        const pathReason = yield* worktreePathReason(worktreePath, worktreeKey);
        if (pathReason !== null) return keep(pathReason);
        for (const root of [project, ...snapshot.projects]) {
          if (yield* occupies(worktreePaths, root.workspaceRoot))
            return keep("contains a project checkout");
        }
        // Moving a project breaks its worktrees' Git link, which would read as a changed branch.
        if (!eligible && !(yield* fs.exists(path.resolve(project.workspaceRoot))))
          return keep("project folder is missing");
        const originalBranch = yield* gitWorkflow.currentBranch(worktreePath);
        const changed = yield* branchChanged(worktreePath, thread.branch);
        if (changed === "unborn") return keep("branch ref is missing");
        if (changed === "unfinished") return keep(UNFINISHED);
        // Only the merge rule can show that a detached commit on no branch survives removal.
        const detached = changed === "detached" && !eligible && settings.worktreeOnMerge;
        const keepChanged = Effect.gen(function* () {
          // A deleted owner cannot follow, so its remaining subagents stay on its branch.
          if (!deleted) yield* followBranch(worktreePath);
          return keep("repository or branch changed");
        });
        if (changed !== false && !detached) return yield* keepChanged;
        const keepNotDue = (reason: string) =>
          detached ? keepChanged : Effect.sync(() => keep(reason));
        const head = yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" });
        let trackedHeads: ReadonlyMap<string, string> | null = null;
        if (!eligible) {
          const repositoryCwd = path.resolve(project.workspaceRoot);
          const remotes = yield* git.execute({
            operation: "StorageCleanup.listRemotes",
            cwd: repositoryCwd,
            args: ["remote"],
          });
          const remote =
            remotes.stdout.trim() === ""
              ? null
              : yield* git.resolvePrimaryRemoteName(repositoryCwd);
          let branch: string | null | undefined;
          let defaultRef: string;
          // The project checkout has nothing of its own to ship and no pull request to wait for.
          let trackedPullRequests = false;
          if (remote === null) {
            if (!unchangedApplies)
              return yield* keepNotDue(
                settings.worktreeUnchanged
                  ? notDueReason
                  : "no remote is configured for merged-worktree cleanup",
              );
            const projectHead = yield* git.execute({
              operation: "StorageCleanup.resolveProjectBranch",
              cwd: repositoryCwd,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
            });
            if (projectHead.exitCode !== 0)
              return yield* keepNotDue("project branch is unavailable");
            defaultRef = trimAsciiWhitespace(projectHead.stdout);
            branch = defaultRef.slice("refs/heads/".length);
          } else {
            branch = yield* resolveDefaultBranch(repositoryCwd, remote);
            if (branch === null) return yield* keepNotDue("default branch is unavailable");
            defaultRef = `refs/remotes/${remote}/${branch}`;
            const refreshed =
              refreshedDefaultRefs.get(repositoryCwd) ??
              new Map<string, Exit.Exit<void, GitCommandError>>();
            let refresh = refreshed.get(defaultRef);
            progress.stage = refresh === undefined ? "refresh" : "cached-refresh";
            if (refresh === undefined) {
              refresh = yield* Effect.exit(
                git.fetchRemoteTrackingBranch({
                  cwd: repositoryCwd,
                  remoteName: remote,
                  remoteBranch: branch,
                }),
              );
              refreshed.set(defaultRef, refresh);
              refreshedDefaultRefs.set(repositoryCwd, refreshed);
            }
            yield* refresh;
          }
          progress.stage = "integration";
          const base = yield* git.resolveCommit({
            cwd: worktreePath,
            revision: defaultRef,
          });
          const ancestor = yield* git.execute({
            operation: "StorageCleanup.integratedBranch",
            cwd: worktreePath,
            args: ["merge-base", "--is-ancestor", head.commitSha, base.commitSha],
            allowNonZeroExit: true,
          });
          // A rebase or cherry-pick land rewrites SHAs; patch-equivalent commits still count.
          // Merge commits have no patch id, so `--cherry-pick` never drops them.
          const integrated =
            ancestor.exitCode === 0 ||
            (yield* git
              .execute({
                operation: "StorageCleanup.integratedPatches",
                cwd: worktreePath,
                args: [
                  "rev-list",
                  "--cherry-pick",
                  "--right-only",
                  `${base.commitSha}...${head.commitSha}`,
                ],
                allowNonZeroExit: true,
                appendTruncationMarker: true,
              })
              .pipe(
                Effect.map(
                  (result) =>
                    result.exitCode === 0 &&
                    !result.stdoutTruncated &&
                    trimAsciiWhitespace(result.stdout) === "",
                ),
              ));
          eligible = !detached && integrated && unchangedApplies;
          if (eligible)
            removalReason =
              remote === null
                ? "no commits beyond the project branch"
                : "no commits beyond the default branch";
          // A subagent's isolated branch ships through its parent's pull request or a direct
          // merge, never a pull request of its own, so a finished one counts once on the default.
          const subagentFinished =
            settings.worktreeOnMerge &&
            thread.lineage.relationshipToParent === "subagent" &&
            settledThread !== undefined;
          if (!eligible && !detached && integrated && remote !== null && subagentFinished) {
            eligible = true;
            removalReason = "work is on the default branch";
          }
          if (detached && remote !== null) {
            // A review checkout sits on the pull request's head, under a branch name of its own.
            const pullRequest = yield* gitManager.commitPullRequest({
              cwd: worktreePath,
              commit: head.commitSha,
            });
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: pullRequest?.headRef ?? "",
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated: false,
            });
            if (eligible) removalReason = "pull request was merged";
          } else if (
            !eligible &&
            remote !== null &&
            settings.worktreeOnMerge &&
            thread.branch !== null
          ) {
            const pullRequest = yield* gitManager.branchPullRequest(
              { cwd: worktreePath, branch: thread.branch },
              { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
            );
            const checkedOut =
              pullRequest?.state === "merged" &&
              pullRequest.headRef !== thread.branch &&
              (yield* gitManager.checkedOutPullRequest({
                cwd: worktreePath,
                branch: thread.branch,
                url: pullRequest.url,
              }));
            eligible = storageCleanupPullRequestMerged(pullRequest, {
              branch: thread.branch,
              defaultBranch: branch,
              headSha: head.commitSha,
              integrated,
              checkedOut,
            });
            if (eligible) removalReason = "pull request was merged";
            trackedPullRequests = !eligible && pullRequest === null && integrated;
          }
          // A task's pull request can be in a tracked repository while the project checkout has
          // no commits. Each tracked checkout with a pull request needs it merged at its HEAD.
          if (trackedPullRequests && thread.branch !== null && taskFolder !== null) {
            const merged = new Map<string, string>();
            let unmerged = false;
            for (const checkout of taskFolder.repositories) {
              if (!(yield* fs.exists(checkout.worktreePath))) continue;
              const checkoutRemotes = yield* git.execute({
                operation: "StorageCleanup.listRemotes",
                cwd: checkout.worktreePath,
                args: ["remote"],
              });
              if (checkoutRemotes.stdout.trim() === "") continue;
              unmerged = (yield* branchChanged(checkout.worktreePath, thread.branch)) !== false;
              if (unmerged) break;
              // Read before the lookup, so a commit made during it cannot pass as the merged one.
              const checkoutHead = (yield* git.resolveCommit({
                cwd: checkout.worktreePath,
                revision: "HEAD",
              })).commitSha;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: checkout.worktreePath, branch: thread.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
              );
              if (pullRequest === null) continue;
              const checkoutDefault =
                pullRequest.state === "merged"
                  ? yield* resolveDefaultBranch(
                      checkout.repositoryPath,
                      yield* git.resolvePrimaryRemoteName(checkout.repositoryPath),
                    )
                  : null;
              unmerged =
                checkoutDefault === null ||
                !storageCleanupPullRequestMerged(pullRequest, {
                  branch: thread.branch,
                  defaultBranch: checkoutDefault,
                  headSha: checkoutHead,
                  integrated: false,
                });
              if (unmerged) break;
              merged.set(checkout.worktreePath, checkoutHead);
            }
            if (!unmerged && merged.size > 0) {
              eligible = true;
              removalReason = "pull request was merged";
              trackedHeads = merged;
            }
          }
          // Squash and rebase merges leave a subagent's commits off the default branch, so
          // its work counts as shipped when a parent's merged pull request head contains it.
          if (!eligible && !detached && subagentFinished && remote !== null) {
            const seen = new Set<string>([thread.id]);
            let child: Pick<OrchestrationV2ThreadShell, "lineage"> = thread;
            while (!eligible && child.lineage.relationshipToParent === "subagent") {
              const parent = threadsById.get(child.lineage.parentThreadId!);
              if (parent === undefined || seen.has(parent.id)) break;
              seen.add(parent.id);
              child = parent;
              if (parent.branch === null || parent.branch === thread.branch) continue;
              const pullRequest = yield* gitManager.branchPullRequest(
                { cwd: worktreePath, branch: parent.branch },
                { refresh: true, retryFailure: trigger === "manual", includeHeadRepository: true },
              );
              const headSha = pullRequest?.headSha;
              if (
                pullRequest?.state !== "merged" ||
                pullRequest.baseRef !== branch ||
                typeof headSha !== "string" ||
                !/^[0-9a-f]{40,64}$/i.test(headSha)
              )
                continue;
              const shipped = yield* git.execute({
                operation: "StorageCleanup.shippedThroughParent",
                cwd: worktreePath,
                args: ["merge-base", "--is-ancestor", head.commitSha, headSha],
                allowNonZeroExit: true,
              });
              eligible = shipped.exitCode === 0;
              if (eligible) removalReason = "parent's pull request was merged";
            }
          }
          if (!eligible && remote === null)
            return yield* keepNotDue(
              integrated ? notDueReason : "has commits beyond the project branch",
            );
        }
        if (!eligible) return yield* keepNotDue(notDueReason);
        const mergedHead = detached ? head.commitSha : undefined;
        if (taskFolder !== null)
          return yield* removeTaskFolder(taskFolder, head.commitSha, mergedHead, trackedHeads);
        // Its missing files would count as local changes and keep it forever.
        const stoppedAdminDir = Option.getOrNull(yield* linkedAdminDir(worktreePath));
        if (
          stoppedAdminDir !== null &&
          (yield* fs.exists(path.join(stoppedAdminDir, REMOVAL_MARK)))
        )
          yield* withWorkspaceLease(
            worktreePath,
            undoStoppedRemoval(worktreePath, stoppedAdminDir),
          );
        // A full status walks the whole checkout, so only a removable worktree pays for it.
        progress.stage = "local-changes";
        const changes = yield* localChangesReason(worktreePath, fileRules);
        if (changes !== null) {
          dirtyWorktrees.set(checkoutKey, changes);
          if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
          yield* keepAndFree(worktreePath, changes, head.commitSha, thread.branch, mergedHead);
          return yield* noteFreedInThread;
        }
        const privateCommits = yield* privateCommitsReason(worktreePath);
        if (privateCommits !== null) return keep(privateCommits);
        if (fileRules.keepSubmodules) {
          // Known before the walk below, so a worktree that stays is not measured every hour.
          const { reason } = yield* submoduleRemoval(worktreePath, fileRules, undefined, true);
          if (reason !== null) return keep(reason);
        }
        progress.stage = "activity";
        const blocked = yield* blockedSinceCheck();
        if (blocked !== null) return keep(blocked);
        // Inspect before the lease; provider startup must not wait for directory traversal.
        progress.stage = "inspection";
        const inspectedSince = yield* newMarker;
        const inspection = yield* trigger === "automatic"
          ? inspectAutomaticWorktree(worktreePath, worktreeKey, progress)
          : measureWorktree(worktreePath, true);
        if (inspection.reason === NO_INSPECTION_CAPACITY)
          return keep(inspection.reason, "capacity");
        if (inspection.reason === STALLED_INSPECTION) return keep(inspection.reason, "stalled");
        if (inspection.reason !== null) return keep(inspection.reason);
        const bytes = inspection.bytes;
        progress.stage = "recheck";
        yield* withRemovalLease(
          workspaceReserved,
          Effect.gen(function* () {
            const pathReason = yield* worktreePathReason(worktreePath, worktreeKey);
            if (pathReason !== null) return keep(pathReason);
            if (
              !("identity" in inspection) ||
              inspection.identity !== directoryIdentity(yield* fs.lstat(worktreePath))
            )
              return keep("worktree was replaced since inspection");
            if (yield* branchChanged(worktreePath, thread.branch, mergedHead))
              return keep("repository or branch changed since check");
            if (
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
              head.commitSha
            )
              return keep("commit changed since check");
            const delivered = checkoutDelivered(git, worktreePath, "remove", thread, {
              expectedHead: head.commitSha,
              projectId: thread.projectId,
              manager: gitManager,
            });
            const registered = yield* registrationGuard(worktreePath);
            if (!(yield* delivered)) return keep(UNDELIVERED);
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const changesBeforeSubmodules = yield* localChangesReason(worktreePath, fileRules);
            if (changesBeforeSubmodules !== null) return keep(changesBeforeSubmodules);
            const submodules = yield* submoduleRemoval(worktreePath, fileRules);
            if (submodules.reason !== null) return keep(submodules.reason);
            const repository = yield* worktreeRepository(worktreePath);
            const adminDir = yield* worktreeAdminDir(worktreePath);
            const blockedWhileMeasuring = yield* blockedSinceCheck(true);
            if (blockedWhileMeasuring !== null) return keep(blockedWhileMeasuring);
            if (
              pathKey(yield* fs.realPath(worktreePath)) !== worktreeKey ||
              inspection.identity !== directoryIdentity(yield* fs.lstat(worktreePath))
            )
              return keep("worktree was replaced since inspection");
            const finalModules = yield* submoduleRemoval(worktreePath, fileRules, undefined, true);
            if (finalModules.reason !== null) return keep(finalModules.reason);
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings and numbers.
            if (JSON.stringify(finalModules) !== JSON.stringify(submodules))
              return keep("gitlinks changed since inspection");
            if (inspection.identity !== directoryIdentity(yield* fs.lstat(worktreePath)))
              return keep("worktree was replaced since inspection");
            if (yield* settingsChangedSinceCheck) return keep("settings changed since check");
            const latest =
              (yield* blockedSinceCheck(true)) ??
              (yield* worktreePathReason(worktreePath, worktreeKey));
            if (latest !== null) return keep(latest);
            if (
              (yield* branchChanged(worktreePath, thread.branch, mergedHead)) ||
              (yield* gitWorkflow.currentBranch(worktreePath)) !== originalBranch ||
              (yield* worktreeAdminDir(worktreePath)) !== adminDir ||
              (yield* worktreeRepository(worktreePath)) !== repository ||
              (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
                head.commitSha ||
              inspection.identity !== directoryIdentity(yield* fs.lstat(worktreePath)) ||
              (yield* settingsChangedSinceCheck)
            )
              return keep("checkout changed during inspection");
            const hold = yield* deliveryHold;
            if (hold !== null) return keep(hold);
            if (!("verifyFiles" in finalModules) || !finalModules.verifyFiles)
              return keep("submodules could not be inspected");
            const files = finalModules.verifyFiles();
            const beforeRemove = Effect.gen(function* () {
              if (!(yield* delivered)) return UNDELIVERED;
              if (
                pathKey(yield* fs.realPath(worktreePath)) !== worktreeKey ||
                inspection.identity !== directoryIdentity(yield* fs.lstat(worktreePath))
              )
                return "worktree was replaced";
              const changes = yield* files;
              if (changes !== null) return changes;
              if (
                (yield* git.resolveCommit({ cwd: worktreePath, revision: "HEAD" })).commitSha !==
                  head.commitSha ||
                (yield* branchChanged(worktreePath, thread.branch, mergedHead)) ||
                !(yield* registered) ||
                (yield* settingsChangedSinceCheck)
              )
                return "checkout or settings changed";
              return (yield* privateCommitsReason(worktreePath)) ?? (yield* deliveryHold);
            }).pipe(Effect.orElseSucceed(() => "checkout could not be verified"));
            progress.stage = "removal";
            let refused: string | null = null;
            const removal = removeLinkedWorktree({
              inspectedSince,
              beforeRemove: beforeRemove.pipe(
                Effect.tap((reason) =>
                  Effect.sync(() => {
                    refused = reason;
                  }),
                ),
              ),
              operation: "StorageCleanup.cleanupGit",
              cwd: repository,
              worktreePath,
              // Git requires force for submodules; recursive checks above cannot make removal atomic.
              force: submodules.force,
              execute: git.execute,
              run: cleanupGit,
            });
            const removed = yield* (
              deleted
                ? removal
                : git.removeKeepingHead({ path: worktreePath, branch: thread.branch }, removal)
            ).pipe(
              Effect.as(true),
              Effect.catch((cause) => {
                if (isGitCommandError(cause) && cause.detail.includes(WORKTREE_CHANGED))
                  refused = WORKTREE_CHANGED;
                return refused !== null
                  ? Effect.succeed(false)
                  : noteLeftover(adminDir, entry).pipe(Effect.andThen(Effect.fail(cause)));
              }),
            );
            if (!removed) return keep(refused ?? "worktree changed during inspection");
            entries.push({ ...entry, outcome: "removed", reason: sentence(removalReason), bytes });
            yield* gitManager.invalidateStatus(project.workspaceRoot);
            // The thread's branch and path, and the head kept above, let a resume recreate it.
            yield* Effect.logInfo("storage cleanup removed worktree", { threadId: thread.id });
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              ...entry,
              outcome: "failed",
              reason: cleanupFailureReason(error),
            });
            countStage(progress.failures, progress.stage);
            if (deleted && settings.worktreeOnDelete) kept.push(worktreePath);
            yield* Effect.logWarning("storage cleanup failed for worktree", {
              threadId: thread.id,
              error,
            });
          }),
        ),
      );
    }
    progress.stage = "orphan-report";
    // This only reports, so a path on a stalled volume must not hold up later sweeps.
    const orphans = yield* reportOrphanWorktrees(
      roots,
      yield* projectStore.list({ includeDeleted: true }),
      entries,
      scratchRoot,
      trigger,
    ).pipe(Effect.timeoutOption("2 minutes"));
    if (Option.isNone(orphans))
      yield* Effect.logWarning("storage cleanup stopped looking for unused worktrees");
    return { waiting, kept };
  });

  type Owner = { threadId: ThreadId; parentThreadId: ThreadId | null };
  // Re-import takes the same thread lock. Follow-up commands lock parents before children.
  const withOwnerLocks = <A, E, R>(owners: Owner[], effect: Effect.Effect<A, E, R>) => {
    const pending = new Map(owners.map((owner) => [owner.threadId, owner]));
    const ordered: ThreadId[] = [];
    for (const id of [...pending.keys()].sort()) {
      const chain: ThreadId[] = [];
      let owner = pending.get(id);
      while (owner) {
        pending.delete(owner.threadId);
        chain.push(owner.threadId);
        owner = owner.parentThreadId === null ? undefined : pending.get(owner.parentThreadId);
      }
      ordered.push(...chain.reverse());
    }
    return ordered.reduceRight((locked, id) => threadCommands.withLock(id, locked), effect);
  };

  // A deleted thread's base provider log is never rotated, so only its tombstone marks it as expired.
  const deletedThreadProviderLogs = Effect.fn("StorageCleanup.deletedThreadProviderLogs")(
    function* (logsRoot: string) {
      const rows = yield* sql<Owner & { deleted: number }>`
        SELECT thread_id AS "threadId", 0 AS deleted, NULL AS "parentThreadId"
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_project_settled_idx
        WHERE deleted_at IS NULL
        UNION ALL
        SELECT thread_id, 1, CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_deleted_idx
        WHERE deleted_at IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);
      const relative = (threadId: string) =>
        path.relative(logsRoot, providerThreadLogPath(config.providerEventLogPath, threadId));
      // Thread ids that normalize to the same file name keep it while any of them is live.
      const live = new Set(rows.filter((row) => !row.deleted).map((row) => relative(row.threadId)));
      return Map.groupBy(
        rows.filter((row) => row.deleted && !live.has(relative(row.threadId))),
        (row) => relative(row.threadId),
      );
    },
  );

  const cleanFiles = Effect.fn("StorageCleanup.cleanFiles")(function* (
    root: string,
    days: number | null,
    now: number,
    rotatedLogs: boolean,
    removed: { files: number; bytes: number },
  ) {
    if (days === null || !(yield* fs.exists(root))) return removed;
    const deletedThreadLogs = rotatedLogs ? yield* deletedThreadProviderLogs(root) : undefined;
    const expiredLogs: string[] = [];
    const logOwners = new Map<ThreadId, Owner>();
    // A symlinked parent (a linked T3 home) is fine; a symlinked folder is not.
    const realRoot = yield* fs.realPath(root);
    const realParent = yield* fs.realPath(path.dirname(root));
    if (realRoot !== path.join(realParent, path.basename(root))) return removed;
    const expired = (stat: FileSystem.File.Info) =>
      Option.exists(stat.mtime, (modified) => modified.getTime() < now - days * DAY_MS);
    const remove = Effect.fn("StorageCleanup.removeFile")(function* (
      target: string,
      stat: FileSystem.File.Info,
    ) {
      const current = (yield* settingsService.getSettings).storageCleanup;
      if ((rotatedLogs ? current.logsAfterDays : current.browserArtifactsAfterDays) !== days)
        return false;
      yield* fs.remove(target);
      removed.files++;
      removed.bytes += reclaimableFileBytes(stat);
      return true;
    });
    const visit = Effect.fn("StorageCleanup.visitFiles")(function* (
      directory: string,
    ): Effect.fn.Return<void, PlatformError.PlatformError | ServerSettingsError> {
      for (const { name, type } of yield* fs.readDirectoryEntries(directory)) {
        const target = path.join(directory, name);
        if (!inside(realRoot, target)) continue;
        const owners = deletedThreadLogs?.get(path.relative(realRoot, target));
        const eligibleFile =
          !rotatedLogs || /\.(?:log|ndjson)\.\d+$/.test(name) || owners !== undefined;
        if (type === "SymbolicLink" || (type === "File" && !eligibleFile)) continue;
        const stat = yield* fs.lstat(target);
        if (stat.type === "SymbolicLink") continue;
        if ((yield* fs.realPath(target)) !== target) continue;
        if (stat.type === "Directory" && rotatedLogs) {
          yield* visit(target);
        } else if (stat.type === "File" && eligibleFile && expired(stat)) {
          if (owners) {
            expiredLogs.push(target);
            for (const owner of owners) logOwners.set(owner.threadId, owner);
          } else if (!(yield* remove(target, stat))) return;
        }
      }
    });
    yield* visit(realRoot);
    if (expiredLogs.length > 0) {
      yield* withOwnerLocks(
        [...logOwners.values()],
        Effect.gen(function* () {
          const current = yield* deletedThreadProviderLogs(root);
          for (const target of expiredLogs) {
            // Leave newly colliding owners for the next sweep unless we locked them all.
            const owners = current.get(path.relative(realRoot, target));
            if (!owners?.every((owner) => logOwners.has(owner.threadId))) continue;
            const stat = yield* fs
              .lstat(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (stat?.type !== "File" || !expired(stat)) continue;
            const real = yield* fs
              .realPath(target)
              .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
            if (real === target && !(yield* remove(target, stat))) return;
          }
        }),
      );
    }
    return removed;
  });

  const reportRef = yield* SubscriptionRef.make<StorageCleanupReport | null>(null);
  // Rows leave in short transactions so a large backlog never holds the writer for long.
  const CHECKPOINT_ROW_BATCH_SIZE = 50;
  const cleanCheckpointRefs = Effect.fn("StorageCleanup.cleanCheckpointRefs")(function* () {
    // Forks display their source history even after its thread is deleted. Keep
    // that ancestry, including deleted intermediate forks and archived children.
    const candidates = sql<{
      threadId: ThreadId;
      parentThreadId: ThreadId | null;
      deletedAt: string;
      worktreePath: string | null;
      workspaceRoot: string | null;
      scopeId: string | null;
      cwd: string | null;
      repositoryScope: number | null;
    }>`
      WITH RECURSIVE retained_checkpoint_threads(thread_id) AS MATERIALIZED (
        -- Only deleted threads are cleaned, so seed from what live run forks show.
        SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND (CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
        UNION
        SELECT CASE WHEN json_valid(t.payload_json)
          THEN CASE WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
            THEN json_extract(t.payload_json, '$.forkedFrom.threadId') END
          -- A damaged fork row no longer names its source, but the transfer that made the fork does.
          ELSE (
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.type = 'fork' AND transfer.target_thread_id = t.thread_id
          ) END
        FROM orchestration_v2_projection_threads t
        JOIN retained_checkpoint_threads retained ON retained.thread_id = t.thread_id
      )
      SELECT t.thread_id AS "threadId", t.deleted_at AS "deletedAt",
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
        json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
        p.workspace_root AS "workspaceRoot", s.scope_id AS "scopeId",
        json_extract(s.payload_json, '$.cwd') AS cwd,
        json_type(s.payload_json, '$.repositoryPath') = 'text' AS "repositoryScope"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes s
        ON s.thread_id = t.thread_id AND json_valid(s.payload_json)
      WHERE t.deleted_at IS NOT NULL
        -- One unreadable row must not fail the sweep for every other deleted thread.
        AND json_valid(t.payload_json)
        AND t.thread_id NOT IN (
          SELECT thread_id FROM retained_checkpoint_threads WHERE thread_id IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox e
          WHERE e.thread_id = t.thread_id AND e.status IN ('pending', 'running')
        )
    `.pipe(NodeSqliteClient.readOnly);
    const rows = yield* candidates;
    const deletedAt = new Map(rows.map((row) => [row.threadId, row.deletedAt]));
    const stillEligible = candidates.pipe(
      Effect.map((current) => {
        const ids = new Set<ThreadId>();
        for (const row of current) {
          if (deletedAt.get(row.threadId) === row.deletedAt) ids.add(row.threadId);
        }
        return ids;
      }),
    );
    const targets = new Map<string, Set<string>>();
    // A scope's rows are the only record of its ref prefix, so they go only once a complete
    // listing of the repository holding its refs has been cleaned. Git answers from an enclosing
    // repository when a nested one is gone, so that repository must be the checkout rooted at
    // the scope's cwd or, for a thread worktree that no longer exists, at the project's.
    const ownerByPrefix = new Map<string, Owner>();
    const ownerByScope = new Map<string, Owner>();
    const scopeIdByPrefix = new Map<string, string>();
    const checkouts = new Map<string, Array<{ scopeId: string; removedWorktree: string | null }>>();
    const cleanedScopeIds = new Set<string>();
    for (const row of rows) {
      // Derive ownership from tombstones, never from absence in this database:
      // another T3 home can own refs in the same Git repository.
      const prefixes = [`refs/t3/checkpoints/${Base64Url.encode(row.threadId)}/turn/`];
      if (row.scopeId !== null) {
        prefixes.push(
          (yield* checkpointRefForScopeOrdinal({
            scopeId: CheckpointScopeId.make(row.scopeId),
            ordinalWithinScope: 0,
          })).slice(0, -1),
        );
        scopeIdByPrefix.set(prefixes[1]!, row.scopeId);
        ownerByScope.set(row.scopeId, row);
        if (row.cwd !== null && !isWslSharePath(row.cwd)) {
          const scopeCwd = path.resolve(row.cwd);
          const own = checkouts.get(scopeCwd) ?? [];
          own.push({ scopeId: row.scopeId, removedWorktree: null });
          checkouts.set(scopeCwd, own);
          if (
            !row.repositoryScope &&
            row.worktreePath !== null &&
            row.workspaceRoot !== null &&
            !isWslSharePath(row.workspaceRoot) &&
            path.resolve(row.worktreePath) === scopeCwd
          ) {
            const root = path.resolve(row.workspaceRoot);
            const shared = checkouts.get(root) ?? [];
            shared.push({ scopeId: row.scopeId, removedWorktree: scopeCwd });
            checkouts.set(root, shared);
          }
        }
      }
      for (const prefix of prefixes) ownerByPrefix.set(prefix, row);
      // A worktree may already be gone; its refs live in the shared repository.
      for (const cwd of [row.cwd, row.worktreePath, row.workspaceRoot]) {
        if (cwd === null || isWslSharePath(cwd)) continue;
        const key = path.resolve(cwd);
        const owned = targets.get(key) ?? new Set<string>();
        for (const prefix of prefixes) owned.add(prefix);
        targets.set(key, owned);
      }
    }
    const repositories = new Map<
      string,
      { cwd: string; prefixes: Set<string>; scopeIds: Set<string> }
    >();
    for (const [cwd, prefixes] of targets) {
      yield* Effect.gen(function* () {
        if (!(yield* fs.exists(cwd))) return;
        const result = yield* git.execute({
          operation: "StorageCleanup.checkpointRepository",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
        });
        if (result.exitCode !== 0) return;
        const commonDir = yield* fs.realPath(result.stdout.trim());
        const repository = repositories.get(commonDir) ?? {
          cwd,
          prefixes: new Set<string>(),
          scopeIds: new Set<string>(),
        };
        for (const prefix of prefixes) repository.prefixes.add(prefix);
        repositories.set(commonDir, repository);
        const scopes = checkouts.get(cwd);
        if (scopes === undefined) return;
        const root = yield* git.execute({
          operation: "StorageCleanup.checkpointCheckoutRoot",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--show-toplevel"],
          allowNonZeroExit: true,
        });
        if (root.exitCode !== 0 || root.stdoutTruncated) return;
        if ((yield* fs.realPath(root.stdout.trim())) !== (yield* fs.realPath(cwd))) return;
        for (const { scopeId, removedWorktree } of scopes) {
          if (removedWorktree === null || !(yield* fs.exists(removedWorktree)))
            repository.scopeIds.add(scopeId);
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository inspection failed", { cause }),
        ),
      );
    }
    for (const [commonDir, { cwd, prefixes, scopeIds }] of repositories) {
      // Small sets of deleted scopes need not enumerate active threads' refs.
      // For large sets, retain the single broad query rather than spawning
      // multiple Git processes or building an unbounded command line.
      const patterns =
        prefixes.size <= 64
          ? [...prefixes].map((prefix) => prefix.slice(0, -1))
          : ["refs/t3/checkpoints/", "refs/t3/orchestration-v2/checkpoints/"];
      // Live threads' refs can outgrow any output cap, so keep only owned refs as lines arrive.
      const ownedRefs: string[] = [];
      const result = yield* git
        .execute({
          operation: "StorageCleanup.listCheckpointRefs",
          cwd,
          args: ["for-each-ref", "--format=%(refname)", ...patterns],
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          progress: {
            onStdoutLine: (ref) => {
              if (prefixes.has(ref.slice(0, ref.lastIndexOf("/") + 1))) ownedRefs.push(ref);
              return Effect.void;
            },
          },
        })
        .pipe(
          Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
        );
      if (!result) continue;
      const owners = [...prefixes].map((prefix) => ownerByPrefix.get(prefix)!);
      yield* Effect.gen(function* () {
        const current = yield* stillEligible;
        for (const prefix of prefixes) {
          if (!current.has(ownerByPrefix.get(prefix)!.threadId)) prefixes.delete(prefix);
        }
        yield* CheckpointCaptureIndex.removeForScopes(fs, path, commonDir, prefixes);
        const refs = ownedRefs.filter((ref) => {
          const ordinalStart = ref.lastIndexOf("/") + 1;
          return (
            prefixes.has(ref.slice(0, ordinalStart)) &&
            (/^(0|[1-9]\d*)$/.test(ref.slice(ordinalStart)) ||
              (scopeIdByPrefix.has(ref.slice(0, ordinalStart)) &&
                /^[1-9]\d*-(?:refused-)?start$/.test(ref.slice(ordinalStart))))
          );
        });
        if (refs.length > 0) {
          yield* git.execute({
            operation: "StorageCleanup.deleteCheckpointRefs",
            cwd,
            // Remove a symbolic checkpoint itself, never its branch/tag target.
            args: ["-c", "core.hooksPath=/dev/null", "update-ref", "--no-deref", "-z", "--stdin"],
            stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
          });
          yield* Effect.logInfo("storage cleanup removed checkpoint refs", {
            refCount: refs.length,
          });
        }
        for (const scopeId of scopeIds) {
          if (current.has(ownerByScope.get(scopeId)!.threadId)) cleanedScopeIds.add(scopeId);
        }
        // Refs found here prove this repository held the scope, wherever its cwd sat in it.
        for (const ref of refs) {
          const scopeId = scopeIdByPrefix.get(ref.slice(0, ref.lastIndexOf("/") + 1));
          if (scopeId !== undefined) cleanedScopeIds.add(scopeId);
        }
      }).pipe(
        (effect) => withOwnerLocks(owners, effect),
        Effect.catch((cause) => Effect.logWarning("checkpoint ref cleanup failed", { cause })),
      );
    }
    if (cleanedScopeIds.size === 0) return;
    const scopes = [...cleanedScopeIds];
    yield* withOwnerLocks(
      scopes.map((scope) => ownerByScope.get(scope)!),
      Effect.flatMap(stillEligible, (current) =>
        deleteCheckpointRows(
          scopes.filter((scope) => current.has(ownerByScope.get(scope)!.threadId)),
        ),
      ),
    );
  });
  const deleteCheckpointRows = Effect.fn("StorageCleanup.deleteCheckpointRows")(function* (
    cleaned: string[],
  ) {
    for (let start = 0; start < cleaned.length; start += CHECKPOINT_ROW_BATCH_SIZE) {
      const batch = cleaned.slice(start, start + CHECKPOINT_ROW_BATCH_SIZE);
      const stillDeleted = (table: string) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads t
        WHERE t.thread_id = ${sql(table)}.thread_id AND t.deleted_at IS NOT NULL
      )`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoints
            WHERE ${sql.in("scope_id", batch)}
              AND ${stillDeleted("orchestration_v2_projection_checkpoints")}
          `;
          yield* sql`
            DELETE FROM orchestration_v2_projection_checkpoint_scopes
            WHERE ${sql.in("scope_id", batch)}
              AND ${stillDeleted("orchestration_v2_projection_checkpoint_scopes")}
          `;
        }),
      );
      yield* Effect.yieldNow;
    }
  });
  // Only deleted threads' worktrees wait on session stops: any stop while one waits, or a stop inside one kept for another reason.
  // A deletion stays pending until a sweep that started after it finishes.
  let deletedWorktreeWaits = true;
  let keptDeletedWorktrees: ReadonlyArray<string> = [];
  let deletions = 0;
  let sweptDeletions = 0;
  const sweep = Effect.fn("StorageCleanup.sweep")(function* (
    trigger: StorageCleanupReport["trigger"],
    progress = sweepProgress(),
  ) {
    const deletionsAtStart = deletions;
    const now = yield* Clock.currentTimeMillis;
    const serverSettings = yield* settingsService.getSettings;
    const settings = serverSettings.storageCleanup;
    const entries: StorageCleanupReportEntry[] = [];
    progress.stage = "checkpoints";
    yield* cleanCheckpointRefs().pipe(
      Effect.catch((cause) => {
        countStage(progress.failures, progress.stage);
        return Effect.logWarning("checkpoint ref cleanup failed", { cause });
      }),
    );
    progress.stage = "leftovers";
    yield* reportLeftovers(entries).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: `Could not read the record of leftover git metadata: ${cleanupFailureReason(error)}`,
            path: leftoversPath,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          countStage(progress.failures, progress.stage);
          yield* Effect.logWarning("storage cleanup could not read leftover git metadata", {
            error,
          });
        }),
      ),
    );
    progress.stage = "worktrees";
    const deletedWorktrees = yield* cleanWorktrees(
      serverSettings,
      now,
      entries,
      trigger,
      progress,
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          entries.push({
            kind: "worktree",
            outcome: "failed",
            reason: cleanupFailureReason(error),
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: null,
            files: null,
          });
          countStage(progress.failures, progress.stage);
          yield* Effect.logWarning("worktree cleanup failed", { error });
          return { waiting: true, kept: [] };
        }),
      ),
    );
    deletedWorktreeWaits = deletedWorktrees.waiting;
    keptDeletedWorktrees = deletedWorktrees.kept;
    sweptDeletions = deletionsAtStart;
    for (const category of [
      {
        kind: "browser-artifacts" as const,
        root: config.browserArtifactsDir,
        days: settings.browserArtifactsAfterDays,
        label: "browser artifacts",
        singularLabel: "browser artifact",
      },
      {
        kind: "logs" as const,
        root: config.logsDir,
        days: settings.logsAfterDays,
        label: "rotated logs",
        singularLabel: "rotated log",
      },
    ]) {
      if (category.days === null) continue;
      progress.stage = category.kind;
      const removed = { files: 0, bytes: 0 };
      yield* cleanFiles(category.root, category.days, now, category.kind === "logs", removed).pipe(
        Effect.map(({ files, bytes }) =>
          entries.push({
            kind: category.kind,
            outcome: files > 0 ? "removed" : "kept",
            reason:
              files === 0
                ? "No expired files"
                : `Removed ${files} ${files === 1 ? category.singularLabel : category.label}`,
            path: null,
            projectPath: null,
            threadId: null,
            threadTitle: null,
            bytes: files > 0 ? bytes : null,
            files: files > 0 ? files : null,
          }),
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            entries.push({
              kind: category.kind,
              outcome: "failed",
              reason: cleanupFailureReason(error),
              path: null,
              projectPath: null,
              threadId: null,
              threadTitle: null,
              bytes: removed.files > 0 ? removed.bytes : null,
              files: removed.files > 0 ? removed.files : null,
            });
            countStage(progress.failures, progress.stage);
            yield* Effect.logWarning("storage file cleanup failed", { kind: category.kind, error });
          }),
        ),
      );
    }
    const counts = { removed: 0, kept: 0, failed: 0 };
    let bytesFreed = 0;
    for (const entry of entries) {
      counts[entry.outcome]++;
      bytesFreed += entry.bytesFreed ?? (entry.outcome === "kept" ? 0 : (entry.bytes ?? 0));
    }
    const priority = (entry: StorageCleanupReportEntry) =>
      entry.outcome === "failed"
        ? 0
        : entry.outcome === "removed" || entry.bytesFreed !== undefined
          ? 1
          : entry.kind === "worktree" && entry.threadId === null
            ? 2
            : 3;
    const latestReport: StorageCleanupReport = {
      trigger,
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      finishedAt: DateTime.formatIso(yield* DateTime.now),
      entries: entries.sort((a, b) => priority(a) - priority(b)).slice(0, REPORT_ENTRY_LIMIT),
      counts,
      bytesFreed,
      omittedCount: Math.max(0, entries.length - REPORT_ENTRY_LIMIT),
    };
    progress.stage = "report";
    yield* SubscriptionRef.set(reportRef, latestReport);
    return latestReport;
  });
  const automaticSweep = Effect.gen(function* () {
    const progress = sweepProgress();
    const snapshot = () => ({
      ...progress,
      holds: { ...progress.holds },
      failures: { ...progress.failures },
    });
    yield* Effect.logInfo("automatic storage cleanup started");
    yield* Effect.sleep("1 minute").pipe(
      Effect.andThen(
        Effect.suspend(() => Effect.logInfo("automatic storage cleanup progress", snapshot())),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    return yield* sweep("automatic", progress).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.logInfo("automatic storage cleanup finished", {
              ...snapshot(),
              counts: exit.value.counts,
            })
          : Effect.logWarning("automatic storage cleanup stopped", snapshot()),
      ),
    );
  }).pipe(Effect.scoped);
  const automaticSweepQueued = yield* Ref.make(false);
  const worker = yield* makeDrainableWorker(
    (completion: Deferred.Deferred<StorageCleanupReport, ServerSettingsError> | undefined) =>
      (completion === undefined ? Ref.set(automaticSweepQueued, false) : Effect.void).pipe(
        Effect.andThen(completion === undefined ? automaticSweep : sweep("manual")),
        Effect.exit,
        Effect.flatMap((exit) =>
          completion === undefined
            ? Effect.void
            : Deferred.done(completion, exit).pipe(Effect.asVoid),
        ),
      ),
  );
  const requestSweep = Ref.getAndSet(automaticSweepQueued, true).pipe(
    Effect.flatMap((queued) => (queued ? Effect.void : worker.enqueue(undefined))),
  );
  const runNow = Effect.gen(function* () {
    const completion = yield* Deferred.make<StorageCleanupReport, ServerSettingsError>();
    yield* worker.enqueue(completion);
    return yield* Deferred.await(completion);
  });

  const start = Effect.fn("StorageCleanup.start")(function* () {
    const changes = yield* settingsService.subscribeChanges;
    const events = engine.streamReactorEvents("lifecycle");
    let lastSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    yield* forkParked(
      requestSweep.pipe(
        Effect.andThen(worker.drain),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      Stream.runForEach(changes, (settings) => {
        if (
          Equal.equals(settings.storageCleanup, lastSettings.storageCleanup) &&
          Equal.equals(settings.worktreeCleanup, lastSettings.worktreeCleanup) &&
          sameProjectWorktreePolicies(settings, lastSettings)
        )
          return Effect.void;
        lastSettings = settings;
        return requestSweep;
      }),
    );
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type === "thread.deleted") deletions++;
        else if (
          event.type !== "provider-session.updated" ||
          (event.payload.status !== "stopped" && event.payload.status !== "error")
        )
          return Effect.void;
        else if (!deletedWorktreeWaits && deletions === sweptDeletions) {
          const cwd = pathKey(event.payload.cwd);
          if (
            !keptDeletedWorktrees.some(
              (worktreePath) => pathKey(worktreePath) === cwd || inside(worktreePath, cwd),
            )
          )
            return Effect.void;
        }
        if (event.type === "thread.deleted") return requestSweep;
        if (!anyWorktreePolicy(lastSettings, (rules) => rules.worktreeOnDelete)) return Effect.void;
        return event.type === "provider-session.updated" && event.payload.status === "error"
          ? providerSessions
              .isLive(event.payload.id)
              .pipe(Effect.flatMap((live) => (live ? Effect.void : requestSweep)))
          : requestSweep;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Storage cleanup event stream failed", { cause }),
        ),
      ),
    );
  });
  yield* start();
  return StorageCleanup.of({
    runNow,
    latestReport: SubscriptionRef.get(reportRef),
    reports: SubscriptionRef.changes(reportRef),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(StorageCleanup, make);
