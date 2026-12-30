import { launchActive, launchPending } from "../workspace/launchClaims.ts";
import { canonicalize, overlaps, withBindingReservation } from "../workspace/workspaceLease.ts";
import type { ResolvedTarget } from "../pullRequest/pullRequestTarget.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import {
  CommandId,
  ProjectId,
  ThreadId,
  type MessageId,
  type RunId,
  type ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2WorkflowOrigin,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadLaunchInput,
  type ThreadGroup,
  linkOriginIsFenced,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  TASK_FOLDER_DEFAULT_REPOSITORIES_MAX,
  TaskFolderError,
} from "@t3tools/contracts/workspaceFolders";
import { WORKTREE_SETUP_STAGE_ORDER } from "@t3tools/contracts/worktreeSetup";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { isProcessAlive } from "../serverRuntimeState.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  branchNameFromTitle,
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  formatGeneratedBranchName,
  isTemporaryWorktreeBranch,
  resolveBranchNameSuffix,
} from "@t3tools/shared/git";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

export type ThreadLaunchWorkspaceStrategy =
  | { readonly type: "root"; readonly branch?: string | undefined }
  | {
      readonly type: "existing_worktree";
      readonly worktreePath: string;
      readonly branch?: string | undefined;
    }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string | undefined;
      readonly startFromOrigin?: boolean | undefined;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
      readonly discoveredOptional?: boolean | undefined;
    };

export interface ThreadLaunchInitialMessage {
  readonly messageId?: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?:
    | import("@t3tools/contracts/composerContext").OrchestrationMessageContext
    | undefined;
  /** Ask the first run for a result as data matching this JSON Schema. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
}

export interface ThreadLaunchInput {
  readonly commandId: CommandId;
  readonly threadId?: ThreadId;
  readonly reuseExistingThread?: boolean;
  readonly projectCheckStartedAt?: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly reviewPullRequest?: ResolvedTarget;
  readonly generateTitle?: boolean;
  /** The caller chose `title`, so a first message keeps it. */
  readonly titleRenamed?: boolean;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly toolOverrides?: ThreadToolOverrides;
  /** The group a new thread starts in. */
  readonly group?: ThreadGroup;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  readonly initialMessage?: ThreadLaunchInitialMessage;
  readonly importedNativeThread?: {
    readonly ref: {
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly metadata?: OrchestrationV2ProviderThreadNativeMetadata;
  };
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** The linked environment this launch is for, if one asked for it. */
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  /** The parent there, when that environment's agent delegated this as a task. */
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
  /** The thread whose agent asked for this launch. */
  readonly launchedFrom?: OrchestrationV2ThreadReference;
  /** The workflow run this thread is an agent step of. */
  readonly workflowRun?: OrchestrationV2WorkflowOrigin;
}

type PreparationInput = Pick<
  ThreadLaunchInput,
  | "commandId"
  | "projectId"
  | "workspaceStrategy"
  | "initialMessage"
  | "linkOrigin"
  | "projectCheckStartedAt"
> & {
  readonly receiptId?: CommandId;
  readonly reusedWorktree?: { readonly baseRef: string };
  /** Set when an agent asked for this run, with the thread it asked from if it has one. */
  readonly askedByAgent?: { readonly threadId: ThreadId | undefined };
};

export interface ThreadLaunchPreparationInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface ThreadLaunchResult {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  /** The launch's last write (the initial message, else the thread claim) was accepted before this call. */
  readonly resumed: boolean;
  readonly sequence?: number;
}

export class ThreadLaunchError extends Schema.TaggedError<ThreadLaunchError>()(
  "ThreadLaunchError",
  {
    operation: Schema.Literals([
      "resolve-project",
      "read-receipt",
      "generate-metadata",
      "provision-worktree",
      "run-setup-script",
      "create-thread",
      "update-thread",
      "verify-thread",
      "dispatch-message",
      "release-run",
      "fail-run",
    ]),
    commandId: CommandId,
    projectId: ProjectId,
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread launch ${this.commandId} failed during ${this.operation}.`;
  }
}

export class ThreadLaunchBaseRefError extends Schema.TaggedError<ThreadLaunchBaseRefError>()(
  "ThreadLaunchBaseRefError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    baseRef: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Base ref "${this.baseRef}" does not resolve to a commit in project "${this.projectTitle}" (${this.workspaceRoot}).`;
  }
}

export class ThreadLaunchBaseRefRequiredError extends Schema.TaggedError<ThreadLaunchBaseRefRequiredError>()(
  "ThreadLaunchBaseRefRequiredError",
  {},
) {
  override get message(): string {
    return "Select a base branch before sending in New worktree mode.";
  }
}

export class ThreadLaunchBranchExistsError extends Schema.TaggedError<ThreadLaunchBranchExistsError>()(
  "ThreadLaunchBranchExistsError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" already exists in project "${this.projectTitle}".`;
  }
}

export class ThreadLaunchBranchConflictError extends Schema.TaggedError<ThreadLaunchBranchConflictError>()(
  "ThreadLaunchBranchConflictError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
    conflictingBranch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" cannot be created in project "${this.projectTitle}": branch "${this.conflictingBranch}" exists.`;
  }
}

export class ThreadLaunchNotRepositoryError extends Schema.TaggedError<ThreadLaunchNotRepositoryError>()(
  "ThreadLaunchNotRepositoryError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Project "${this.projectTitle}" (${this.workspaceRoot}) is not a Git repository.`;
  }
}

export class ThreadLaunchRepositoryUnusableError extends Schema.TaggedError<ThreadLaunchRepositoryUnusableError>()(
  "ThreadLaunchRepositoryUnusableError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Git cannot use the repository of project "${this.projectTitle}" (${this.workspaceRoot}), so it cannot get a worktree. Check the repository's Git configuration, such as a core.worktree that points outside the project folder.`;
  }
}

export class ThreadLaunchService extends Context.Service<
  ThreadLaunchService,
  {
    readonly reconcileLaunch: (input: {
      readonly threadId: ThreadId;
      readonly launchKey: string;
      readonly checkout: string;
      readonly ticket: string;
      readonly decision:
        | "preserve-partial"
        | "acknowledge-background-repair"
        | "acknowledge-blocking-repair"
        | "acknowledge-unbound-repair";
    }) => Effect.Effect<boolean>;
    readonly launch: (
      input: ThreadLaunchInput,
    ) => Effect.Effect<
      ThreadLaunchResult,
      ThreadLaunchError | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    /** Check a new worktree's base ref and branch name before creation for early errors; launch otherwise accepts and reports these failures inside the thread. */
    readonly checkWorktreeBase: (
      input: Pick<ThreadLaunchInput, "projectId" | "workspaceStrategy"> & {
        /** Skips the check when this launch was already accepted, so its retry replays. */
        readonly commandId?: CommandId;
      },
    ) => Effect.Effect<
      void,
      | ThreadLaunchBaseRefError
      | ThreadLaunchBranchExistsError
      | ThreadLaunchBranchConflictError
      | ThreadLaunchNotRepositoryError
      | ThreadLaunchRepositoryUnusableError
      | TaskFolderError
    >;
    /** True only when the project's folder is known not to be a Git repository. */
    readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    /**
     * The repositories a worktree child gets in a project with several: those of the task folder
     * at `parentWorktreePath`, else every one, since an agent cannot choose them. Fails when that
     * leaves none of them.
     */
    readonly childWorktreeRepositories: (input: {
      readonly projectId: ProjectId;
      readonly parentWorktreePath: string | null;
    }) => Effect.Effect<ReadonlyArray<{ readonly path: string }> | undefined, TaskFolderError>;
    /**
     * A person's worktree request runs in the folder when the project is a plain folder with no
     * repository to check out; agents keep the not-a-repository error from `checkWorktreeBase`.
     */
    readonly resolveClientWorkspaceStrategy: (
      input: Pick<OrchestrationV2ThreadLaunchInput, "projectId" | "workspaceStrategy"> &
        Partial<
          Pick<OrchestrationV2ThreadLaunchInput, "commandId" | "reuseExistingThread" | "threadId">
        >,
    ) => Effect.Effect<ThreadLaunchWorkspaceStrategy, ThreadLaunchBaseRefRequiredError>;
    readonly retryPreparation: (
      input: ThreadLaunchPreparationInput,
    ) => Effect.Effect<
      Orchestrator.OrchestratorV2DispatchResult,
      | Orchestrator.OrchestratorV2Error
      | ThreadManagement.ThreadManagementProviderInstanceDisabledError
    >;
    readonly prepareRun: (input: ThreadLaunchPreparationInput) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadLaunchService") {}

const isThreadLaunchError = Schema.is(ThreadLaunchError);
const isGitCommandError = Schema.is(GitCommandError);

/** Whether the Git driver marked the failure behind a preparation as temporary. */
function isRetryableGitFailure(error: unknown): boolean {
  for (let cause = error, depth = 0; depth < 4; depth++) {
    if (isGitCommandError(cause)) return cause.retryable === true;
    if (typeof cause !== "object" || cause === null || !("cause" in cause)) return false;
    cause = cause.cause;
  }
  return false;
}

function failureDetail(error: unknown): string {
  if (isThreadLaunchError(error)) {
    const cause = error.cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Workspace preparation failed during ${error.operation.replaceAll("-", " ")}: ${detail}`;
  }
  return `Workspace preparation failed: ${error instanceof Error ? error.message : String(error)}`;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const claimFor = (threadId: ThreadId, launchKey: string) =>
    sql<{
      launch_key: string;
      scope_root: string | null;
      physical_scope: string | null;
      project_id: string;
      project_root: string;
      physical_path: string | null;
      checkout: string;
      branch: string;
      identity: string | null;
      ready: number;
      retained: number;
      bound: number;
      owner_pid: number | null;
      failed: number;
      blocking: number;
      ticket: string;
      shell_pid: number | null;
    }>`SELECT * FROM worktree_launch_claims WHERE thread_id = ${threadId} AND launch_key = ${launchKey}`.pipe(
      Effect.map((rows) => rows[0]),
    );
  const checkoutIdentity = Effect.fnUntraced(
    function* (root: string, checkout: string) {
      const marker = paths.join(checkout, ".git");
      const directory = yield* fs.lstat(checkout);
      const gitfile = yield* fs
        .lstat(marker)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (!gitfile) {
        if (
          directory.type !== "Directory" ||
          Option.isNone(directory.ino) ||
          directory.ino.value === 0n ||
          Option.isNone(directory.birthtime)
        )
          return null;
        const folder = yield* taskFolders.find(checkout);
        if (
          !folder ||
          folder.projectIsWorktree ||
          folder.projectRoot !== root ||
          folder.projectPath !== checkout
        )
          return null;
        const identities: string[] = [];
        for (const repository of folder.repositories) {
          const id = yield* linkedIdentity(repository.repositoryPath, repository.worktreePath);
          if (!id) return null;
          identities.push(id);
        }
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings and numbers.
        return JSON.stringify([
          "wrapper",
          yield* fs.realPath(checkout),
          String(directory.dev),
          String(directory.ino.value),
          directory.birthtime.value.getTime(),
          identities.sort(),
        ]);
      }
      return yield* linkedIdentity(root, checkout);
    },
    Effect.orElseSucceed(() => null),
  );
  const linkedIdentity = Effect.fnUntraced(
    function* (root: string, checkout: string) {
      const marker = paths.join(checkout, ".git");
      const directory = yield* fs.lstat(checkout);
      const gitfile = yield* fs.lstat(marker);
      if (
        directory.type !== "Directory" ||
        gitfile.type !== "File" ||
        Option.isNone(directory.ino) ||
        Option.isNone(gitfile.ino) ||
        directory.ino.value === 0n ||
        gitfile.ino.value === 0n
      )
        return null;
      const pointer = (yield* fs.readFileString(marker)).trim();
      if (!pointer.startsWith("gitdir: ")) return null;
      const admin = yield* fs.realPath(paths.resolve(checkout, pointer.slice(8)));
      const common = yield* fs.realPath(paths.join(root, ".git"));
      if (paths.dirname(admin) !== paths.join(common, "worktrees")) return null;
      const commonPointer = (yield* fs.readFileString(paths.join(admin, "commondir"))).trim();
      if ((yield* fs.realPath(paths.resolve(admin, commonPointer))) !== common) return null;
      const backlink = (yield* fs.readFileString(paths.join(admin, "gitdir"))).trim();
      if ((yield* fs.realPath(paths.resolve(admin, backlink))) !== (yield* fs.realPath(marker)))
        return null;
      // oxlint-disable-next-line effecttsgo/global-json-in-effect -- plain strings and numbers.
      return JSON.stringify([
        yield* fs.realPath(checkout),
        admin,
        ...[directory, gitfile].map((stat) => [
          String(stat.dev),
          String(Option.getOrNull(stat.ino)),
          Option.getOrNull(stat.birthtime)?.getTime(),
        ]),
      ]);
    },
    Effect.orElseSucceed(() => null),
  );
  const projects = yield* ProjectService.ProjectService;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const cloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
  const git = yield* GitWorkflow.GitWorkflowService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const eventSink = yield* EventSink.EventSinkV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // A project-folder launch that names no branch records the folder's checkout, as the composer does.
  const launchBranch = (strategy: ThreadLaunchWorkspaceStrategy, workspaceRoot: string) =>
    strategy.type === "root" && strategy.branch === undefined
      ? git.currentBranch(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(strategy.branch ?? null);
  const preparationScope = yield* Scope.make("sequential");
  const scheduledLaunches = yield* Ref.make<ReadonlySet<CommandId>>(new Set());
  yield* Effect.addFinalizer(() => Scope.close(preparationScope, Exit.void));

  const mapError =
    (input: PreparationInput, operation: ThreadLaunchError["operation"], threadId?: ThreadId) =>
    (cause: unknown) =>
      new ThreadLaunchError({
        operation,
        commandId: input.commandId,
        projectId: input.projectId,
        ...(threadId === undefined ? {} : { threadId }),
        cause,
      });

  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  /**
   * Whether the project's own code may run for this preparation. An agent has it run only from a
   * thread in Full access: the thread it asked from, or the one being prepared when it named
   * none, whose modes whoever asked could not set above their own. Asked again before each piece
   * of the project's code, since fetching and checking out in between can take minutes.
   */
  const projectCommandsFor = Effect.fn("ThreadLaunchService.projectCommandsFor")(function* (
    input: PreparationInput,
    threadId: ThreadId,
  ) {
    if (input.askedByAgent === undefined)
      return TaskFolders.projectCommandsForLink(input.linkOrigin);
    const live = (id: ThreadId) =>
      threads.getThreadShell(id).pipe(
        Effect.map((shell) => (shell === null || shell.deletedAt !== null ? null : shell)),
        Effect.orElseSucceed(() => null),
      );
    const asker = yield* live(input.askedByAgent.threadId ?? threadId);
    // A thread that cannot be read might be below Full access, the one that asked included.
    const permission = (modes: typeof asker) =>
      TaskFolders.projectCommandsForAgent(
        input.linkOrigin,
        modes ?? { runtimeMode: "approval-required", interactionMode: "default" },
        maxRuntimeMode,
      );
    return permission(asker);
  });

  // Who sent a run's message asked for the run; preparing it again asks for the same run.
  const askedByAgent = (
    thread: Pick<OrchestrationV2ThreadProjection["thread"], "createdBy">,
    message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
  ): Pick<PreparationInput, "askedByAgent"> =>
    (message?.createdBy ?? thread.createdBy) === "agent"
      ? { askedByAgent: { threadId: message?.senderThreadId } }
      : {};

  const recordBranchRenameFailure = Effect.fn("ThreadLaunchService.recordBranchRenameFailure")(
    function* (threadId: ThreadId, runId: RunId, branch: string, cause: Cause.Cause<unknown>) {
      const error = Cause.squash(cause);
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
              id: ids.derive.runSignalTurnItem({ runId, signal: "branch-rename" }),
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
              title: "Branch not renamed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `Could not rename the worktree branch, so it stays ${branch}. ${error instanceof Error ? error.message : String(error)}`,
            },
          },
        ],
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the branch rename failure", { cause }),
    ),
  );

  const readReceipt = (input: ThreadLaunchInput, commandId: CommandId) =>
    receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(mapError(input, "read-receipt", input.threadId)));

  const initialMessageCommandId = (commandId: CommandId) =>
    CommandId.make(`${commandId}:initial-message`);

  const validateReusableThread = Effect.fn("ThreadLaunchService.validateReusableThread")(function* (
    input: ThreadLaunchInput,
    threadId: ThreadId,
  ) {
    const projection = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
    if (
      projection.thread.projectId !== input.projectId ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      (yield* threads
        .getMessageCount(threadId)
        .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))) > 0 ||
      projection.runs.length > 0
    ) {
      return yield* mapError(
        input,
        "update-thread",
        threadId,
      )("Only an empty active thread in the target project can change workspace during launch.");
    }
  });

  const checkWorktreeBase: ThreadLaunchService["Service"]["checkWorktreeBase"] = Effect.fn(
    "ThreadLaunchService.checkWorktreeBase",
  )(function* (input) {
    const strategy = input.workspaceStrategy;
    if (strategy.type !== "worktree") return;
    const commandId = input.commandId;
    const [isScratch, receipt, projectOption] = yield* Effect.all(
      [
        managedFolders.isScratchProject(input.projectId),
        commandId === undefined
          ? Effect.succeedNone
          : receipts.getByCommandId(commandId).pipe(Effect.orElseSucceed(() => Option.none())),
        projects.getById(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
      ],
      { concurrency: "unbounded" },
    );
    // launch() turns a Scratch worktree request into a root launch.
    if (isScratch) return;
    if (Option.isSome(receipt) && receipt.value.status === "accepted") return;
    const project = Option.getOrUndefined(projectOption);
    if (project === undefined) return;
    const cwd = project.workspaceRoot;
    const taskPlan = yield* taskFolders.plan({
      projectId: project.id,
      repositories: strategy.repositories,
    });
    // Each repository of a plain project folder starts from its own default branch.
    if (taskPlan !== null && !taskPlan.projectIsRepository) return;
    const { baseRef, branch } = strategy;
    // Errors keep their order below: missing repository, then base ref, then branch exists or conflicts.
    const [repositoryRoot, hasBaseCommit, localBranches] = yield* Effect.all(
      [
        git.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => undefined)),
        // `:/text` is a commit search, which cannot be asked for a commit type.
        baseRef.startsWith(":")
          ? Effect.succeed(true)
          : // `git worktree add` reads `-` as the previous checkout.
            git
              .hasCommit({ cwd, refName: baseRef === "-" ? "@{-1}" : baseRef })
              .pipe(Effect.orElseSucceed(() => true)),
        branch !== undefined
          ? git
              .listLocalBranchNames(cwd)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          : Effect.succeed<ReadonlyArray<string>>([]),
      ],
      { concurrency: "unbounded" },
    );
    if (repositoryRoot === null) {
      // The registry reports a repository Git cannot read as none; ask Git whether it is one.
      const unusable = yield* checkpointStore.isGitRepository(cwd).pipe(Effect.flip, Effect.option);
      const attributes = { projectId: project.id, projectTitle: project.title, workspaceRoot: cwd };
      return yield* Option.isSome(unusable)
        ? new ThreadLaunchRepositoryUnusableError({ ...attributes, cause: unusable.value })
        : new ThreadLaunchNotRepositoryError(attributes);
    }
    const resolvesIn = Effect.fnUntraced(function* (repository: string) {
      if (strategy.startFromOrigin === true) {
        const remote = yield* git.resolveWorktreeBaseRemote({ cwd: repository, refName: baseRef });
        // The remote may have deleted the branch; ask it rather than trusting the name.
        if (
          remote !== null &&
          (yield* git.fetchWorktreeBaseCommit({ cwd: repository, refName: baseRef, remote })) !==
            null
        )
          return true;
      }
      // git worktree add accepts remote-tracking branches; let Git decide when any matching ref exists.
      if (yield* git.hasRefNamed({ cwd: repository, refName: baseRef })) return true;
      return !(yield* git.hasCommit({ cwd: repository, refName: "HEAD" }));
    });
    let baseResolves =
      hasBaseCommit || (yield* resolvesIn(cwd).pipe(Effect.orElseSucceed(() => true)));
    // A selected repository with the base starts there; the project folder falls back to its default branch.
    for (const repository of taskPlan?.repositories ?? []) {
      if (baseResolves) break;
      baseResolves = yield* git
        .hasCommit({ cwd: repository.path, refName: baseRef === "-" ? "@{-1}" : baseRef })
        .pipe(
          Effect.flatMap((hasCommit) =>
            hasCommit ? Effect.succeed(true) : resolvesIn(repository.path),
          ),
          Effect.orElseSucceed(() => true),
        );
    }
    if (!baseResolves)
      return yield* new ThreadLaunchBaseRefError({
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: project.workspaceRoot,
        baseRef,
      });
    if (branch === undefined) return;
    if (localBranches.includes(branch))
      return yield* new ThreadLaunchBranchExistsError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
      });
    // Provisioning flattens temporary names that collide, so only explicit names are refused.
    if (isTemporaryWorktreeBranch(branch)) return;
    const conflictingBranch = localBranches.find(
      (existing) => existing.startsWith(`${branch}/`) || branch.startsWith(`${existing}/`),
    );
    if (conflictingBranch !== undefined)
      return yield* new ThreadLaunchBranchConflictError({
        projectId: project.id,
        projectTitle: project.title,
        branch,
        conflictingBranch,
      });
  });

  const isNonGitProject: ThreadLaunchService["Service"]["isNonGitProject"] = Effect.fn(
    "ThreadLaunchService.isNonGitProject",
  )(function* (projectId) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return false;
    // Unlike `git.repositoryRoot`, this fails on a repository Git cannot read, which is not "no repository".
    return yield* checkpointStore.isGitRepository(project.value.workspaceRoot).pipe(
      Effect.map((isRepository) => !isRepository),
      Effect.orElseSucceed(() => false),
    );
  });

  /**
   * A recorded worktree strategy can outlive the ref it names: tasks saved before
   * the base followed the repo's default branch kept `"main"`, and a base branch
   * can be deleted after it was recorded. Re-base on the remote's default branch,
   * then on the checked-out commit, instead of failing every launch.
   */
  const worktreeFallbackBase = Effect.fn("ThreadLaunchService.worktreeFallbackBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (remoteName !== null) {
      const defaultBranch =
        (yield* git.resolveDefaultBranchName(cwd, remoteName)) ??
        (yield* git.queryDefaultBranchName(cwd, remoteName).pipe(Effect.orElseSucceed(() => null)));
      if (defaultBranch !== null) {
        // Fetch freshens the default branch the way the recorded base would have been.
        const remoteBase = yield* git
          .fetchWorktreeBaseCommit({
            cwd,
            refName: defaultBranch,
            remote: { remoteName, branchName: defaultBranch },
          })
          .pipe(
            Effect.map((base) => ({ fetchFailed: false as const, base })),
            Effect.orElseSucceed(() => ({ fetchFailed: true as const, base: null })),
          );
        if (remoteBase.base !== null) {
          return {
            startRef: remoteBase.base.commitSha,
            baseRefName: `refs/remotes/${remoteBase.base.remoteRefName}`,
          };
        }
        // A completed fetch that found no branch means the branch is gone and its
        // tracking ref is stale; only a failed fetch can fall back to it.
        if (remoteBase.fetchFailed) {
          const trackingRef = `refs/remotes/${remoteName}/${defaultBranch}`;
          if (yield* git.hasCommit({ cwd, refName: trackingRef })) {
            return { startRef: trackingRef, baseRefName: trackingRef };
          }
        }
      }
    }
    const currentBranch = yield* git.currentBranch(cwd);
    if (currentBranch !== null) {
      return { startRef: currentBranch, baseRefName: currentBranch };
    }
    return (yield* git.hasCommit({ cwd, refName: "HEAD" }))
      ? { startRef: "HEAD", baseRefName: "HEAD" }
      : null;
  });

  const matchesBranch = Effect.fnUntraced(
    function* (checkout: string, branch: string) {
      const folder = yield* taskFolders.find(checkout);
      const paths =
        folder && !folder.projectIsWorktree
          ? folder.repositories.map((repository) => repository.worktreePath)
          : [checkout];
      if (paths.length === 0) return false;
      for (const directory of paths)
        if ((yield* git.currentBranch(directory)) !== branch) return false;
      return true;
    },
    Effect.orElseSucceed(() => false),
  );
  const soleOwner = Effect.fnUntraced(
    function* (threadId: ThreadId, root: string) {
      const physical = yield* fs.realPath(root);
      const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
      for (const binding of bindings) {
        if (binding.threadId === threadId) continue;
        const target = yield* fs
          .realPath(binding.worktreePath)
          .pipe(
            Effect.catchReason("PlatformError", "NotFound", () =>
              canonicalize(fs, paths, binding.worktreePath),
            ),
          );
        if (overlaps(paths, target, physical) || overlaps(paths, binding.worktreePath, root))
          return false;
      }
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const releaseCommandId = (commandId: CommandId) => CommandId.make(`${commandId}:release`);
  // The receipt commits with the release, so a stop that got in first never reads as released.
  const turnReleased = (commandId: CommandId) =>
    receipts.getByCommandId(releaseCommandId(commandId)).pipe(
      Effect.map((receipt) => Option.isSome(receipt) && receipt.value.status === "accepted"),
      Effect.orElseSucceed(() => false),
    );

  const prepareInBackground = Effect.fn("ThreadLaunchService.prepareInBackground")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    releaseWorkspace: Effect.Effect<void>,
    attemptId: OrchestrationV2ThreadProjection["runs"][number]["activeAttemptId"],
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError(mapError(input, "resolve-project", threadId)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(mapError(input, "resolve-project", threadId)("Project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );

    const launchKey = runId ?? input.receiptId ?? input.commandId;
    const ticket = yield* randomUuidV4;
    const provisionError = mapError(input, "provision-worktree", threadId);
    let claim = yield* claimFor(threadId, launchKey).pipe(Effect.mapError(provisionError));
    const original = input.workspaceStrategy;
    let bindClaim = false;
    let startedOver = false;
    if (claim) {
      const live = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(provisionError));
      const { checkout, identity } = claim;
      const branch = live?.worktreePath === checkout ? live.branch : claim.branch;
      const unchanged = Effect.gen(function* () {
        return (
          identity !== null &&
          branch !== null &&
          (yield* checkoutIdentity(project.workspaceRoot, checkout)) === identity &&
          (yield* matchesBranch(checkout, branch))
        );
      });
      const preserved = provisionError(
        `Preserved unfinished launch at ${checkout}. Check its setup, repository and branch before retrying.`,
      );
      if (
        !live ||
        live.projectId !== project.id ||
        live.deletedAt !== null ||
        live.archivedAt !== null ||
        (claim.shell_pid !== null && isProcessAlive(claim.shell_pid))
      )
        return yield* preserved;
      const resumable =
        claim.project_id === project.id &&
        claim.project_root === project.workspaceRoot &&
        (live.worktreePath === null || live.worktreePath === checkout) &&
        !claim.retained &&
        claim.ready === 1 &&
        branch === claim.branch &&
        (yield* unchanged) &&
        (yield* soleOwner(threadId, claim.scope_root ?? checkout)) &&
        !(yield* launchPending(sql, fs, paths, threadId, checkout, claim.ticket)) &&
        // The ownership checks take time, so look at the checkout once more.
        (yield* unchanged);
      if (!resumable) {
        // A thread that works elsewhere by now could not be bound to another new checkout.
        const boundElsewhere = live.worktreePath !== null && original.type === "worktree";
        if (live.worktreePath === checkout || boundElsewhere || launchActive(claim))
          return yield* preserved;
        // The old attempt keeps holding its folder under a key of its own, and this one starts
        // over on another path and branch.
        const moved = yield* sql`UPDATE worktree_launch_claims
          SET launch_key = ${`${launchKey}:set-aside:${claim.ticket}`}, retained = 1, failed = 1
          WHERE thread_id = ${threadId} AND launch_key = ${launchKey} AND ticket = ${claim.ticket}
            AND shell_pid IS ${claim.shell_pid}
          RETURNING thread_id`.pipe(Effect.mapError(provisionError));
        if (!moved.length) return yield* preserved;
        yield* Effect.logWarning("Left an unfinished checkout in place and started a new one", {
          threadId,
          path: checkout,
        });
        claim = undefined;
        startedOver = true;
      }
      bindClaim = resumable && live.worktreePath === null;
    }
    if (claim) {
      const { checkout, branch } = claim;
      const changed = yield* sql`UPDATE worktree_launch_claims
        SET ticket = ${ticket}, owner_pid = ${process.pid}, shell_pid = NULL, blocking = 1, failed = 0
        WHERE thread_id = ${threadId} AND ticket = ${claim.ticket} AND retained = 0 AND shell_pid IS ${claim.shell_pid}
        RETURNING thread_id`.pipe(Effect.mapError(provisionError));
      if (!changed.length) return yield* provisionError("The retained checkout changed ownership.");
      input = {
        ...input,
        workspaceStrategy: { type: "existing_worktree", worktreePath: checkout, branch },
        reusedWorktree: { baseRef: original.type === "worktree" ? original.baseRef : branch },
      };
    }
    const reused = input.reusedWorktree;
    const tracked = input.workspaceStrategy.type === "worktree" || reused !== undefined;
    let scopeRoot = claim?.scope_root ?? null;
    const remember = (checkout: string, branch: string, ready: boolean) =>
      withBindingReservation(
        fs,
        paths,
        scopeRoot ?? checkout,
        Effect.gen(function* () {
          const root = scopeRoot ?? checkout;
          const physicalScope = yield* canonicalize(fs, paths, root);
          const identity = ready ? yield* checkoutIdentity(project.workspaceRoot, checkout) : null;
          const physical = yield* fs.realPath(checkout).pipe(Effect.orElseSucceed(() => null));
          // Nothing is left to protect once a stopped launch's folder is gone, and its claim
          // would hold the checkout about to be made there.
          if (!ready && !(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => true)))) {
            const stale = yield* sql<{
              ticket: string;
              physical_scope: string | null;
              failed: number;
              owner_pid: number | null;
              shell_pid: number | null;
            }>`SELECT ticket, physical_scope, failed, owner_pid, shell_pid FROM worktree_launch_claims
              WHERE ticket <> ${ticket} AND (scope_root = ${root} OR physical_scope = ${physicalScope})`;
            for (const row of stale)
              // The worktrees folder can be a link that pointed elsewhere back then.
              if (
                !launchActive(row) &&
                !(
                  row.physical_scope &&
                  (yield* fs.exists(row.physical_scope).pipe(Effect.orElseSucceed(() => true)))
                )
              )
                yield* sql`DELETE FROM worktree_launch_claims WHERE ticket = ${row.ticket}`;
          }
          const rows = yield* sql`INSERT INTO worktree_launch_claims
          (thread_id, launch_key, project_id, project_root, checkout, physical_path, scope_root, physical_scope, branch, identity, ready, ticket, owner_pid)
          VALUES (${threadId}, ${launchKey}, ${project.id}, ${project.workspaceRoot}, ${checkout}, ${physical}, ${root}, ${physicalScope},
                  ${branch}, ${identity}, ${ready ? 1 : 0}, ${ticket}, ${process.pid})
          ON CONFLICT(thread_id, launch_key) DO UPDATE SET identity = excluded.identity,
            checkout = excluded.checkout, physical_path = excluded.physical_path,
            scope_root = excluded.scope_root, physical_scope = excluded.physical_scope,
            ready = excluded.ready, branch = excluded.branch
          WHERE ticket = excluded.ticket AND retained = 0
            AND (checkout = '' OR checkout = excluded.checkout)
          RETURNING thread_id`;
          if (!rows.length) return yield* Effect.die("A different launch owns this checkout.");
        }),
      ).pipe(Effect.orDie, Effect.uninterruptible);
    const finishClaim = sql`DELETE FROM worktree_launch_claims
      WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(Effect.orDie, Effect.asVoid);
    if (
      reused &&
      !claim &&
      input.workspaceStrategy.type === "existing_worktree" &&
      input.workspaceStrategy.branch
    )
      yield* remember(input.workspaceStrategy.worktreePath, input.workspaceStrategy.branch, true);
    let planned = false;
    let allocating = false;
    let createdWorktreePath: string | null = null;
    let createdTaskFolder: string | null = null;
    let recorded = false;
    let released = false;
    let abandoned = false;
    let branchRename: Fiber.Fiber<unknown> | null = null;
    let stopBranchName: Effect.Effect<void> = Effect.void;
    if (input.workspaceStrategy.type === "worktree") {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: input.workspaceStrategy.baseRef,
        stages: WORKTREE_SETUP_STAGE_ORDER,
        ...(input.projectCheckStartedAt && { projectCheckStartedAt: input.projectCheckStartedAt }),
        fiber: yield* Effect.fiber,
      });
    } else if (reused !== undefined) {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: reused.baseRef,
        stages: ["setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    }
    const projectCommandsNow = projectCommandsFor(input, threadId);
    yield* Effect.gen(function* () {
      const initialMessage = input.initialMessage;
      const generateBranchNameFor = Effect.fn("ThreadLaunchService.generateBranchNameFor")(
        function* (cwd: string, message: ThreadLaunchInitialMessage, useModel: boolean) {
          const settings = resolveProjectSettings(
            yield* serverSettings.getSettings,
            input.projectId,
          ).settings;
          // The agent waits for this name, so a title that somebody chose for the work gives it
          // without a model. One that only repeats the start of the prompt was not chosen.
          // With automatic naming off, a semantic branch falls back to static, so a title names it.
          if (
            settings.branchNamingMode === "static" ||
            (!useModel && settings.branchNamingMode === "semantic")
          ) {
            const { thread } = yield* threads.getThreadRecords(threadId, []);
            const name =
              (thread.titleRenamed === true ||
                thread.lineage.relationshipToParent === "subagent") &&
              !message.text.trimStart().startsWith(thread.title.replace(/\.{3}$/, ""))
                ? branchNameFromTitle(thread.title)
                : null;
            if (name !== null) {
              return {
                branch: formatGeneratedBranchName(name, {
                  mode: "static",
                  prefix: settings.branchNamePrefix,
                  instructions: "",
                }),
              };
            }
          }
          if (!useModel) return null;
          const modelSelection =
            settings.sourceControlWriterModelSelection === null
              ? settings.textGenerationModelSelection
              : ServerSettings.resolveSourceControlWriterModelSelection(
                  settings,
                  yield* providerRegistry.getProviders,
                  input.projectId,
                );
          return yield* textGeneration.generateBranchName({
            naming: {
              mode: settings.branchNamingMode,
              prefix: settings.branchNamePrefix,
              instructions: settings.branchNameInstructions,
            },
            cwd,
            message: message.text,
            attachments: message.attachments,
            ...(message.context ? { context: message.context } : {}),
            modelSelection,
            projectId: input.projectId,
            responseTimeout: BRANCH_NAME_TIMEOUT,
          });
        },
      );

      const requestedBranch = input.workspaceStrategy.branch;
      const generatedTemporaryBranch =
        input.workspaceStrategy.type === "worktree" && requestedBranch === undefined;
      const needsName =
        reused === undefined &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type === "worktree" ||
          input.workspaceStrategy.type === "existing_worktree");
      const namingSettings =
        generatedTemporaryBranch || needsName
          ? yield* serverSettings.getSettings.pipe(
              Effect.map((settings) => resolveProjectSettings(settings, input.projectId).settings),
              Effect.orElseSucceed(() => null),
            )
          : null;
      const generateName = needsName && namingSettings?.automaticNamingEnabled === true;
      // A chosen title names the branch without a model, so it does even with automatic naming off.
      const nameBranch =
        generateName ||
        (needsName && namingSettings !== null && namingSettings.branchNamingMode !== "custom");
      let branch: string | null;
      if (generatedTemporaryBranch) {
        const uuid = yield* randomUuidV4;
        branch = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
        const namingMode = namingSettings?.branchNamingMode;
        if (
          namingSettings &&
          (!generateName || namingMode === "static" || namingMode === "custom")
        ) {
          branch = formatGeneratedBranchName(branch.slice(-8), {
            mode: namingMode === "custom" ? "custom" : "static",
            prefix: namingSettings.branchNamePrefix,
            instructions: "",
          });
        }
      } else {
        branch = yield* launchBranch(input.workspaceStrategy, project.workspaceRoot);
        // The attempt left in place still has the branch this launch asked for.
        if (startedOver && branch !== null && input.workspaceStrategy.type === "worktree") {
          const uuid = yield* randomUuidV4;
          branch = isTemporaryWorktreeBranch(branch)
            ? buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""))
            : resolveBranchNameSuffix(
                new Set(
                  yield* git
                    .listLocalBranchNames(project.workspaceRoot)
                    .pipe(Effect.orElseSucceed(() => [])),
                ),
                branch,
              );
        }
      }
      let worktreePath =
        input.workspaceStrategy.type === "existing_worktree"
          ? input.workspaceStrategy.worktreePath
          : null;
      // The agent waits for this LLM call; start it now so it overlaps fetch, checkout and setup.
      const branchName =
        nameBranch &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type === "worktree" || worktreePath !== null) &&
        branch !== null &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
          ? yield* generateBranchNameFor(
              worktreePath ?? project.workspaceRoot,
              initialMessage,
              generateName,
            ).pipe(Effect.forkIn(preparationScope))
          : null;
      if (branchName !== null) stopBranchName = Fiber.interrupt(branchName);
      if (input.workspaceStrategy.type === "worktree") {
        const taskPlan = yield* taskFolders
          .plan({
            projectId: project.id,
            repositories: input.workspaceStrategy.repositories,
            // Nobody is there to choose repositories for a scheduled run.
            uncapped: input.initialMessage?.scheduledTaskId !== undefined,
            discoveredOptional: input.workspaceStrategy.discoveredOptional,
          })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        // A plain project folder has no branch of its own to fetch or start from.
        const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.progress",
              commandId: CommandId.make(`${input.commandId}:progress:worktree`),
              threadId,
              runId,
              phase: "worktree",
            })
            .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        }
        const requestedBaseRef = input.workspaceStrategy.baseRef;
        let startRef = requestedBaseRef;
        let baseRefName = requestedBaseRef;
        let baseBranch = requestedBaseRef;
        const remote =
          input.workspaceStrategy.startFromOrigin === true && projectIsRepository
            ? yield* git
                .resolveWorktreeBaseRemote({
                  cwd: project.workspaceRoot,
                  refName: input.workspaceStrategy.baseRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            : null;
        const shouldFetch = remote !== null;
        yield* setupTracker.stageStatus(threadId, "fetch", shouldFetch ? "running" : "skipped");
        let fetchedBase = false;
        // Closed once the worktree exists: the setup script this waits for can run for minutes.
        const checkoutScope = yield* Scope.fork(yield* Effect.scope);
        const preparedCheckout =
          remote !== null && taskPlan === null
            ? yield* git
                .prepareWorktreeCheckout(project.workspaceRoot, requestedBaseRef)
                .pipe(Scope.provide(checkoutScope))
            : undefined;
        if (remote !== null) {
          const remoteBase = yield* git
            .fetchWorktreeBaseCommit({
              cwd: project.workspaceRoot,
              refName: input.workspaceStrategy.baseRef,
              remote,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          if (remoteBase !== null) {
            startRef = remoteBase.commitSha;
            baseRefName = `refs/remotes/${remoteBase.remoteRefName}`;
            fetchedBase = true;
          }
        }
        if (shouldFetch) yield* setupTracker.stageStatus(threadId, "fetch", "done");
        // `:/text` bases are commit searches, not refs; `hasCommit` treats the appended
        // `^{commit}` as part of the pattern (same guard as checkWorktreeBase).
        const recordedBaseResolves =
          !projectIsRepository ||
          fetchedBase ||
          startRef.startsWith(":") ||
          (yield* git
            .hasCommit({
              cwd: project.workspaceRoot,
              // `git worktree add` reads `-` as the previous checkout.
              refName: startRef === "-" ? "@{-1}" : startRef,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
        if (!recordedBaseResolves) {
          const remoteName =
            remote?.remoteName ??
            (yield* git
              .resolvePrimaryRemoteName(project.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null)));
          const fallback = yield* worktreeFallbackBase(project.workspaceRoot, remoteName).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (fallback !== null) {
            startRef = fallback.startRef;
            baseRefName = fallback.baseRefName;
            baseBranch = baseRefName.replace(/^refs\/remotes\//, "");
            yield* setupTracker.update(threadId, (snapshot) => ({
              ...snapshot,
              baseRef: fallback.baseRefName,
            }));
          }
        }
        if (
          branch !== null &&
          projectIsRepository &&
          (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
        ) {
          const parts = branch.split("/");
          for (let depth = 1; depth < parts.length; depth++) {
            if (
              yield* git
                .hasCommit({
                  cwd: project.workspaceRoot,
                  refName: `refs/heads/${parts.slice(0, depth).join("/")}`,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            ) {
              branch = generatedTemporaryBranch
                ? branch.replaceAll("/", "-")
                : flattenTemporaryWorktreeBranchName(branch);
              break;
            }
          }
        }
        yield* setupTracker.stageStatus(threadId, "checkout", "running");
        // Set when a repository the project only contains could not get its worktree.
        let leftOutDetail: string | undefined;
        let submoduleProgressReportedAt = Number.NEGATIVE_INFINITY;
        const progress: GitVcsDriver.CreateWorktreeProgress = {
          preserveOnCheckoutFailure: true,
          ...(taskPlan === null
            ? {
                onWorktreePlanned: (target: string) =>
                  remember(target, branch!, false).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        planned = true;
                      }),
                    ),
                  ),
                onCheckoutStarting: Effect.sync(() => {
                  allocating = true;
                }),
              }
            : {}),
          onWorktreeClaimed: (path) =>
            Effect.suspend(() => {
              if (createdTaskFolder !== null) return Effect.void;
              createdWorktreePath = path;
              // Git still considers the checkout unclaimed until this callback
              // returns. A storage error must never send it through branch rollback.
              return remember(path, branch!, false).pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("Unable to record checkout claim", { cause }),
                ),
              );
            }),
          onCheckoutProgress: (progress) =>
            setupTracker.stage(threadId, "checkout", { percent: progress.percent }),
          onSubmodulesStarted: () =>
            setupTracker
              .stageStatus(threadId, "checkout", "done")
              .pipe(Effect.andThen(setupTracker.stageStatus(threadId, "submodules", "running"))),
          onSubmodulesDisabled: ({ source }) =>
            setupTracker.stageStatus(threadId, "submodules", "skipped", `disabled in ${source}`),
          onSubmoduleLine: (line) => {
            // Paths may contain quotes; git closes the path with "': ".
            const submodulePath = /^\s*Submodule path '(.+)': /.exec(line)?.[1];
            if (submodulePath !== undefined) {
              return setupTracker.stage(threadId, "submodules", { detail: submodulePath });
            }
            if (parseGitCloneProgressLine(line) === null) return Effect.void;
            // Git redraws on every percent; hold the websocket to one update a second.
            return Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (now - submoduleProgressReportedAt < 1000) return Effect.void;
              submoduleProgressReportedAt = now;
              return setupTracker.stage(threadId, "submodules", {
                detail: line.trim().replace(/\s+/g, " "),
              });
            });
          },
          onSubmodulesFinished: ({ ok, detail }) =>
            setupTracker.stageStatus(
              threadId,
              "submodules",
              ok ? "done" : "warning",
              ok ? undefined : (detail ?? "submodule checkout failed"),
            ),
        };
        const worktree =
          taskPlan === null
            ? (yield* git
                .createWorktree(
                  {
                    cwd: project.workspaceRoot,
                    refName: startRef,
                    newRefName: branch!,
                    baseRefName,
                    path: null,
                  },
                  { progress, preparedCheckout },
                )
                .pipe(
                  Effect.catchIf(
                    (error) => error.reason === "ref_not_found",
                    (cause) =>
                      Effect.fail(
                        new ThreadLaunchBaseRefError({
                          projectId: project.id,
                          projectTitle: project.title,
                          workspaceRoot: project.workspaceRoot,
                          baseRef: requestedBaseRef,
                          cause,
                        }),
                      ),
                  ),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                )).worktree
            : yield* taskFolders
                .create({
                  plan: taskPlan,
                  branch: branch!,
                  projectStart: { refName: startRef, baseRefName },
                  baseBranch,
                  startFromOrigin: input.workspaceStrategy.startFromOrigin === true,
                  projectCommands: projectCommandsNow,
                  projectProgress: progress,
                  onAllocating: (root, target, chosenBranch) =>
                    Effect.suspend(() => {
                      scopeRoot = root;
                      return remember(target, chosenBranch, false);
                    }),
                  onCollision: finishClaim,
                  onClaimed: (taskFolder, chosenBranch) =>
                    Effect.suspend(() => {
                      createdTaskFolder = taskFolder.root;
                      createdWorktreePath = taskFolder.projectPath;
                      return remember(taskFolder.projectPath, chosenBranch, false);
                    }),
                  onRepository: ({ name, done, total }) =>
                    setupTracker.stage(threadId, "checkout", {
                      detail: `${name} (${done} of ${total})`,
                    }),
                })
                .pipe(
                  Effect.map((created) => {
                    leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                      created.skippedRepositories,
                    );
                    return {
                      path: created.taskFolder.projectPath,
                      refName: created.branch,
                    };
                  }),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                );
        yield* Scope.close(checkoutScope, Exit.void);
        worktreePath = worktree.path;
        branch = worktree.refName;
        createdWorktreePath = worktreePath;
        yield* remember(worktreePath, branch!, true);
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          worktreePath,
          branch,
          stages: snapshot.stages.map((stage) =>
            stage.id === "submodules" && stage.status === "pending"
              ? { ...stage, status: "skipped", detail: "none" }
              : stage,
          ),
        }));
        yield* leftOutDetail === undefined
          ? setupTracker.stageStatus(threadId, "checkout", "done")
          : setupTracker.stageStatus(threadId, "checkout", "warning", leftOutDetail);
      }

      // Do not rewrite reused worktrees; that could undo the original branch rename.
      if (reused === undefined || bindClaim) {
        // An existing worktree launched without a branch records its checkout's. Kept out of
        // `branch` so a checkout on a temporary branch is not renamed below.
        const recordedBranch =
          branch ??
          (worktreePath === null
            ? null
            : yield* git.currentBranch(worktreePath).pipe(Effect.orElseSucceed(() => null)));
        const bind = threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`${input.commandId}:workspace`),
          threadId,
          branch: recordedBranch,
          worktreePath,
          ...(bindClaim || input.workspaceStrategy.type === "worktree"
            ? { expectedWorktreePath: null }
            : {}),
        });
        yield* bind.pipe(
          Effect.mapError(mapError(input, "update-thread", threadId)),
          Effect.tap(() =>
            Effect.sync(() => {
              recorded = true;
            }),
          ),
          Effect.uninterruptible,
        );
      } else {
        recorded = true;
      }
      if (tracked)
        yield* sql`UPDATE worktree_launch_claims SET bound = 1
        WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(Effect.orDie);

      if (
        nameBranch &&
        worktreePath !== null &&
        branch !== null &&
        initialMessage !== undefined &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
      ) {
        const oldBranch = branch;
        const worktreeCwd = worktreePath;
        const generatedName =
          branchName === null
            ? generateBranchNameFor(worktreeCwd, initialMessage, generateName)
            : Fiber.join(branchName);
        branchRename = yield* generatedName.pipe(
          Effect.flatMap((named) =>
            Effect.gen(function* () {
              if (named === null) return;
              const newBranch = named.branch;
              // Finish the rename and all shared thread updates before cleanup or retry.
              // A reused task folder renames as a whole only when the thread owns all of it.
              const existingFolder =
                createdTaskFolder === null && input.workspaceStrategy.type === "existing_worktree"
                  ? yield* taskFolders
                      .find(worktreeCwd)
                      .pipe(
                        Effect.map((taskFolder) =>
                          taskFolder !== null &&
                          paths.resolve(taskFolder.projectPath) === paths.resolve(worktreeCwd)
                            ? taskFolder
                            : null,
                        ),
                      )
                  : null;
              const taskFolderRoot = createdTaskFolder ?? existingFolder?.root ?? null;
              const renamed =
                taskFolderRoot === null
                  ? yield* git.renameBranch({ cwd: worktreeCwd, oldBranch, newBranch })
                  : yield* taskFolders.renameBranch({
                      root: taskFolderRoot,
                      oldBranch,
                      newBranch,
                    });
              const sharedPaths = [
                worktreeCwd,
                ...(existingFolder?.repositories ?? [])
                  .map((repository) => repository.worktreePath)
                  .filter((checkout) => checkout !== worktreeCwd),
              ];
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:branch-rename`),
                  threadId,
                  branch: renamed.branch,
                  worktreePath: worktreeCwd,
                  expectedBranch: oldBranch,
                  expectedWorktreePath: worktreeCwd,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Parent thread worktree branch update failed", {
                      threadId,
                      cause,
                    }),
                  ),
                );
              if (tracked)
                yield* sql`UPDATE worktree_launch_claims SET branch = ${renamed.branch}
                  WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(Effect.orDie);
              // Update parents first so children inherit names; reread each pass for newly updated descendants.
              const visited = new Set([threadId]);
              while (true) {
                const snapshots = yield* Effect.forEach(sharedPaths, (worktreePath) =>
                  threads.getShellSnapshot({ worktreePath }),
                );
                const sharing = snapshots
                  .flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads])
                  .filter((thread) => !visited.has(thread.id) && thread.branch === oldBranch);
                if (sharing.length === 0) break;
                for (const thread of sharing) {
                  visited.add(thread.id);
                  yield* threads
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${input.commandId}:branch-rename:${thread.id}`),
                      threadId: thread.id,
                      branch: renamed.branch,
                      expectedBranch: oldBranch,
                      expectedWorktreePath: thread.worktreePath,
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Shared thread worktree branch update failed", {
                          threadId: thread.id,
                          cause,
                        }),
                      ),
                    );
                }
              }
            }).pipe(Effect.uninterruptible),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Thread worktree branch rename failed", {
              commandId: input.commandId,
              threadId,
              oldBranch,
              cause,
            }).pipe(
              Effect.andThen(
                runId === null || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : recordBranchRenameFailure(threadId, runId, oldBranch, cause),
              ),
            ),
          ),
          Effect.forkIn(preparationScope),
        );
      } else {
        yield* stopBranchName;
      }

      if (runId !== null && worktreePath !== null) {
        yield* threads
          .dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make(`${input.commandId}:progress:setup`),
            threadId,
            runId,
            phase: "setup",
          })
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
      }
      yield* setupTracker.stageStatus(threadId, "setup-script", "running");
      // The writer may run after a shell prompt or a competing setup has released its claim.
      const ownsPreparation = Effect.gen(function* () {
        if (
          abandoned ||
          (worktreePath !== null &&
            (yield* launchPending(
              sql,
              fs,
              paths,
              threadId,
              worktreePath,
              tracked ? ticket : undefined,
            )))
        )
          return false;
        const liveProject = Option.getOrNull(yield* projects.getById(input.projectId));
        if (
          liveProject === null ||
          liveProject.deletedAt !== null ||
          liveProject.workspaceRoot !== project.workspaceRoot
        )
          return false;
        const current = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: runId === null ? [] : [runId],
        });
        const { thread } = current;
        if (
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.projectId !== input.projectId ||
          thread.worktreePath !== worktreePath
        )
          return false;
        if (runId === null) return !abandoned;
        const run = current.runs.find((candidate) => candidate.id === runId);
        // Once the turn is released, async setup belongs to the worktree, whatever the turn does.
        const owned =
          (run?.activeAttemptId === attemptId && run.status === "preparing") ||
          (yield* turnReleased(input.commandId));
        return owned && !abandoned;
      }).pipe(Effect.orElseSucceed(() => false));
      const setup =
        worktreePath === null || (yield* projectCommandsNow) !== "permitted"
          ? ({ status: "no-script" } as const)
          : yield* setupScripts
              .runForThread({
                threadId,
                projectId: input.projectId,
                projectCwd: project.workspaceRoot,
                worktreePath,
                canWriteCommand: Effect.gen(function* () {
                  if ((yield* projectCommandsNow) !== "permitted") return false;
                  const live = yield* threads.getThreadShell(threadId);
                  return (
                    live != null &&
                    (live.linkOrigin === undefined || !linkOriginIsFenced(live.linkOrigin))
                  );
                }).pipe(Effect.orElseSucceed(() => false)),
                ownsPreparation,
                ...(tracked
                  ? {
                      beforeSetupWrite: (pid: number) =>
                        sql`UPDATE worktree_launch_claims SET shell_pid = ${pid}
                      WHERE thread_id = ${threadId} AND ticket = ${ticket}
                      RETURNING thread_id`.pipe(
                          Effect.map((rows) => rows.length === 1),
                          Effect.orDie,
                        ),
                      onSetupResult: (
                        result: ProjectSetupScriptRunner.ProjectSetupScriptCompletion,
                      ) =>
                        result.exitCode === 0 || result.skipped
                          ? finishClaim
                          : sql`UPDATE worktree_launch_claims SET shell_pid = NULL, failed = 1
                          WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(
                              Effect.asVoid,
                              Effect.orDie,
                            ),
                    }
                  : {}),
                worktreeLaunch: tracked ? "create" : "attach",
                observeCompletion: tracked
                  ? {
                      onOutputLine: (line) =>
                        setupTracker.appendTail(threadId, "setup-script", line),
                    }
                  : {},
                project: {
                  id: project.id,
                  workspaceRoot: project.workspaceRoot,
                  scripts: project.scripts,
                },
              })
              .pipe(Effect.mapError(mapError(input, "run-setup-script", threadId)));

      if (setup.status === "invalidated")
        return yield* mapError(
          input,
          "run-setup-script",
          threadId,
        )("Workspace preparation changed.");
      let awaitAsyncSetup = Effect.void;
      if (setup.status === "started") {
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          setupScript: {
            name: setup.scriptName,
            command: setup.scriptCommand,
            terminalId: setup.terminalId,
          },
        }));
        if (setup.completion) {
          const awaitCompletion = Effect.gen(function* () {
            const completion = yield* setup.completion!;
            if (completion.skipped) {
              yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
              return;
            }
            // A composer may have scanned the worktree before the script linked its skills.
            yield* providerRegistry.rescanWorkspace(setup.cwd);
            yield* setupTracker.stageStatus(
              threadId,
              "setup-script",
              completion.exitCode === 0 ? "done" : "failed",
              `exited with ${completion.exitCode ?? "no exit code"}`,
            );
            if (completion.exitCode !== 0 && !setup.async)
              return yield* mapError(
                input,
                "run-setup-script",
                threadId,
              )(`Setup script exited with ${completion.exitCode ?? "no exit code"}.`);
          });
          if (setup.async) {
            // Record the result when the script ends, not after the agent starts.
            const asyncSetup = yield* awaitCompletion.pipe(
              Effect.catchCause((cause) =>
                setupTracker.stageStatus(
                  threadId,
                  "setup-script",
                  "failed",
                  failureDetail(Cause.squash(cause)),
                ),
              ),
              Effect.forkChild,
            );
            awaitAsyncSetup = Fiber.join(asyncSetup);
          } else {
            yield* awaitCompletion;
          }
        } else {
          yield* setupTracker.stageStatus(threadId, "setup-script", "done");
        }
      } else {
        yield* setupTracker.stageStatus(threadId, "setup-script", "skipped");
      }
      // The agent must start on the branch name the thread will show.
      if (branchRename !== null) yield* Fiber.join(branchRename);
      if (
        worktreePath !== null &&
        (!(yield* ownsPreparation) ||
          (setup.status === "started" &&
            setup.preparationValid &&
            !(yield* setup.preparationValid)))
      )
        return yield* mapError(input, "release-run", threadId)("Workspace preparation changed.");
      if (tracked) {
        if (setup.status === "started" && setup.async && setup.completion) {
          yield* sql`UPDATE worktree_launch_claims SET blocking = 0
            WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(Effect.orDie);
        } else {
          yield* finishClaim;
        }
      }
      yield* setupTracker.markUncancellable(threadId);
      yield* setupTracker.stageStatus(threadId, "agent", "running");
      yield* Effect.gen(function* () {
        released = true;
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.release",
              commandId: releaseCommandId(input.commandId),
              threadId,
              runId,
            })
            .pipe(Effect.mapError(mapError(input, "release-run", threadId)));
        }
        yield* releaseWorkspace;
      }).pipe(Effect.uninterruptible);
      yield* setupTracker.stageStatus(threadId, "agent", "done");
      yield* awaitAsyncSetup;
      yield* setupTracker.finish(threadId, "done");
    }).pipe(
      Effect.scoped,
      Effect.onError((cause) =>
        Effect.gen(function* () {
          abandoned = true;
          const interrupted = Cause.hasInterruptsOnly(cause);
          // Only the driver can prove the checkout operation never began.
          if (planned && !allocating && createdWorktreePath === null) {
            yield* finishClaim.pipe(Effect.ignoreCause({ log: true }));
          } else if (tracked && !released) {
            yield* sql`UPDATE worktree_launch_claims SET failed = 1
              WHERE thread_id = ${threadId} AND ticket = ${ticket}`.pipe(
              Effect.ignoreCause({ log: true }),
            );
          }
          // Stop any in-flight branch name generation or rename before settling or retrying.
          yield* stopBranchName;
          if (branchRename !== null) yield* Fiber.interrupt(branchRename);
          yield* setupTracker.finish(
            threadId,
            interrupted ? "cancelled" : "failed",
            interrupted ? null : failureDetail(Cause.squash(cause)),
          );
          // Scope shutdown also interrupts preparation. After claim, even an unbound
          // checkout can hold user work, so cancellation cannot authorize its removal.
          if (createdWorktreePath !== null && !recorded)
            yield* Effect.logWarning("Kept unbound worktree after incomplete launch", {
              threadId,
              path: createdWorktreePath,
            });
        }),
      ),
    );
  });

  const failPreparedRun = (
    input: Pick<PreparationInput, "commandId">,
    threadId: ThreadId,
    runId: RunId | null,
    cause: unknown,
    retryPersistence = true,
  ) => {
    if (runId === null) {
      return Effect.logWarning("Thread workspace preparation failed", {
        commandId: input.commandId,
        threadId,
        cause,
      });
    }
    const persistFailure = threads.dispatch({
      type: "prepared-run.fail",
      commandId: CommandId.make(`${input.commandId}:fail`),
      threadId,
      runId,
      failure: makeProviderFailure({
        cause,
        message: failureDetail(cause),
        class: "validation_error",
        retryable: isRetryableGitFailure(cause),
      }),
    });
    const runIsPreparing = threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map((current) =>
        current.runs.some((run) => run.id === runId && run.status === "preparing"),
      ),
      // The read can fail in the same outage, which says nothing about the run.
      Effect.catchCause(() => Effect.succeed(true)),
    );
    return persistFailure.pipe(
      Effect.catchCause((persistCause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Failed to persist thread workspace preparation failure", {
            commandId: input.commandId,
            threadId,
            cause,
            persistCause,
          });
          if (
            !retryPersistence ||
            Cause.hasInterruptsOnly(persistCause) ||
            !(yield* runIsPreparing)
          )
            return;
          // A full disk rejects this write as well, and nothing else moves the run out of
          // "preparing", so it would hold the thread's queue until a restart. Retry until
          // storage recovers or the run settles another way.
          yield* persistFailure.pipe(
            // Storage failures can be defects; retry both failure channels.
            Effect.catchCauseIf(
              (retryCause) => !Cause.hasInterruptsOnly(retryCause),
              (retryCause) =>
                runIsPreparing.pipe(
                  Effect.flatMap((preparing) =>
                    preparing ? Effect.fail(retryCause) : Effect.void,
                  ),
                ),
            ),
            // oxlint-disable-next-line t3code/no-unbounded-retry -- nothing else moves the run out of preparing; ends when storage recovers, the run settles another way, or the fiber is interrupted
            Effect.retry(
              Schedule.exponential("1 second").pipe(
                Schedule.modifyDelay(({ duration }) =>
                  Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                ),
              ),
            ),
            Effect.ignoreCause,
            // Callers reach this from finalizers; shutdown must still be able to stop it.
            Effect.interruptible,
          );
        }),
      ),
    );
  };

  const reservePreparation = (commandId: CommandId) =>
    Ref.modify(scheduledLaunches, (scheduled) => {
      if (scheduled.has(commandId)) return [false, scheduled] as const;
      const next = new Set(scheduled);
      next.add(commandId);
      return [true, next] as const;
    });

  const releasePreparation = (commandId: CommandId) =>
    Ref.update(scheduledLaunches, (scheduled) => {
      const next = new Set(scheduled);
      next.delete(commandId);
      return next;
    });

  const schedulePreparation = Effect.fn("ThreadLaunchService.schedulePreparation")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    reservation: CommandId = input.commandId,
  ) {
    // Hold before forking, so a message sent once the launch returns sees the pending worktree.
    const holdsWorkspace =
      input.workspaceStrategy.type === "worktree" || input.reusedWorktree !== undefined;
    const releaseWorkspace = holdsWorkspace
      ? yield* setupTracker.holdWorkspace(threadId)
      : Effect.void;
    const preparation = Effect.gen(function* () {
      if (input.workspaceStrategy.type === "root" && input.reusedWorktree === undefined)
        return yield* prepareInBackground(input, threadId, runId, releaseWorkspace, null);
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadRecords(threadId, ["runs"], {
        runIds: runId === null ? [] : [runId],
      });
      if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) return;
      const run = projection.runs.find((candidate) => candidate.id === runId);
      if (runId !== null && run?.status !== "preparing") return;
      const prepare = prepareInBackground(
        input,
        threadId,
        runId,
        releaseWorkspace,
        run?.activeAttemptId ?? null,
      );
      const interruption = threads
        .streamStoredEventsFrom({
          threadId,
          afterSequence,
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "thread.archived" ||
              event.type === "thread.deleted" ||
              (event.type === "thread.metadata-updated" &&
                input.workspaceStrategy.type === "existing_worktree" &&
                event.payload.worktreePath !== input.workspaceStrategy.worktreePath) ||
              (event.type === "run.updated" &&
                event.payload.id === runId &&
                (event.payload.status === "interrupted" || event.payload.status === "cancelled")),
          ),
          // Stopping a released turn leaves its worktree's async setup running.
          Stream.filterEffect(({ event }) =>
            event.type === "run.updated"
              ? Effect.map(turnReleased(input.commandId), (released) => !released)
              : Effect.succeed(true),
          ),
          Stream.runHead,
          Effect.flatMap((event) => (Option.isSome(event) ? Effect.interrupt : Effect.never)),
        );
      yield* Effect.raceFirst(prepare, interruption);
    });
    yield* preparation.pipe(
      Effect.onError((cause) =>
        Effect.andThen(
          // No run carries this failure, so the next message must not start in the checkout.
          runId === null && holdsWorkspace && !Cause.hasInterruptsOnly(cause)
            ? setupTracker.failWorkspace(threadId, failureDetail(Cause.squash(cause)))
            : Effect.void,
          failPreparedRun(
            input,
            threadId,
            runId,
            Cause.hasInterruptsOnly(cause) ? "Worktree setup cancelled." : Cause.squash(cause),
          ),
        ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(Effect.andThen(releaseWorkspace, releasePreparation(reservation))),
      Effect.forkIn(preparationScope),
    );
  });

  const launch: ThreadLaunchService["Service"]["launch"] = Effect.fn("ThreadLaunchService.launch")(
    function* (request) {
      // Scratch has no Git repository. Normalize before folder allocation so
      // durable preparation and retries use the thread's own Scratch folder.
      const input: ThreadLaunchInput =
        request.workspaceStrategy.type === "worktree" &&
        (yield* managedFolders.isScratchProject(request.projectId))
          ? { ...request, workspaceStrategy: { type: "root" } }
          : request;
      yield* ProjectCloneTracker.rejectCommandsDuringClone(cloneTracker, {
        type: "thread.create",
        projectId: input.projectId,
      }).pipe(Effect.mapError(mapError(input, "resolve-project")));
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.mapError(mapError(input, "resolve-project")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(mapError(input, "resolve-project")("Project not found.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (input.reuseExistingThread === true && input.threadId === undefined) {
        return yield* mapError(
          input,
          "update-thread",
        )("Reusing an existing thread requires a thread id.");
      }

      const launchReceipt = yield* readReceipt(input, input.commandId);
      yield* threads.assertProviderInstanceEnabled({
        projectId: input.projectId,
        commandId: input.commandId,
        instanceId: input.modelSelection.instanceId,
      });
      // Recover ids from accepted launch receipts before allocating; retries have no client id and new ids collide with receipts.
      const reusableLaunchReceipt =
        input.threadId === undefined &&
        Option.isSome(launchReceipt) &&
        launchReceipt.value.status === "accepted" &&
        launchReceipt.value.commandType === "thread.create"
          ? launchReceipt.value
          : undefined;
      const candidateThreadId =
        input.threadId ??
        reusableLaunchReceipt?.threadId ??
        (yield* ids.allocate
          .thread({ projectId: input.projectId })
          .pipe(Effect.mapError(mapError(input, "create-thread"))));

      if (reusableLaunchReceipt !== undefined) {
        const shell = yield* threads
          .getThreadShell(candidateThreadId)
          .pipe(Effect.mapError(mapError(input, "create-thread", candidateThreadId)));
        if (shell === null) {
          return yield* mapError(input, "create-thread", candidateThreadId)("Thread not found.");
        }
        if (shell.projectId !== input.projectId) {
          return yield* mapError(
            input,
            "resolve-project",
            candidateThreadId,
          )("Project identity changed.");
        }
      }

      if (input.reuseExistingThread === true && Option.isNone(launchReceipt)) {
        yield* validateReusableThread(input, candidateThreadId);
      }

      const workspaceStrategy: ThreadLaunchWorkspaceStrategy =
        input.workspaceStrategy.type === "root" && Option.isNone(launchReceipt)
          ? Option.match(
              yield* managedFolders
                .folderForThread({
                  projectId: input.projectId,
                  threadId: candidateThreadId,
                  text: input.initialMessage?.text ?? input.title,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", candidateThreadId))),
              {
                onNone: () => input.workspaceStrategy,
                onSome: (worktreePath) => ({ type: "existing_worktree", worktreePath }),
              },
            )
          : input.workspaceStrategy;
      const initialBranch = yield* Effect.interruptible(
        launchBranch(workspaceStrategy, project.workspaceRoot),
      );
      const initialWorktreePath =
        workspaceStrategy.type === "existing_worktree" ? workspaceStrategy.worktreePath : null;
      const initialMessage =
        input.initialMessage === undefined
          ? undefined
          : {
              messageId:
                input.initialMessage.messageId ??
                (yield* ids.allocate
                  .message({ threadId: candidateThreadId, ordinal: 1 })
                  .pipe(Effect.mapError(mapError(input, "dispatch-message", candidateThreadId)))),
              text: input.initialMessage.text,
              ...(input.initialMessage.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: input.initialMessage.scheduledTaskId }),
              ...(input.initialMessage.senderThreadId === undefined
                ? {}
                : { senderThreadId: input.initialMessage.senderThreadId }),
              ...(input.initialMessage.linkedSender === undefined
                ? {}
                : { linkedSender: input.initialMessage.linkedSender }),
              attachments: input.initialMessage.attachments,
              ...(input.initialMessage.context ? { context: input.initialMessage.context } : {}),
              ...(input.initialMessage.outputSchema === undefined
                ? {}
                : { outputSchema: input.initialMessage.outputSchema }),
              ...(input.generateTitle === true ? { titleSeed: input.title } : {}),
            };
      const claimDispatch =
        input.reuseExistingThread === true
          ? threads.dispatch({
              type: "thread.metadata.update",
              commandId: input.commandId,
              threadId: candidateThreadId,
              expectedEmpty: true,
            })
          : threads.dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId: candidateThreadId,
              projectId: input.projectId,
              title: input.title,
              ...(input.titleRenamed === true ? { titleRenamed: true } : {}),
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: initialBranch,
              worktreePath: initialWorktreePath,
              ...(input.reviewPullRequest === undefined
                ? {}
                : { reviewPullRequest: input.reviewPullRequest }),
              ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
              ...(input.group === undefined ? {} : { group: input.group }),
              ...(input.importedNativeThread === undefined
                ? {}
                : { importedNativeThread: input.importedNativeThread }),
              ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
              ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
              ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
              ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
              createdBy: input.createdBy,
              creationSource: input.creationSource,
              ...(initialMessage === undefined
                ? {}
                : { initialMessage: { ...initialMessage, workspaceStrategy } }),
            });
      if (
        initialWorktreePath &&
        Option.isNone(launchReceipt) &&
        (yield* launchPending(sql, fs, paths, candidateThreadId, initialWorktreePath))
      )
        return yield* mapError(
          input,
          "provision-worktree",
          candidateThreadId,
        )("Workspace preparation is incomplete.");
      const claimed = yield* claimDispatch.pipe(
        Effect.mapError(
          mapError(
            input,
            input.reuseExistingThread === true ? "update-thread" : "create-thread",
            candidateThreadId,
          ),
        ),
      );
      const threadId =
        claimed.storedEvents.find((stored) => stored.event.type.startsWith("thread."))?.event
          .threadId ?? candidateThreadId;
      const claimIncludesMessage = claimed.storedEvents.some(
        (stored) => stored.event.type === "run.created",
      );
      // Only a fresh claim carrying the message owns this attempt's attachment copies.
      const verificationError = mapError(
        input,
        claimIncludesMessage && !claimed.replayed ? "verify-thread" : "resolve-project",
        threadId,
      );
      const committedThread = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(verificationError));
      if (committedThread?.projectId !== input.projectId) {
        return yield* verificationError("Project identity changed.");
      }
      let runId: RunId | null = null;
      let messageSequence: number | undefined;
      let messageWasAlreadyAccepted = false;
      if (initialMessage !== undefined) {
        // A new thread's claim carries its first message. A reused thread, or a replayed
        // claim that carried none, takes it in a command of its own.
        let accepted = claimed;
        if (!claimIncludesMessage) {
          const messageCommandId = initialMessageCommandId(input.commandId);
          const messageReceipt = yield* readReceipt(input, messageCommandId);
          messageWasAlreadyAccepted = Option.isSome(messageReceipt);
          accepted = yield* threads
            .dispatch({
              ...initialMessage,
              type: "message.dispatch",
              commandId: messageCommandId,
              threadId,
              modelSelection: input.modelSelection,
              dispatchMode: { type: "defer_start", workspaceStrategy },
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              // An agent's launch can land on a thread that a replay, or a concurrent
              // launch with the same key, created with broader modes. The orchestrator
              // refuses the message under the thread's lock; the user's own clients
              // launch into their own drafts, whatever modes those hold.
              input.createdBy === "agent"
                ? Effect.provideService(DispatchModeLimit, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  })
                : (effect) => effect,
              Effect.mapError(mapError(input, "dispatch-message", threadId)),
            );
        }
        // A concurrent retry can read no receipt and still replay the dispatch.
        messageWasAlreadyAccepted ||= accepted.replayed === true;
        messageSequence = accepted.sequence;
        const runCreated = accepted.storedEvents.find(
          (stored) => stored.event.type === "run.created",
        );
        runId = runCreated?.event.type === "run.created" ? runCreated.event.payload.id : null;
        if (runId === null) {
          return yield* mapError(
            input,
            "dispatch-message",
            threadId,
          )("Initial message was accepted without a durable run.");
        }
      }

      // Fork preparation before the full projection read; it is only part of the reply.
      // A crash can leave a ready ticket on either side of the binding commit.
      const pendingReceipt = claimFor(threadId, input.commandId).pipe(
        Effect.mapError(mapError(input, "read-receipt", threadId)),
      );
      const resumesEmptyWorktree =
        runId === null &&
        Option.isSome(launchReceipt) &&
        ((workspaceStrategy.type === "worktree" && committedThread.worktreePath === null) ||
          (yield* pendingReceipt)?.launch_key === input.commandId);
      const shouldSchedule = runId !== null || Option.isNone(launchReceipt) || resumesEmptyWorktree;
      if (shouldSchedule && (yield* reservePreparation(input.commandId))) {
        yield* Effect.gen(function* () {
          // An overlapping retry may have bound a worktree and released the reservation
          // since `committedThread` was read; only a read under the reservation is current.
          if (resumesEmptyWorktree) {
            const latest = yield* threads
              .getThreadShell(threadId)
              .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
            if (latest?.worktreePath !== null && !(yield* pendingReceipt)) {
              return yield* releasePreparation(input.commandId);
            }
          }
          const current =
            runId === null
              ? null
              : yield* threads
                  .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
                  .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
          if (
            current !== null &&
            !current.runs.some((run) => run.id === runId && run.status === "preparing")
          ) {
            return yield* releasePreparation(input.commandId);
          }
          const boundWorktreePath = current?.thread.worktreePath ?? null;
          // A retry prepares the workspace the accepted launch asked for, not the
          // retry's own strategy, whose defaults may resolve differently.
          const accepted = current?.runs.find((run) => run.id === runId)?.workspacePreparation;
          const retryStrategy =
            Option.isSome(launchReceipt) && accepted?.type === "root"
              ? accepted
              : workspaceStrategy;
          const preparationStrategy: ThreadLaunchWorkspaceStrategy =
            Option.isSome(launchReceipt) &&
            (accepted?.type === "worktree" || accepted?.type === "existing_worktree")
              ? accepted
              : Option.isSome(launchReceipt) &&
                  retryStrategy.type === "root" &&
                  boundWorktreePath !== null
                ? {
                    type: "existing_worktree",
                    worktreePath: boundWorktreePath,
                    branch: retryStrategy.branch,
                  }
                : retryStrategy;
          // The thread's link decides, as it does when preparation is retried: a request
          // that reuses a thread names none.
          const { linkOrigin: _requestLinkOrigin, ...preparation } = input;
          // The accepted run's message says who asked, as it does when preparation is
          // retried: a request that repeats the launch may name someone else.
          const acceptedRun = current?.runs.find((run) => run.id === runId);
          const acceptedMessages =
            acceptedRun === undefined
              ? null
              : (yield* threads
                  .getThreadRecords(threadId, ["messages"], {
                    messageIds: [acceptedRun.userMessageId],
                  })
                  .pipe(Effect.mapError(mapError(input, "update-thread", threadId)))).messages;
          const askedBy =
            current === null || acceptedRun === undefined || acceptedMessages === null
              ? input.createdBy === "agent"
                ? { askedByAgent: { threadId: input.initialMessage?.senderThreadId } }
                : {}
              : askedByAgent(
                  current.thread,
                  acceptedMessages.find((message) => message.id === acceptedRun.userMessageId),
                );
          // The earlier attempt's workspace commands are already recorded, so a resumed
          // setup needs its own ids to bind the new worktree.
          const commandId = resumesEmptyWorktree
            ? CommandId.make(`${input.commandId}:resume:${yield* randomUuidV4}`)
            : input.commandId;
          yield* schedulePreparation(
            {
              ...preparation,
              receiptId: input.commandId,
              commandId,
              ...askedBy,
              workspaceStrategy: preparationStrategy,
              ...(committedThread.linkOrigin === undefined
                ? {}
                : { linkOrigin: committedThread.linkOrigin }),
            },
            threadId,
            runId,
            input.commandId,
          );
        }).pipe(Effect.onError(() => releasePreparation(input.commandId)));
      }
      const projection = yield* threads
        .getThreadProjection(threadId)
        .pipe(Effect.mapError(mapError(input, "create-thread", threadId)));

      return {
        threadId,
        projection,
        // An attempt that failed after claiming the thread recorded nothing, so
        // only a repeat of the final write counts as resumed.
        resumed:
          input.initialMessage === undefined
            ? Option.isSome(launchReceipt) || claimed.replayed === true
            : messageWasAlreadyAccepted,
        ...(messageSequence === undefined ? {} : { sequence: messageSequence }),
      };
    },
    // The message commits a preparing run that only this call schedules, so a
    // caller that goes away must not stop the launch between the two.
    Effect.uninterruptible,
  );

  const prepareRun: ThreadLaunchService["Service"]["prepareRun"] = Effect.fn(
    "ThreadLaunchService.prepareRun",
  )(function* (input) {
    const scheduled = yield* Effect.gen(function* () {
      const { thread, runs } = yield* threads.getThreadRecords(input.threadId, ["runs"], {
        runIds: [input.runId],
      });
      const run = runs.find((candidate) => candidate.id === input.runId);
      const workspacePreparation = run?.workspacePreparation;
      if (run?.status !== "preparing" || workspacePreparation === undefined) return;
      if (!(yield* reservePreparation(input.commandId))) return;
      yield* scheduleRunPreparation(input, thread, run, workspacePreparation).pipe(
        Effect.onError(() => releasePreparation(input.commandId)),
      );
    }).pipe(Effect.exit);
    if (Exit.isFailure(scheduled)) {
      yield* failPreparedRun(
        input,
        input.threadId,
        input.runId,
        Cause.squash(scheduled.cause),
        false,
      );
    }
  });

  const retryPreparation: ThreadLaunchService["Service"]["retryPreparation"] = Effect.fn(
    "ThreadLaunchService.retryPreparation",
  )(function* (input) {
    const retry = yield* setupTracker.trackWorkspaceRetry(input.threadId);
    const { runs } = yield* threads
      .getThreadRecords(input.threadId, ["runs"], { runIds: [input.runId] })
      .pipe(
        Effect.mapError(
          (cause) =>
            new Orchestrator.OrchestratorProjectionError({ threadId: input.threadId, cause }),
        ),
      );
    // Wait for the previous preparation to release the recorded checkout.
    if (runs[0]?.status === "interrupted")
      yield* Effect.raceFirst(setupTracker.awaitWorkspaceRelease(input.threadId), retry.awaitStop);
    return yield* Effect.gen(function* () {
      const dispatched = yield* threads
        .dispatch({
          type: "prepared-run.retry",
          commandId: input.commandId,
          threadId: input.threadId,
          runId: input.runId,
        })
        .pipe(Effect.provideService(WorktreeSetupTracker.WorkspaceRetryStopped, retry.isStopped));
      yield* prepareRun(input);
      return dispatched;
    }).pipe(Effect.uninterruptible);
  }, Effect.scoped);

  const scheduleRunPreparation = Effect.fn("ThreadLaunchService.scheduleRunPreparation")(function* (
    input: ThreadLaunchPreparationInput,
    thread: OrchestrationV2ThreadProjection["thread"],
    run: OrchestrationV2ThreadProjection["runs"][number],
    workspacePreparation: ThreadLaunchWorkspaceStrategy,
  ) {
    const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    const reuse =
      workspacePreparation.type === "worktree" &&
      thread.worktreePath !== null &&
      thread.branch !== null
        ? {
            strategy: {
              type: "existing_worktree" as const,
              worktreePath: thread.worktreePath,
              branch: thread.branch,
            },
            reusedWorktree: { baseRef: workspacePreparation.baseRef },
          }
        : null;
    return yield* schedulePreparation(
      {
        commandId: input.commandId,
        projectId: thread.projectId,
        workspaceStrategy: reuse?.strategy ?? workspacePreparation,
        ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
        ...askedByAgent(thread, message),
        ...(reuse === null ? {} : { reusedWorktree: reuse.reusedWorktree }),
        ...(message === undefined
          ? {}
          : {
              initialMessage: {
                text: message.text,
                attachments: message.attachments,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.context ? { context: message.context } : {}),
                ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
              },
            }),
      },
      input.threadId,
      run.id,
    );
  });

  const resolveClientWorkspaceStrategy: ThreadLaunchService["Service"]["resolveClientWorkspaceStrategy"] =
    Effect.fn("ThreadLaunchService.resolveClientWorkspaceStrategy")(function* (input) {
      const strategy = input.workspaceStrategy;
      if (strategy.type !== "worktree") return strategy;
      const { baseRef, plainProjectBaseRef, ...worktree } = strategy;
      const hasSelectedRepositories = (worktree.repositories?.length ?? 0) > 0;
      if (baseRef !== undefined && hasSelectedRepositories) return { ...worktree, baseRef };
      if (yield* isNonGitProject(input.projectId)) {
        if (!hasSelectedRepositories) {
          const taskPlan = yield* taskFolders
            .plan({ projectId: input.projectId })
            .pipe(Effect.orElseSucceed(() => undefined));
          if (taskPlan === null) return { type: "root" };
        }
        return { ...worktree, baseRef: baseRef ?? plainProjectBaseRef ?? "HEAD" };
      }
      if (baseRef !== undefined) return { ...worktree, baseRef };
      if (input.commandId !== undefined) {
        const receipt = yield* receipts
          .getByCommandId(
            input.reuseExistingThread ? initialMessageCommandId(input.commandId) : input.commandId,
          )
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isSome(receipt) &&
          receipt.value.status === "accepted" &&
          receipt.value.commandType ===
            (input.reuseExistingThread ? "message.dispatch" : "thread.create") &&
          (input.threadId === undefined || receipt.value.threadId === input.threadId)
        ) {
          return { ...worktree, baseRef: plainProjectBaseRef ?? "HEAD" };
        }
      }
      return yield* new ThreadLaunchBaseRefRequiredError();
    });

  const childWorktreeRepositories: ThreadLaunchService["Service"]["childWorktreeRepositories"] =
    Effect.fn("ThreadLaunchService.childWorktreeRepositories")(function* (input) {
      const parentFolder =
        input.parentWorktreePath === null
          ? null
          : yield* taskFolders.find(input.parentWorktreePath);
      if (parentFolder !== null) {
        const repositories = parentFolder.repositories.map((repository) => ({
          path: repository.repositoryPath,
        }));
        yield* TaskFolders.requireSomeRepository(
          yield* taskFolders.plan({ projectId: input.projectId, repositories }),
        );
        return repositories;
      }
      // delegate_task cannot name repositories, so the agent cannot choose them for its child.
      const plan = yield* taskFolders.plan({ projectId: input.projectId, uncapped: true });
      yield* TaskFolders.requireSomeRepository(plan);
      // Past the cap, the launch's own default selection would take none of them. A layout
      // command picks its own checkouts from an empty selection, so it keeps that.
      return plan !== null &&
        !plan.laysOutFolder &&
        plan.repositories.length > TASK_FOLDER_DEFAULT_REPOSITORIES_MAX
        ? plan.repositories.map((repository) => ({ path: repository.path }))
        : undefined;
    });

  // This operation changes bookkeeping only. A partial checkout left behind stays a cleanup hold
  // until its thread is finished or works elsewhere.
  const reconcileLaunch: ThreadLaunchService["Service"]["reconcileLaunch"] = Effect.fn(
    "ThreadLaunchService.reconcileLaunch",
  )(
    function* (input) {
      const row = yield* claimFor(input.threadId, input.launchKey);
      if (
        !row ||
        row.ticket !== input.ticket ||
        row.checkout !== input.checkout ||
        row.retained ||
        (!row.failed && (row.owner_pid === null || isProcessAlive(row.owner_pid))) ||
        (row.shell_pid !== null && isProcessAlive(row.shell_pid))
      )
        return false;
      if (input.decision === "preserve-partial") {
        if (row.ready || row.bound || !row.blocking) return false;
        const rows = yield* sql`UPDATE worktree_launch_claims SET retained = 1, failed = 1
        WHERE thread_id = ${input.threadId} AND launch_key = ${input.launchKey}
          AND ticket = ${input.ticket} AND checkout = ${input.checkout}
          AND shell_pid IS ${row.shell_pid} AND retained = 0 AND ready = 0 AND bound = 0
          AND blocking = 1 RETURNING thread_id`;
        return rows.length === 1;
      }
      if (
        input.decision === "acknowledge-blocking-repair" ||
        input.decision === "acknowledge-unbound-repair"
      ) {
        // A ready ticket records the verified checkout before metadata dispatch.
        // Only explicit repair can resolve a crash on either side of that commit.
        const bound = input.decision === "acknowledge-blocking-repair" ? 1 : 0;
        if (
          !row.blocking ||
          !row.ready ||
          row.bound !== bound ||
          !row.identity ||
          !row.physical_path ||
          !row.physical_scope ||
          !row.scope_root
        )
          return false;
        const root = row.scope_root ?? row.checkout;
        return yield* withBindingReservation(
          fs,
          paths,
          root,
          Effect.gen(function* () {
            const project = Option.getOrNull(
              yield* projects.getById(ProjectId.make(row.project_id)),
            );
            if (
              !project ||
              project.deletedAt !== null ||
              project.workspaceRoot !== row.project_root ||
              (yield* setupTracker.get(input.threadId))?.phase === "running" ||
              (yield* fs.realPath(root)) !== row.physical_scope ||
              (yield* fs.realPath(row.checkout)) !== row.physical_path ||
              (yield* checkoutIdentity(row.project_root, row.checkout)) !== row.identity ||
              !(yield* matchesBranch(row.checkout, row.branch)) ||
              !(yield* soleOwner(input.threadId, root)) ||
              (yield* launchPending(sql, fs, paths, input.threadId, row.checkout, row.ticket))
            )
              return false;
            const owner = yield* threads.getThreadShell(input.threadId);
            if (
              owner &&
              (owner.activeRunId ||
                owner.pendingRuntimeRequest ||
                owner.pendingBackgroundTasks?.length ||
                (owner.worktreePath === row.checkout && owner.branch !== row.branch))
            )
              return false;
            if (
              (row.shell_pid !== null && isProcessAlive(row.shell_pid)) ||
              (yield* checkoutIdentity(row.project_root, row.checkout)) !== row.identity ||
              !(yield* matchesBranch(row.checkout, row.branch))
            )
              return false;
            // Only an explicit repair can release a blocking ticket. The ordinary
            // removal guards still decide whether the checkout may ever go.
            const resolved = yield* sql`DELETE FROM worktree_launch_claims
          WHERE thread_id = ${input.threadId} AND launch_key = ${input.launchKey}
            AND checkout = ${input.checkout} AND ticket = ${input.ticket}
            AND identity = ${row.identity} AND branch = ${row.branch}
            AND shell_pid IS ${row.shell_pid} AND failed = ${row.failed}
            AND owner_pid IS ${row.owner_pid} AND project_id = ${row.project_id}
            AND project_root = ${row.project_root} AND physical_path = ${row.physical_path}
            AND physical_scope = ${row.physical_scope} AND scope_root = ${row.scope_root}
            AND blocking = 1 AND bound = ${bound} AND ready = 1 AND retained = 0
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${input.threadId} AND status IN ('preparing','queued','starting','running','waiting'))
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${input.threadId} AND effect_type = 'provider-runtime.continue'
              AND status IN ('pending','running'))
          RETURNING thread_id`;
            return resolved.length === 1;
          }),
        );
      }
      if (
        row.blocking ||
        !row.ready ||
        !row.identity ||
        (yield* checkoutIdentity(row.project_root, row.checkout)) !== row.identity
      )
        return false;
      const rows = yield* sql`DELETE FROM worktree_launch_claims
      WHERE thread_id = ${input.threadId} AND launch_key = ${input.launchKey}
        AND ticket = ${input.ticket} AND checkout = ${input.checkout} AND identity = ${row.identity}
        AND shell_pid IS ${row.shell_pid} AND blocking = 0 AND retained = 0 RETURNING thread_id`;
      return rows.length === 1;
    },
    Effect.orElseSucceed(() => false),
  );

  return ThreadLaunchService.of({
    reconcileLaunch,
    launch,
    checkWorktreeBase,
    isNonGitProject,
    childWorktreeRepositories,
    resolveClientWorkspaceStrategy,
    retryPreparation,
    prepareRun,
  });
});

export const layer = Layer.effect(ThreadLaunchService, make);
