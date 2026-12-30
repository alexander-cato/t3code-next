import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { deliveryFacts, taskPullRequests, resolveTaskStages } from "@t3tools/shared/taskStages";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { exhaustedUsageWindow, resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { exceededDispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { WORKSPACE_PREPARATION_INPUT } from "../orchestration-v2/Orchestrator.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { lastKnownChecksState } from "../orchestration-v2/pullRequestWatch.ts";
import { questionHandoffInstructions } from "../orchestration-v2/questionHandoff.ts";
import { workerToolTypes } from "../orchestration-v2/workerHealth.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrchestratorContext from "./OrchestratorContext.ts";
import { NO_RETURN } from "./OrchestratorReports.ts";
import {
  changeAssignment,
  observeTaskLinks,
  ownsReviewTarget,
  latestDelivery,
  observeRecoveryChecks,
  taskStatus,
  publicTask,
  projectTask,
} from "./OrchestratorTasks.ts";
import {
  type AgentRow,
  type WorkQuery,
  PAGE_SIZE,
  BASELINE,
  isAgentBusy,
  isFenced,
  OrchestratorStore,
  type QueuedLaunch,
  type QueueRow,
} from "./OrchestratorStore.ts";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  RESTART_PROMPT_UNCONFIRMED,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  isOrchestratorThreadId,
  isGlobalOrchestratorThreadId,
  type OrchestratorHistory,
  type OrchestratorHistoryInput,
  type OrchestratorTask,
  type OrchestratorEvidence,
  type OrchestratorTaskPlan,
  type OrchestratorWorkPage,
  type ProjectTasksInput,
  projectTaskGroup,
  type ProjectTaskPage,
  type WorkOverview,
  type WorkOverviewInput,
  type ProjectTask,
  ORCHESTRATOR_RECOVERY_LIMIT,
  makeOrchestratorThreadId,
  type Orchestrator,
  type OrchestratorContextResult,
  OrchestratorError,
  type OrchestratorFileContent,
  type OrchestratorList,
  ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
  type OrchestratorSetAgentInput,
  type OrchestratorSetAgentLimitInput,
  type OrchestratorWriteFileInput,
} from "@t3tools/contracts/orchestrators";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as Settings,
} from "@t3tools/contracts/settings";

/** A turn the user started may be a conversation, and a cut-off one may resume by itself. */
const SETTLE_DELAY = 2 * 60_000;
const QUIET_AFTER = 20 * 60_000;
/** Between tries to message an orchestrator that refuses, such as one switching providers. */
const RETRY_AFTER = 5 * 60_000;
const SWEEP_INTERVAL = 15_000;
const LISTED_SETTLED_AGENTS = 20;
const REPORTED_RESULT_CHARS = 2_000;

const WATCHED_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.provider-switched",
  "thread.metadata-updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "runtime-request.updated",
]);

const isAttachmentClaimError = Schema.is(AttachmentClaims.AttachmentClaimError);
const isDiskFull = (error: unknown): error is AttachmentClaims.AttachmentClaimError =>
  isAttachmentClaimError(error) && error.reason === "disk";
const isOrchestratorError = Schema.is(OrchestratorError);

const isUsableProvider = (provider: ServerProvider, settings: Settings, projectId: ProjectId) =>
  provider.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  isProviderAvailable(provider) &&
  resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);

const firstUsableModel = (
  providers: ReadonlyArray<ServerProvider>,
  settings: Settings,
  projectId: ProjectId,
) => {
  for (const provider of providers) {
    const models = provider.models.filter((model) => !model.isCustom);
    const model = models.find((model) => model.isDefault) ?? models[0] ?? provider.models[0];
    if (model !== undefined && isUsableProvider(provider, settings, projectId)) {
      return { instanceId: provider.instanceId, model: model.slug };
    }
  }
  return null;
};

/** Something an agent did that its orchestrator should hear about once. */
interface News {
  readonly key: string;
  /** Null when the orchestrator has nothing to do about it. */
  readonly text: string | null;
  readonly outcome: "completed" | "failed" | "updated";
  readonly resultRunId?: RunId;
  readonly sourceQuestion?: NonNullable<OrchestrationV2Notification["sourceQuestion"]>;
  readonly dueAt: number;
  readonly recovery?: boolean;
  /**
   * A final notice stays in this conversation instead of answering another one's request. After a
   * "gap", that request still counts the worker's result as missing.
   */
  readonly local?: "told" | "gap";
  readonly handoff?: { readonly key: string; readonly retry: boolean };
}

const progressKey = (
  shell: OrchestrationV2ThreadShell,
  task?: OrchestratorTask,
  assignmentId?: string | null,
  recovery = false,
) => {
  const links = taskPullRequests(shell, task);
  const openChecks =
    recovery &&
    links.some(({ snapshot }) => snapshot?.state !== "merged" && snapshot?.state !== "closed");
  return OrchestratorContext.digest(
    JSON.stringify([
      shell.id,
      ...(assignmentId ? [assignmentId] : []),
      shell.latestUserAuthoredMessageAt &&
        DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt),
      openChecks ? null : shell.stage,
      task?.outcome,
      task?.target,
      task?.evidence,
      task?.waitFor,
      task?.dependsOn,
      // Closing a sibling does not replenish the budget for a remaining open PR.
      openChecks
        ? ["checks", task?.recoveryChecks?.revision]
        : links.map((link) => {
            const { url, snapshot, watch, endedWatch } = link;
            // Stopping a watch or losing CI from the summary is not progress on an open pull request.
            // A finished one keeps its key, or its delivery would be reported again.
            const finished = snapshot?.state === "merged" || snapshot?.state === "closed";
            const checks = watch ?? (finished ? undefined : endedWatch);
            return [
              url,
              snapshot?.state,
              finished ? snapshot?.checksState : lastKnownChecksState(link, checks),
              snapshot?.reviewDecision,
              snapshot?.mergeability,
              snapshot?.isDraft,
              snapshot?.rebaseRequired,
              checks?.headSha,
              checks?.awaitingApproval,
              checks?.failedChecks,
            ];
          }),
    ]),
  );
};

// A different action can warrant another notice in the same run without restoring attempts.
// Summary gaps and watch lifecycle changes must leave the notice alone.
function recoveryActionKey(shell: OrchestrationV2ThreadShell, task: OrchestratorTask) {
  const actions = taskPullRequests(shell, task)
    .filter(({ snapshot }) => !snapshot || snapshot.state === "open")
    .map(
      ({ url, snapshot }) =>
        [
          url,
          snapshot?.mergeability === "conflicting",
          !!snapshot?.rebaseRequired,
          snapshot?.reviewDecision === "changes-requested",
          snapshot?.reviewDecision === "review-required",
          !!snapshot?.isDraft,
        ] as const,
    )
    .toSorted(([a], [b]) => a.localeCompare(b));
  return actions.length ? OrchestratorContext.digest(JSON.stringify(actions)) + ":" : "";
}

const reportDigest = (
  shell: OrchestrationV2ThreadShell,
  news: News,
  text: string,
  task?: OrchestratorTask,
  assignmentId?: string | null,
) =>
  OrchestratorContext.digest(
    JSON.stringify([
      news.outcome,
      news.text,
      text,
      shell.lastError,
      shell.pendingRuntimeRequest?.id,
      shell.pendingDecisionCount,
      assignmentId ?? task?.nextAction,
      progressKey(shell, task, assignmentId),
    ]),
  );

function canReceiveReports(lead: OrchestrationV2ThreadShell, now: number) {
  return (
    lead.latestRunId !== null &&
    !lead.latestRunStopRequested &&
    lead.settledOverride !== "settled" &&
    !isFenced(lead) &&
    !isSnoozed(lead, now) &&
    !isAgentBusy(lead) &&
    !(
      lead.status === "failed" &&
      (lead.lastErrorClass === "usage_limit" || lead.lastErrorCode === RESTART_PROMPT_UNCONFIRMED)
    )
  );
}

const describeOutcome = (task: OrchestratorTask) =>
  `${task.outcome}${task.target ? ` on ${task.target}` : ""}`;

/** When the task's work last moved: its run ended or a pull request merged. */
const workEndedAt = (
  shell: OrchestrationV2ThreadShell,
  task: OrchestratorTask,
  undatedMerge: (syncedAt: string) => number,
) =>
  Math.max(
    shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : 0,
    ...taskPullRequests(shell, task).map(({ snapshot }) =>
      snapshot?.state !== "merged"
        ? 0
        : snapshot.mergedAt
          ? Date.parse(snapshot.mergedAt)
          : undatedMerge(snapshot.syncedAt),
    ),
  );

const quote = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

export const handoffCommandId = (caller: ThreadId, projectId: ProjectId, key: string) =>
  `orchestrator-handoff:${OrchestratorContext.digest([caller, projectId, key].map(encodeURIComponent).join("/"))}`;

export class OrchestratorService extends Context.Service<
  OrchestratorService,
  {
    readonly handoffReports: OrchestratorStore["Service"]["handoffReports"];
    readonly list: Effect.Effect<OrchestratorList>;
    readonly subscribe: Stream.Stream<OrchestratorList>;
    /** The project's orchestrator chat, created when it has none in use. Starts no turn. */
    readonly open: (
      projectId: ProjectId,
      global?: boolean,
    ) => Effect.Effect<ThreadId, OrchestratorError>;
    readonly projectTasks: (
      input: ProjectTasksInput,
      canWriteSourceControl?: boolean,
    ) => Effect.Effect<ProjectTaskPage, OrchestratorError>;
    /** Open tasks and what shipped today in every project that has an orchestrator. */
    readonly workOverview: (
      input: WorkOverviewInput,
      canWriteSourceControl?: boolean,
    ) => Effect.Effect<WorkOverview, OrchestratorError>;
    readonly history: (
      input: OrchestratorHistoryInput,
    ) => Effect.Effect<OrchestratorHistory, OrchestratorError>;
    readonly status: (
      input: OrchestratorHistoryInput,
      history: boolean,
      projectId?: ProjectId,
      fits?: (page: OrchestratorWorkPage) => boolean,
    ) => Effect.Effect<OrchestratorWorkPage, OrchestratorError>;
    readonly reissueReport: (
      caller: OrchestrationV2ThreadShell,
      key: string,
    ) => Effect.Effect<{ threadId: ThreadId; handoffKey: string }, OrchestratorError>;
    readonly handoff: (
      caller: ThreadId,
      projectId: ProjectId,
      key: string,
      message: string,
    ) => Effect.Effect<ThreadId, OrchestratorError>;
    readonly updateTask: (
      caller: ThreadId,
      threadId: ThreadId,
      change: { plan: OrchestratorTaskPlan | null } | { evidence: OrchestratorEvidence },
    ) => Effect.Effect<OrchestratorTask | null, OrchestratorError>;
    /** True once the request is satisfied. A project awaiting a provider may try again. */
    readonly provision: (projectId: ProjectId) => Effect.Effect<boolean, OrchestratorError>;
    /** With `caller`, an agent's request: it may drop only the launches its own chat queued. */
    readonly setAgent: (
      input: OrchestratorSetAgentInput,
      addedBy?: AgentRow["addedBy"],
      caller?: ThreadId,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly isQueued: (
      orchestratorThreadId: ThreadId,
      threadId: ThreadId,
    ) => Effect.Effect<boolean>;
    /**
     * Runs a launch whose thread joins `orchestratorThreadId` before its first turn. With `queued`,
     * a launch past the orchestrator's agent limit waits in its queue instead, and gives null.
     */
    readonly launchAgent: <A, E, R>(
      agent: {
        readonly threadId: ThreadId;
        readonly orchestratorThreadId: ThreadId;
        readonly origin?: OrchestrationV2ThreadShell;
      },
      launch: Effect.Effect<A, E, R>,
      queued?: QueuedLaunch,
      bypassLimit?: boolean,
      plan?: OrchestratorTaskPlan,
    ) => Effect.Effect<A | null, E | OrchestratorError, R>;
    readonly setAgentLimit: (
      input: OrchestratorSetAgentLimitInput,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly context: (
      orchestratorThreadId: ThreadId,
    ) => Effect.Effect<OrchestratorContextResult, OrchestratorError>;
    readonly readFile: (
      orchestratorThreadId: ThreadId,
      path: string,
    ) => Effect.Effect<OrchestratorFileContent, OrchestratorError>;
    readonly writeFile: (
      input: OrchestratorWriteFileInput,
    ) => Effect.Effect<{ readonly version: string | null }, OrchestratorError>;
  }
>()("t3/orchestrators/OrchestratorService") {}

const sameWakes = (a: ReadonlyMap<ThreadId, string>, b: ReadonlyMap<ThreadId, string>) =>
  a.size === b.size && [...a].every(([threadId, at]) => b.get(threadId) === at);

/** The engine calls orchestrators make. */
export interface OrchestratorDependencies {
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    | "dispatch"
    | "getMessagesById"
    | "getShellSnapshot"
    | "restartContinuationPending"
    | "getThreadEventSequence"
    | "getThreadRecords"
    | "getThreadShell"
    | "streamDomainEvents"
  >;
  readonly launches: Pick<ThreadLaunch.ThreadLaunchService["Service"], "launch">;
  /** Copies a queued launch's files, starts it, and removes copies that went unused. */
  readonly intake: {
    readonly claim: (
      ...args: Parameters<typeof ThreadMessageIntake.claimLaunch>
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof ThreadMessageIntake.claimLaunch>>,
      AttachmentClaims.AttachmentClaimError
    >;
    readonly launch: (
      ...args: Parameters<typeof ThreadMessageIntake.launchClaimed>
    ) => Effect.Effect<
      ThreadLaunch.ThreadLaunchResult,
      Effect.Error<ReturnType<typeof ThreadMessageIntake.launchClaimed>>
    >;
    readonly release: (
      ...args: Parameters<typeof AttachmentClaims.releaseLaunchCopies>
    ) => Effect.Effect<void>;
  };
  readonly projects: Pick<
    ProjectService.ProjectService["Service"],
    "getById" | "listShells" | "withProjectLock"
  >;
  readonly providers: Pick<ProviderRegistry.ProviderRegistry["Service"], "getProviders">;
  readonly scheduledTasks: Pick<
    ScheduledTaskService.ScheduledTaskService["Service"],
    "subscribeList"
  >;
}

export const make = Effect.fnUntraced(function* ({
  threads,
  launches,
  intake,
  projects,
  providers,
  scheduledTasks,
}: OrchestratorDependencies) {
  const store = yield* OrchestratorStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const wake = yield* Queue.dropping<void>(1);
  const serviceScope = yield* Effect.scope;
  /** By chat: the soonest run of an enabled scheduled task bound to it. */
  const nextWakeAt = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map());
  const lock = yield* Semaphore.make(1);
  const fileLock = yield* Semaphore.make(1);

  const publicError =
    (message: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((cause) =>
          isOrchestratorError(cause) ? Effect.void : Effect.logWarning(message, { cause }),
        ),
        Effect.mapError((cause) =>
          isOrchestratorError(cause) ? cause : new OrchestratorError({ message }),
        ),
      );

  const liveShell = (id: ThreadId) =>
    threads
      .getThreadShell(id)
      .pipe(
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null || shell.archivedAt !== null ? null : shell,
        ),
      );

  const requireOrchestrator = Effect.fnUntraced(function* (id: ThreadId) {
    const shell = isOrchestratorThreadId(id) ? yield* liveShell(id) : null;
    if (
      shell === null ||
      isFenced(shell) ||
      (isGlobalOrchestratorThreadId(id) && (yield* store.global)?.threadId !== id)
    ) {
      return yield* new OrchestratorError({ message: "This orchestrator is no longer available." });
    }
    return shell;
  });

  const readList = Effect.gen(function* () {
    const agents = yield* store.listedAgents;
    const launched = new Set(
      agents.filter((agent) => agent.addedBy === "orchestrator").map((agent) => agent.threadId),
    );
    const queue = yield* store.queue;
    const limits = yield* store.agentLimits;
    const wakes = yield* Ref.get(nextWakeAt);
    const global = yield* store.global;
    const entries = yield* Effect.forEach(
      [...(yield* store.orchestrators), ...(global ? [global] : [])],
      Effect.fnUntraced(function* (orchestrator) {
        const own = agents.filter((agent) => agent.orchestratorThreadId === orchestrator.threadId);
        const settled = own.filter((agent) => agent.settled);
        const context = yield* OrchestratorContext.listFiles(
          global?.threadId === orchestrator.threadId
            ? store.globalDirectory
            : store.directory(orchestrator.projectId),
        ).pipe(Effect.provide(files));
        const wakeAt = wakes.get(orchestrator.threadId);
        return {
          ...orchestrator,
          ...(wakeAt === undefined ? {} : { nextWakeAt: wakeAt }),
          ...(orchestrator.threadId === global?.threadId
            ? { workOverview: true as const }
            : {
                agentLimit: limits.get(orchestrator.projectId) ?? ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
              }),
          queue: queue.flatMap(
            ({ orchestratorThreadId, threadId, title, queuedAt, task, launch }) =>
              orchestratorThreadId === orchestrator.threadId
                ? [
                    {
                      threadId,
                      title,
                      queuedAt,
                      ...(task ? { task: publicTask(task) } : {}),
                      ...(launch.projectId === orchestrator.projectId
                        ? {}
                        : { projectId: launch.projectId }),
                    },
                  ]
                : [],
          ),
          agents: [
            ...own.filter((agent) => !agent.settled),
            ...settled.slice(0, LISTED_SETTLED_AGENTS),
          ].map(({ orchestratorThreadId: _, task, ...agent }) => {
            if (!task) return agent;
            const launchedDependencies = task.dependsOn?.filter((id) => launched.has(id));
            return {
              ...agent,
              task: {
                ...publicTask(task),
                ...(launchedDependencies?.length ? { launchedDependencies } : {}),
              },
            };
          }),
          olderAgentCount: Math.max(0, settled.length - LISTED_SETTLED_AGENTS),
          contextUpdatedAt:
            context
              .map((file) => file.updatedAt)
              .toSorted()
              .at(-1) ?? null,
        } satisfies Orchestrator;
      }),
    );
    return {
      orchestrators: entries.filter((entry) => entry.threadId !== global?.threadId),
      global: entries.find((entry) => entry.threadId === global?.threadId) ?? null,
    } satisfies OrchestratorList;
  });
  const current = yield* SubscriptionRef.make<OrchestratorList | null>(null);
  const publish = Effect.gen(function* () {
    const next = yield* readList;
    // oxlint-disable-next-line effecttsgo/global-json-in-effect -- compares plain wire data.
    if (JSON.stringify(next) !== JSON.stringify(yield* SubscriptionRef.get(current)))
      yield* SubscriptionRef.set(current, next);
    return next;
  });

  // Agents to look at on the next sweep: all of them after a start, then only ones with events.
  const watched = new Set<ThreadId>();
  const waitingForVisit = new Set<ThreadId>();
  const changedLeads = new Set<ThreadId>();
  /** Answers from project leads to look for on the next sweep. True at the start, as after a crash. */
  let returnsDue = true;
  /** When to look for them again without an event. */
  let returnsAt = Infinity;
  /** Leads that owe Global an answer while their agents still work. An agent that ends may end the wait. */
  const awaitedLeads = new Set<ThreadId>();
  let queueWakeAt = Infinity;
  const notice = (id: ThreadId) =>
    Effect.sync(() => watched.add(id)).pipe(Effect.andThen(Queue.offer(wake, undefined)));

  const newsOf = Effect.fn("OrchestratorService.newsOf")(function* (
    shell: OrchestrationV2ThreadShell,
    now: number,
  ) {
    const runId = shell.latestRunId;
    if (runId === null) return null;
    if (!isAgentBusy(shell)) {
      // Uncertain delivery is never resent, but the lead still needs one report so it can check
      // the worker's last turn before sending anything to it again.
      if (shell.status === "failed" && shell.lastErrorCode === RESTART_PROMPT_UNCONFIRMED)
        return {
          key: `unconfirmed:${runId}:${shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : ""}`,
          text: "stopped because delivery of its last message could not be confirmed. Check its last turn and anything it started before sending it more work.",
          outcome: "failed",
          resultRunId: runId,
          dueAt: 0,
        } satisfies News;
      const stopped = shell.latestRunStopRequested === true || shell.status === "rolled_back";
      const cutOff = shell.status === "interrupted" || shell.status === "cancelled";
      const requestedAt = shell.latestRunRequestedAt ?? null;
      const userSentAt = shell.latestUserAuthoredMessageAt ?? null;
      const byUser =
        requestedAt !== null &&
        userSentAt !== null &&
        DateTime.toEpochMillis(userSentAt) >= DateTime.toEpochMillis(requestedAt);
      const endedAt = shell.latestRunCompletedAt ?? shell.updatedAt;
      return {
        // Retrying a failed workspace setup ends the same run a second time.
        key: `run:${runId}:${shell.status}:${shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : ""}`,
        // The user or the orchestrator stopped it on purpose.
        text: stopped
          ? null
          : shell.status === "failed"
            ? `failed${shell.lastError ? `: ${shell.lastError.slice(0, 300)}` : "."}`
            : cutOff
              ? "was cut off before it finished."
              : byUser
                ? "finished a turn the user asked for."
                : "finished its turn.",
        outcome: shell.status === "failed" || cutOff ? "failed" : "completed",
        resultRunId: runId,
        dueAt: byUser || cutOff ? DateTime.toEpochMillis(endedAt) + SETTLE_DELAY : 0,
      } satisfies News;
    }
    const request = shell.pendingRuntimeRequest;
    if (request !== null) {
      // Only the user can approve something or fill in a secret.
      if (request.userOnly === true || request.kind !== "user_input") return null;
      const sourceQuestion = { threadId: shell.id, requestId: request.id };
      return {
        key: `request:${request.id}`,
        text: `asked a question. ${questionHandoffInstructions(sourceQuestion)}`,
        sourceQuestion,
        outcome: "updated",
        dueAt: 0,
      } satisfies News;
    }
    const activeRunId = shell.activeRunId;
    const latestRunAt = shell.latestRunStartedAt ?? shell.latestRunRequestedAt ?? null;
    if (
      activeRunId === null ||
      shell.blockedOnThreadWait === true ||
      (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
      (activeRunId === runId &&
        latestRunAt !== null &&
        now - DateTime.toEpochMillis(latestRunAt) < QUIET_AFTER)
    ) {
      return null;
    }
    const { runs, turnItems } = yield* threads.getThreadRecords(shell.id, ["runs", "turnItems"], {
      runIds: [activeRunId],
      turnItemRunIds: [activeRunId],
      turnItemTypes: [...workerToolTypes, "assistant_message", "reasoning", "proposed_plan"],
    });
    const run = runs.find((candidate) => candidate.id === activeRunId);
    if (run === undefined || run.status === "preparing" || !ThreadManagement.isActiveRun(run))
      return null;
    if (run.startedAt === null) {
      // Queue promotion stamps the starter. A prepared workspace can release it later.
      const {
        runs: [startingRun],
        turnItems: starters,
      } = yield* threads.getThreadRecords(shell.id, ["runs", "turnItems"], {
        runIds: [activeRunId],
        turnItemRunIds: [activeRunId],
        turnItemTypes: ["user_message", "notification", "command_execution"],
      });
      if (startingRun?.status !== "starting" || startingRun.startedAt !== null) return null;
      const preparation = starters.find(
        (item) => item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT,
      );
      const starter = starters.find(
        (item) => item.type === "user_message" || item.type === "notification",
      );
      const activatedAt = preparation === undefined ? starter?.startedAt : preparation.completedAt;
      if (activatedAt == null || now - DateTime.toEpochMillis(activatedAt) < QUIET_AFTER)
        return null;
      return {
        key: `quiet:${activeRunId}`,
        text: "has been waiting for its turn to start for 20 minutes. Check its thread.",
        outcome: "updated",
        dueAt: 0,
      } satisfies News;
    }
    const providerItems = turnItems.filter(
      (item) => item.type !== "command_execution" || item.input !== WORKSPACE_PREPARATION_INPUT,
    );
    const toolRunning = providerItems.some(
      (item) =>
        workerToolTypes.some((type) => type === item.type) &&
        ["pending", "running", "waiting"].includes(item.status),
    );
    const activeAt = providerItems.reduce(
      (latest, item) => Math.max(latest, DateTime.toEpochMillis(item.updatedAt)),
      DateTime.toEpochMillis(run.startedAt),
    );
    if (toolRunning || now - activeAt < QUIET_AFTER) return null;
    return {
      key: `quiet:${activeRunId}`,
      text:
        providerItems.length === 0
          ? "has shown no activity since its turn started 20 minutes ago. Check its thread, then restart it or stop it."
          : "has shown no activity for 20 minutes. Check its thread, then nudge it or stop it.",
      outcome: "updated",
      dueAt: 0,
    } satisfies News;
  });

  const lastMessage = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["assistant_message"],
    });
    const text = turnItems
      .flatMap((item) => (item.type === "assistant_message" ? [item.text.trim()] : []))
      .findLast((text) => text !== "");
    return text ?? null;
  });

  const providerReady = Effect.fnUntraced(function* (lead: OrchestrationV2ThreadShell) {
    if (lead.limitRecovery?.autoResume || lead.limitRecovery?.snooze) return false;
    const now = yield* Clock.currentTimeMillis;
    const defaults = resolveProjectSettings(
      yield* serverSettings.getSettings,
      lead.projectId,
    ).settings;
    return (yield* providers.getProviders).some(
      (provider) =>
        provider.instanceId === lead.providerInstanceId &&
        isUsableProvider(provider, defaults, lead.projectId) &&
        !exhaustedUsageWindow(provider, now, lead.modelSelection.model),
    );
  });

  const refusals = new Map<ThreadId, { readonly count: number; readonly retryAt: number }>();

  const needsSettledRun = (row: AgentRow, news: News) =>
    news.recovery || news.outcome === "failed" || (!row.task && news.outcome === "completed");

  const resuming = (shell: OrchestrationV2ThreadShell) =>
    shell.latestRunId === null
      ? Effect.succeed(false)
      : threads.restartContinuationPending({
          id: shell.latestRunId,
          threadId: shell.id,
          status: shell.status,
        });

  const hasPendingInput = Effect.fnUntraced(function* (id: ThreadId) {
    const pending = yield* threads.getThreadRecords(id, ["runs", "turnItems"], {
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["pending"],
    });
    return (
      pending.runs.length > 0 ||
      pending.turnItems.some(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
      )
    );
  });

  const tell = Effect.fn("OrchestratorService.tell")(function* (
    orchestrator: OrchestrationV2ThreadShell,
    reports: ReadonlyArray<{
      readonly row: AgentRow;
      readonly shell: OrchestrationV2ThreadShell;
      readonly news: News;
    }>,
  ) {
    const sections: string[] = [];
    const fresh: ((typeof reports)[number] & { digest: string | null })[] = [];
    for (const report of reports) {
      const { shell, row, news } = report;
      const text =
        news.resultRunId === undefined ? null : yield* lastMessage(shell.id, news.resultRunId);
      // Hash the complete result before clipping. A new request, changed evidence or PR state must still get through.
      const digest =
        news.resultRunId === undefined || news.recovery || news.local
          ? null
          : reportDigest(shell, news, text ?? "", row.task, row.assignmentId);
      if (digest !== null && digest === row.reportDigest) {
        yield* store.setReported(row, news.key, digest);
        continue;
      }
      const result =
        text !== null && text.length > REPORTED_RESULT_CHARS
          ? `${text.slice(0, REPORTED_RESULT_CHARS)}… (cut off, read the thread for the rest)`
          : text;
      const link = formatThreadLink({ environmentId: null, threadId: shell.id }, shell.title);
      sections.push(`Agent ${link} ${news.text}${result === null ? "" : `\n${quote(result)}`}`);
      fresh.push({ ...report, digest });
    }
    const [first] = fresh;
    if (first === undefined) return;
    // Repeating the same report after a crash replays the command instead of waking it twice. A
    // refusal is replayed as well, so the next try needs another id.
    const refused = refusals.get(orchestrator.id)?.count ?? 0;
    const keys = fresh
      .map(({ news }) =>
        news.sourceQuestion === undefined
          ? news.key
          : `${news.sourceQuestion.threadId} ${news.key}`,
      )
      .toSorted();
    const id = first.news.handoff?.retry
      ? `orchestrator-return:${OrchestratorContext.digest(first.news.handoff.key)}`
      : `orchestrator-news:${OrchestratorContext.digest(
          `${orchestrator.id} ${keys.join(" ")}${refused === 0 ? "" : ` ${refused}`}`,
        )}`;
    const only = fresh.length === 1 ? first : undefined;
    const handoff = only?.news.handoff;
    const sourceQuestion = only?.news.sourceQuestion;
    const now = yield* Clock.currentTimeMillis;
    // The shell omits held messages. An unread steer can also still be turning into a queued run.
    const sequence = yield* threads.getThreadEventSequence(orchestrator.id);
    const lead = yield* liveShell(orchestrator.id);
    if (
      !lead ||
      lead.latestRunId !== orchestrator.latestRunId ||
      !canReceiveReports(lead, now) ||
      (yield* resuming(lead))
    ) {
      return;
    }
    if (yield* hasPendingInput(lead.id)) return;
    const sources = new Map<ThreadId, number>();
    const restartSources = new Map<ThreadId, RunId>();
    const assignments = new Map<ThreadId, string | null>();
    let stale = false;
    if (lead.latestRunId !== null) restartSources.set(lead.id, lead.latestRunId);
    for (const { row, shell, news } of fresh) {
      if (row.task) assignments.set(row.threadId, row.assignmentId ?? null);
      if (!news.handoff && !needsSettledRun(row, news)) continue;
      if (shell.latestRunId !== null) restartSources.set(shell.id, shell.latestRunId);
      sources.set(shell.id, yield* threads.getThreadEventSequence(shell.id));
      const live = yield* liveShell(shell.id);
      // A handoff receipt binds this exact shell and task. Other reports only need the run they
      // describe to still be the latest, since they tell the lead to verify the current state.
      const moved = news.handoff
        ? !Equal.equals(shell, live) || !Equal.equals(row.task, yield* store.task(shell.id))
        : live?.latestRunId !== shell.latestRunId || live.status !== shell.status;
      if (moved) {
        watched.add(shell.id);
        stale = true;
      }
    }
    if (stale) {
      yield* Queue.offer(wake, undefined);
      return;
    }
    const sent = yield* threads
      .dispatch(
        {
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: orchestrator.id,
          messageId: MessageId.make(`message:${id}`),
          text: handoff?.retry
            ? `Check the unanswered handoff ${handoff.key}. Read the original request and all assigned worker results in order. Return only a verified result. Do not repeat the work.`
            : sections.join("\n\n"),
          ...(handoff?.retry
            ? {}
            : {
                notification: {
                  source: {
                    kind: "subagent" as const,
                    ...(only === undefined ? {} : { childThreadId: only.shell.id }),
                  },
                  ...(sourceQuestion === undefined ? {} : { sourceQuestion }),
                  outcome: fresh.some(({ news }) => news.outcome === "failed")
                    ? ("failed" as const)
                    : (only?.news.outcome ?? "updated"),
                  summary:
                    only === undefined
                      ? `${fresh.length} agents have news`
                      : `${only.shell.title.trim() || "Agent"} ${
                          sourceQuestion !== undefined
                            ? "asked a question"
                            : only.news.outcome === "completed"
                              ? "finished"
                              : only.news.outcome === "failed"
                                ? "failed"
                                : "needs attention"
                        }`,
                },
              }),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        sequence,
        {
          sources,
          restartSources,
          assignments,
          ...(handoff
            ? {
                validate: Effect.gen(function* () {
                  const route = yield* store.handoffReports.route(
                    lead,
                    first.shell,
                    handoff.key,
                    yield* Clock.currentTimeMillis,
                    handoff.retry,
                  );
                  return (
                    route === (handoff.retry ? "retry" : "separate") && (yield* providerReady(lead))
                  );
                }).pipe(Effect.orElseSucceed(() => false)),
              }
            : {}),
          record: Effect.gen(function* () {
            if (handoff?.retry) {
              yield* store.handoffReports.closeRetry(handoff.key);
              return;
            }
            if (handoff && first.shell.latestRunId)
              yield* store.handoffReports.recordNotice(
                first.shell.id,
                handoff.key,
                first.shell.latestRunId,
                id,
                now + RETRY_AFTER,
              );
            for (const { row, shell, news, digest } of fresh) {
              // Told on the ordinary path, this worker no longer holds its siblings' request open.
              if (
                !news.handoff &&
                !news.recovery &&
                news.local !== "gap" &&
                news.outcome !== "updated" &&
                row.handoffKey &&
                row.awaitingNotice &&
                shell.latestRunId
              )
                yield* store.handoffReports.recordNotice(
                  shell.id,
                  row.handoffKey,
                  shell.latestRunId,
                  id,
                  NO_RETURN,
                );
              if (news.recovery) {
                // A later dependency check in this sweep may have recorded a merge since we built the report.
                const task = yield* store.task(row.threadId);
                if (task)
                  yield* store.saveTask(row.threadId, {
                    ...task,
                    attempts: task.attempts + 1,
                    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
                  });
              }
              yield* store.setReported(row, news.key, digest);
            }
          }),
        },
      )
      .pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // A person wrote while the report was being prepared. Keep the batch for the next idle event.
            if ((yield* threads.getThreadEventSequence(orchestrator.id)) !== sequence) return false;
            for (const [threadId, expected] of sources) {
              if ((yield* threads.getThreadEventSequence(threadId)) !== expected) return false;
            }
            for (const [threadId, id] of restartSources) {
              const shell = yield* liveShell(threadId);
              if (!shell || shell.latestRunId !== id || (yield* resuming(shell))) return false;
            }
            refusals.set(orchestrator.id, { count: refused + 1, retryAt: now + RETRY_AFTER });
            return yield* cause;
          }),
        ),
      );
    if (!sent) return;
    refusals.delete(orchestrator.id);
    return true;
  });

  const threadName = Effect.fnUntraced(function* (id: ThreadId) {
    const shell = yield* threads.getThreadShell(id);
    return shell === null
      ? `the removed chat ${id}`
      : formatThreadLink({ environmentId: null, threadId: id }, shell.title);
  });

  /** When to say a prerequisite is gone. One out of recovery checks gets its last check's time. */
  const prerequisiteDueAt = Effect.fnUntraced(function* (task: OrchestratorTask, id: ThreadId) {
    const dependency = yield* store.task(id);
    const shell = dependency && (yield* threads.getThreadShell(id));
    const spent = shell && taskStatus(shell, dependency).reason === "recovery";
    return Date.parse(task.updatedAt) + (spent ? RETRY_AFTER : SETTLE_DELAY);
  });

  /** A task that nothing will continue by itself: what to say about it, and when. */
  const finalNotice = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    task: OrchestratorTask,
    status: ReturnType<typeof taskStatus>,
  ) {
    if (status.state !== "blocked") return null;
    const changedAt = Date.parse(task.updatedAt);
    if (status.reason === "recovery")
      return {
        kind: "recovery",
        text: `did not reach the requested outcome (${describeOutcome(task)}) after ${ORCHESTRATOR_RECOVERY_LIMIT} recovery checks. No more will be sent. Tell the user what is missing.`,
        // The last check gets the same time to work as the ones before it.
        dueAt: changedAt + RETRY_AFTER,
      };
    if (status.reason === "provider") {
      const resetAt = shell.limitRecovery?.resetAt;
      return {
        kind: `limit:${resetAt ?? ""}`,
        text: `reached its provider's usage limit${resetAt ? `, which resets at ${resetAt}` : ""}. No automatic resume is scheduled. Tell the user it needs one or another provider.`,
        // A resume can be scheduled shortly after the failure.
        dueAt: DateTime.toEpochMillis(shell.latestRunCompletedAt ?? shell.updatedAt) + SETTLE_DELAY,
      };
    }
    if (status.reason === "dependency-missing" && task.missingDependency)
      return {
        kind: "dependency",
        text: `cannot continue because its prerequisite ${yield* threadName(task.missingDependency)} can no longer finish by itself. Give it another prerequisite, or tell the user what is missing.`,
        dueAt: yield* prerequisiteDueAt(task, task.missingDependency),
      };
    return null;
  });

  const resolveDependencies = Effect.fnUntraced(function* (task: OrchestratorTask, now: number) {
    if (!task.dependsOn?.length) return task;
    const pending: ThreadId[] = [];
    let missing: ThreadId | undefined;
    for (const id of task.dependsOn) {
      const dependency = yield* store.task(id);
      if (!dependency && (yield* store.queue).some((row) => row.threadId === id && row.task)) {
        pending.push(id);
        continue;
      }
      const thread = dependency && (yield* threads.getThreadShell(id));
      if (!dependency || !thread || thread.deletedAt !== null || isFenced(thread)) {
        missing ??= id;
      } else if (deliveryFacts(dependency, thread).complete) {
        const observed = observeTaskLinks(dependency, thread);
        if (observed !== dependency) yield* store.saveTask(id, observed);
        continue;
      } else if (
        thread.archivedAt !== null ||
        thread.settledOverride === "settled" ||
        thread.latestRunStopRequested ||
        thread.status === "rolled_back" ||
        taskStatus(thread, dependency).state === "blocked"
      )
        missing ??= id;
      pending.push(id);
    }
    if (pending.length === task.dependsOn.length && missing === task.missingDependency) return task;
    const { dependsOn: _, missingDependency: __, ...plan } = task;
    return {
      ...plan,
      ...(pending.length ? { dependsOn: pending } : {}),
      ...(missing ? { missingDependency: missing } : {}),
      attempts: 0,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    };
  });

  // Alternate ready groups so a steady stream of local work cannot starve linked results.
  const nextGroup = new Map<ThreadId, number>();
  const sweepOrchestrator = Effect.fn("OrchestratorService.sweepOrchestrator")(function* (
    id: ThreadId,
    rows: ReadonlyArray<AgentRow>,
  ) {
    const orchestrator = yield* liveShell(id);
    if (orchestrator === null) return;
    const now = yield* Clock.currentTimeMillis;
    // Report holds can wait on the recipient's snooze as well as this orchestrator's. Both end
    // on their own, so a timed wake must re-check the hold exactly then, not a sweep late.
    const recipientRow = yield* store.global;
    if (isGlobalOrchestratorThreadId(id) && recipientRow?.threadId !== id) return;
    const recipientShell = recipientRow === null ? null : yield* liveShell(recipientRow.threadId);
    const holdWakeAt = Math.min(
      ...[orchestrator, recipientShell].flatMap((shell) => {
        if (!shell?.snoozedUntil) return [];
        const end = DateTime.toEpochMillis(shell.snoozedUntil);
        return end > now ? [end] : [];
      }),
    );
    let siblingWorking = false;
    const reports: Parameters<typeof tell>[1][number][] = [];
    const retrying = new Set<string>();
    for (const candidate of rows) {
      // Consume the notice before reading. An event during the read must survive this sweep.
      watched.delete(candidate.threadId);
      if (candidate.task) waitingForVisit.add(candidate.threadId);
      const shell = yield* liveShell(candidate.threadId);
      if (
        !candidate.task ||
        !shell?.latestRunPermissionDenied ||
        shell.archivedAt !== null ||
        isFenced(shell)
      )
        waitingForVisit.delete(candidate.threadId);
      if (shell === null || isFenced(shell)) continue;
      const busy = isAgentBusy(shell);
      siblingWorking ||= busy;
      // A committed notice survives changes to task state and to the latest news marker.
      const key = candidate.handoffKey;
      if (key && candidate.retryAt && !retrying.has(key)) {
        if (orchestrator.latestRunStopRequested || orchestrator.settledOverride === "settled") {
          yield* store.handoffReports.closeRetry(key);
        } else {
          const route = yield* store.handoffReports
            .route(orchestrator, shell, key, now, true)
            .pipe(Effect.orElseSucceed(() => "wait" as const));
          if (route === "cancel") yield* store.handoffReports.closeRetry(key);
          if (route === "wait" || route === "retry") {
            retrying.add(key);
            watched.add(candidate.threadId);
            if (Number.isFinite(holdWakeAt)) queueWakeAt = Math.min(queueWakeAt, holdWakeAt);
            if (
              route === "retry" &&
              (yield* providerReady(orchestrator).pipe(Effect.orElseSucceed(() => false)))
            ) {
              reports.push({
                row: candidate,
                shell,
                news: {
                  text: "has an unanswered handoff.",
                  key,
                  outcome: "updated",
                  dueAt: 0,
                  handoff: { key, retry: true },
                },
              });
            }
          }
        }
      }
      let row = candidate;
      if (candidate.task) {
        // Another row may have observed this worker's merge earlier in the same sweep.
        const saved = (yield* store.task(candidate.threadId)) ?? candidate.task;
        let task = observeTaskLinks(yield* resolveDependencies(saved, now), shell);
        if (task.priorDelivery?.stage && task.priorDelivery.stage !== shell.stage) {
          task = { ...task, priorDelivery: { ...task.priorDelivery, stage: null } };
        }
        task = observeRecoveryChecks(task, shell);
        if (task.attempts > 0) {
          const prefix = `recover:${progressKey(shell, task, candidate.assignmentId, true)}:`;
          const reported = candidate.reported?.startsWith("recover:") ? candidate.reported : null;
          if (
            reported &&
            !saved.recoveryChecks &&
            saved.observedLinks?.length &&
            task.recoveryChecks
          ) {
            // Old reports hashed watch fields. Preserve their event and spent budget on upgrade.
            row = {
              ...candidate,
              reported: reported.replace(
                /^recover:[^:]+:/,
                prefix + recoveryActionKey(shell, task),
              ),
            };
            yield* store.setReported(row, row.reported);
          } else if (
            (reported && !reported.startsWith(prefix)) ||
            (saved.recoveryChecks &&
              saved.recoveryChecks.revision !== task.recoveryChecks?.revision)
          ) {
            task = {
              ...task,
              attempts: 0,
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
            };
          }
        }
        if (task !== saved) yield* store.saveTask(candidate.threadId, task);
        row = { ...row, task };
      }
      if (isSnoozed(shell, now)) {
        watched.add(row.threadId);
        if (shell.snoozedUntil)
          queueWakeAt = Math.min(queueWakeAt, DateTime.toEpochMillis(shell.snoozedUntil));
        continue;
      }
      let news: News | null = yield* newsOf(shell, now);
      const differentAccess =
        exceededDispatchModeLimit(orchestrator, shell) !== undefined ||
        exceededDispatchModeLimit(shell, orchestrator) !== undefined;
      const withheld = differentAccess && !busy;
      if (withheld && news?.text) {
        // The person who asked still hears it ended. Its words stay in its own chat.
        const { resultRunId: _, ...ended } = news;
        news = {
          ...ended,
          text: news.outcome === "failed" ? "stopped before it finished." : "finished its turn.",
        };
      }
      if (row.task && !busy) {
        const task = row.task;
        // Closing a chat ends its work, not the duty to say how it ended.
        const closed = shell.settledOverride === "settled";
        const status = taskStatus(closed ? { ...shell, settledOverride: null } : shell, task);
        if (status.state !== "needs-you") waitingForVisit.delete(shell.id);
        const final = yield* finalNotice(shell, task, status);
        const key = progressKey(shell, task, row.assignmentId, !!status.recover || final !== null);
        const event = news?.key ?? `idle:${shell.id}`;
        const toldOfRun = row.reported?.endsWith(event) === true;
        const unconfirmed = news?.key.startsWith("unconfirmed:") === true;
        const closedAt = shell.settledAt ? DateTime.toEpochMillis(shell.settledAt) : 0;
        // Work closed before this orchestrator took over is part of the past it never asked about.
        if (
          closed &&
          row.reported === BASELINE &&
          closedAt <= DateTime.toEpochMillis(orchestrator.createdAt)
        ) {
          yield* store.setReported(
            row,
            status.state === "complete" && !unconfirmed ? `delivered:${key}:${event}` : event,
          );
          continue;
        }
        // Work that ended before these notices existed must not flood a conversation on update.
        const recent =
          Math.max(
            workEndedAt(shell, task, () => 0),
            closed ? closedAt : Date.parse(task.updatedAt),
          ) > store.handoffReports.returnsSince;
        const failure = news?.outcome === "failed" ? news.text?.replace(/\.$/, "") : undefined;
        if (
          status.state === "stopped" ||
          status.state === "needs-you" ||
          (closed && !recent) ||
          (differentAccess &&
            !final &&
            !(
              shell.latestRunCompletedAt &&
              DateTime.toEpochMillis(shell.latestRunCompletedAt) > store.handoffReports.returnsSince
            ))
        ) {
          continue;
        }
        if (closed && status.state !== "complete" && !unconfirmed) {
          if (toldOfRun || !news?.text || !(status.recover || final)) continue;
          news = {
            ...news,
            key: `recover:${key}:closed:${event}`,
            text: `${failure === undefined ? "finished its turn" : failure}. Its chat was closed before it reached the requested outcome (${describeOutcome(task)}). Tell the user, and resume it only if they ask.`,
            outcome: failure === undefined ? "updated" : "failed",
          };
        } else if (final) {
          if (!recent) continue;
          // A run the user asked for since is news again, once. One the model restarted is not.
          const told = `recover:${key}:final:${final.kind}:`;
          const requestedAt = Math.max(
            ...[shell.latestRunRequestedAt, shell.latestUserMessageAt].map((when) =>
              when ? DateTime.toEpochMillis(when) : 0,
            ),
          );
          const askedAt = yield* store.userAskedAt(
            orchestrator.id,
            DateTime.makeUnsafe(requestedAt),
          );
          if (
            row.reported?.startsWith(told) &&
            askedAt <= Number(row.reported.slice(told.length).split(":", 1)[0])
          )
            continue;
          news = {
            ...news,
            key: `${told}${askedAt}:${event}`,
            text: failure === undefined ? final.text : `${failure}. It ${final.text}`,
            outcome: "failed",
            dueAt: Math.max(news?.dueAt ?? 0, final.dueAt),
            local: final.kind === "recovery" ? "gap" : "told",
          };
        } else if (differentAccess && status.state !== "complete") {
          // A scheduled resume has not ended. Otherwise this chat only passes on that it did.
          if (status.reason === "usage-reset") continue;
        } else if (status.recover) {
          news = {
            ...news,
            key: `recover:${key}:${recoveryActionKey(shell, task)}${event}`,
            text: `${failure === undefined ? "" : `${failure}. It `}has not reached the requested outcome (${describeOutcome(task)}). Recovery check ${task.attempts + 1} of ${ORCHESTRATOR_RECOVERY_LIMIT}. Verify the latest state and the user's authorization. Resume the same agent only within that scope. Next action: ${status.nextAction}`,
            dueAt: Math.max(
              news?.dueAt ?? 0,
              task.attempts === 0 ? 0 : Date.parse(task.updatedAt) + RETRY_AFTER,
            ),
            outcome: failure === undefined ? "updated" : "failed",
            recovery: true,
          };
        } else if (status.state === "complete" && !unconfirmed) {
          // The orchestrator had this run's result, recorded the rest itself and closed the chat.
          if (
            closed &&
            toldOfRun &&
            task.evidence.some(
              ({ at }) =>
                Date.parse(at) >= workEndedAt(shell, task, (syncedAt) => Date.parse(syncedAt)),
            )
          )
            continue;
          news = {
            ...news,
            key: `delivered:${key}:${event}`,
            text: `has evidence for ${task.outcome}. Check the evidence and combined result before accepting it.`,
            outcome: "completed",
            dueAt: news?.dueAt ?? 0,
          };
        } else if (!unconfirmed) {
          // Provider recovery and PR watches already own their wakes. Passive waits run no turns.
          continue;
        }
      }
      if (withheld && news?.text)
        news = {
          ...news,
          text: `${news.text} Its own words are withheld here because its access differs from this chat's. Say so, and link the user to it instead of acting on its result.`,
        };
      if (
        row.handoffKey &&
        news &&
        news.text !== null &&
        !news.recovery &&
        !news.local &&
        (news.outcome === "completed" || news.outcome === "failed") &&
        now >= news.dueAt
      ) {
        if (news.key !== row.reported) {
          // A worker whose restart still owns its next turn has no result to hand over yet.
          if (yield* resuming(shell)) {
            watched.add(row.threadId);
            continue;
          }
          const route = yield* store.handoffReports
            .route(orchestrator, shell, row.handoffKey, now, false)
            .pipe(Effect.orElseSucceed(() => "wait" as const));
          if (route === "wait" || route === "separate") {
            watched.add(row.threadId);
            if (Number.isFinite(holdWakeAt)) queueWakeAt = Math.min(queueWakeAt, holdWakeAt);
            if (
              route === "separate" &&
              (yield* providerReady(orchestrator).pipe(Effect.orElseSucceed(() => false)))
            )
              reports.push({
                row,
                shell,
                news: { ...news, handoff: { key: row.handoffKey, retry: false } },
              });
            continue;
          }
        }
      }
      if (!row.task && row.reported === BASELINE) {
        yield* store.setReported(row, news?.key ?? null);
      } else if (news !== null && news.key !== row.reported) {
        if (news.text === null) yield* store.setReported(row, news.key);
        else {
          watched.add(row.threadId);
          if (now < news.dueAt) continue;
          // The outbox already owns this wake. Keep watching because a declined
          // continuation can settle without emitting another thread event.
          if (needsSettledRun(row, news) && (yield* resuming(shell))) continue;
          reports.push({ row, shell, news });
          continue;
        }
      }
      // A busy agent stays watched, since going quiet raises no event.
      if (busy) watched.add(row.threadId);
    }
    if (reports.length === 0) return;
    // After Stop or before the first message, wait for the user.
    if (!canReceiveReports(orchestrator, now) || now < (refusals.get(id)?.retryAt ?? 0)) {
      return;
    }
    // A short window lets siblings finish together. The oldest completion bounds the wait.
    if (
      siblingWorking &&
      reports.every(
        ({ news, shell }) =>
          (news.outcome === "completed" || (news.recovery && shell.status === "completed")) &&
          shell.latestRunCompletedAt != null &&
          now - DateTime.toEpochMillis(shell.latestRunCompletedAt) < 45_000,
      )
    )
      return;
    const linked = reports.filter(({ news }) => news.handoff);
    if (!linked.length) {
      nextGroup.delete(id);
      const question = reports.find(({ news }) => news.sourceQuestion !== undefined);
      return yield* tell(orchestrator, question ? [question] : reports);
    }
    const groups = [
      reports.filter(({ news }) => news.sourceQuestion),
      reports.filter(({ news }) => !news.sourceQuestion && !news.handoff),
      linked.filter(({ news }) => !news.handoff?.retry),
      linked.filter(({ news }) => news.handoff?.retry),
    ];
    const start = nextGroup.get(id) ?? 0;
    for (let n = 0; n < groups.length; n++) {
      const index = (start + n) % groups.length;
      const group = groups[index]!;
      if (!group.length) continue;
      const oldest = group.reduce((a, b) =>
        DateTime.toEpochMillis(a.shell.latestRunCompletedAt ?? a.shell.updatedAt) <=
        DateTime.toEpochMillis(b.shell.latestRunCompletedAt ?? b.shell.updatedAt)
          ? a
          : b,
      );
      if (yield* tell(orchestrator, index === 1 ? group : [oldest]))
        nextGroup.set(id, (index + 1) % groups.length);
      return;
    }
  });

  /** Wakes Global once for each batch of answers its project leads returned. */
  const announceReturns = Effect.fn("OrchestratorService.announceReturns")(function* (
    busy: ReadonlySet<ThreadId>,
  ) {
    returnsAt = Infinity;
    const recipient = yield* store.global;
    const host = recipient && (yield* liveShell(recipient.threadId));
    if (!host) return;
    const { returned, recheckAt, waiting } = yield* store.handoffReports.unannounced(busy);
    awaitedLeads.clear();
    for (const id of waiting) awaitedLeads.add(id);
    const now = yield* Clock.currentTimeMillis;
    const retry = (when: number) => {
      returnsAt = Math.min(returnsAt, when);
      queueWakeAt = Math.min(queueWakeAt, when);
    };
    if (recheckAt !== null) retry(recheckAt);
    const [first] = returned;
    if (!first) return;
    if (host.snoozedUntil && isSnoozed(host, now))
      return retry(DateTime.toEpochMillis(host.snoozedUntil));
    const refused = refusals.get(host.id);
    if (refused && now < refused.retryAt) return retry(refused.retryAt);
    const sequence = yield* threads.getThreadEventSequence(host.id);
    const current = yield* liveShell(host.id);
    // Its next event checks again.
    if (!current || !canReceiveReports(current, now) || (yield* hasPendingInput(host.id))) return;
    if ((yield* resuming(current)) || !(yield* providerReady(current)))
      return retry(now + RETRY_AFTER);
    const line = ({ key, runId, failure, held }: (typeof returned)[number]) =>
      held === undefined
        ? `${key} ${runId}${failure === undefined ? "" : `: ${failure}`}`
        : `${key} held ${runId}: ${held}`;
    const holds = returned.filter(({ held }) => held !== undefined);
    const failures = returned.filter(({ failure }) => failure !== undefined);
    const results = returned.filter(
      ({ failure, held }) => failure === undefined && held === undefined,
    );
    const lines = returned.map(line).toSorted();
    const id = `orchestrator-result:${OrchestratorContext.digest(
      `${host.id} ${lines.join(" ")}${refused ? ` ${refused.count}` : ""}`,
    )}`;
    yield* threads
      .dispatch(
        {
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: host.id,
          messageId: MessageId.make(`message:${id}`),
          text: [
            ...(results.length
              ? [
                  `Project leads returned results for these handoffs. For each key, use read_report, then ack_report.\n${results.map(line).toSorted().join("\n")}`,
                ]
              : []),
            ...(failures.length
              ? [
                  `These handoffs ended without a usable result. Tell the user which and why. Send the work again only if they ask.\n${failures.map(line).toSorted().join("\n")}`,
                ]
              : []),
            ...(holds.length
              ? [
                  `These handoffs have an answer that cannot be read yet. Tell the user which and why. Do not message or resume the lead for it. The answer is announced here once it can be read.\n${holds.map(line).toSorted().join("\n")}`,
                ]
              : []),
          ].join("\n\n"),
          notification: {
            source: {
              kind: "subagent",
              ...(returned.length === 1 ? { childThreadId: first.threadId } : {}),
            },
            outcome: failures.length ? "failed" : results.length ? "completed" : "updated",
            summary: failures.length
              ? returned.length === 1
                ? "A project did not return a result"
                : `${failures.length} of ${returned.length} project handoffs failed`
              : results.length === 0
                ? holds.length === 1
                  ? "A project's result is on hold"
                  : `${holds.length} project results are on hold`
                : results.length === 1
                  ? "A project returned a result"
                  : `${results.length} project results are ready`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
        sequence,
        {
          sources: new Map(),
          validate: store.handoffReports.unannounced(busy).pipe(
            Effect.map((latest) => {
              const open = new Set(latest.returned.map(line));
              return lines.every((entry) => open.has(entry));
            }),
            Effect.orElseSucceed(() => false),
          ),
          record: Effect.void,
        },
      )
      .pipe(
        Effect.andThen(Effect.sync(() => refusals.delete(host.id))),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            retry(now + RETRY_AFTER);
            // A person wrote first. Their turn's end brings this back.
            if ((yield* threads.getThreadEventSequence(host.id)) !== sequence) return;
            refusals.set(host.id, {
              count: (refused?.count ?? 0) + 1,
              retryAt: now + RETRY_AFTER,
            });
            yield* Effect.logWarning("Could not return project results to Global", { cause });
          }),
        ),
      );
  });

  const sweep = Effect.gen(function* () {
    queueWakeAt = returnsAt;
    if ((yield* Clock.currentTimeMillis) >= returnsAt) returnsDue = true;
    if (!watched.size && !changedLeads.size && !returnsDue) return;
    const byOrchestrator = new Map<ThreadId, AgentRow[]>();
    const rows = yield* store.agents;
    // Recovery can create its outbox after startup. Rebuild from committed notices when the
    // lead changes, and retain sibling candidates if the previously watched worker is reused.
    const keys = new Set(
      rows
        .filter(
          (row) =>
            row.retryAt &&
            (watched.has(row.threadId) || changedLeads.has(row.orchestratorThreadId)),
        )
        .map((row) => row.handoffKey),
    );
    for (const row of rows) {
      if (row.awaitingNotice && changedLeads.has(row.orchestratorThreadId))
        watched.add(row.threadId);
      if (row.retryAt && keys.has(row.handoffKey)) watched.add(row.threadId);
      if (row.task?.dependsOn?.some((id) => watched.has(id))) watched.add(row.threadId);
    }
    const leadsChanged = changedLeads.size > 0;
    changedLeads.clear();
    for (const row of rows) {
      if (!watched.has(row.threadId)) continue;
      const group = byOrchestrator.get(row.orchestratorThreadId);
      if (group) group.push(row);
      else byOrchestrator.set(row.orchestratorThreadId, [row]);
    }
    const known = new Set(rows.map((row) => row.threadId));
    for (const id of watched) {
      if (known.has(id)) continue;
      watched.delete(id);
      // It may have been the last thing a lead waited for.
      if (awaitedLeads.size) returnsDue = true;
    }
    for (const [id, group] of byOrchestrator) {
      yield* sweepOrchestrator(id, group).pipe(
        Effect.catchCause((cause) => {
          for (const row of group) watched.add(row.threadId);
          return Effect.logWarning("Could not check an orchestrator's agents", { id, cause });
        }),
      );
      if (awaitedLeads.has(id) && group.some((row) => !watched.has(row.threadId)))
        returnsDue = true;
    }
    if (returnsDue || leadsChanged) {
      returnsDue = false;
      const busy = new Set(
        rows.filter((row) => watched.has(row.threadId)).map((row) => row.threadId),
      );
      yield* announceReturns(busy).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            returnsDue = true;
            queueWakeAt = Math.min(queueWakeAt, (yield* Clock.currentTimeMillis) + RETRY_AFTER);
            yield* Effect.logWarning("Could not check project results", { cause });
          }),
        ),
      );
    }
  }).pipe(lock.withPermits(1));

  yield* forkParked(
    Stream.runForEach(threads.streamDomainEvents, (event) =>
      !WATCHED_EVENTS.has(event.type) &&
      !(
        (event.type === "thread.visited" || event.type === "thread.visit-recorded") &&
        (waitingForVisit.has(event.threadId) || awaitedLeads.has(event.threadId))
      )
        ? Effect.void
        : isOrchestratorThreadId(event.threadId)
          ? Effect.sync(() => changedLeads.add(event.threadId)).pipe(
              Effect.andThen(Queue.offer(wake, undefined)),
            )
          : store
              .ownerOf(event.threadId)
              .pipe(
                Effect.flatMap((owner) => (owner === null ? Effect.void : notice(event.threadId))),
              ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Orchestrators stopped following agent events", { cause }),
      ),
    ),
  );
  // Project rows show a scheduled wake as waiting, without each client following every task.
  yield* forkParked(
    scheduledTasks.subscribeList().pipe(
      Stream.runForEach(({ tasks }) => {
        const soonest = new Map<ThreadId, string>();
        for (const task of tasks) {
          if (!task.enabled || task.blockedByPolicy !== undefined) continue;
          if (task.threadId === null || task.nextRunAt === null) continue;
          if (!isOrchestratorThreadId(task.threadId)) continue;
          const current = soonest.get(task.threadId);
          if (current === undefined || task.nextRunAt < current) {
            soonest.set(task.threadId, task.nextRunAt);
          }
        }
        // Task runs and webhook deliveries change the list far more often than any wake moves.
        return Ref.modify(nextWakeAt, (previous) => [!sameWakes(previous, soonest), soonest]).pipe(
          Effect.flatMap((changed) => (changed ? Queue.offer(wake, undefined) : Effect.void)),
        );
      }),
      Effect.tapError((cause) =>
        Effect.logWarning("Orchestrators stopped following scheduled tasks", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a long-lived watcher must come back after any failure; it runs until the service's fiber is interrupted
      Effect.retry(Schedule.spaced(SWEEP_INTERVAL)),
    ),
  );
  // Long-lived by design. The fixed command id applies it once, so the user can turn it back on.
  const keepUnsettled = (threadId: ThreadId) =>
    threads
      .dispatch({
        type: "thread.auto-settle.set",
        commandId: CommandId.make(`orchestrator-keep:${threadId}`),
        threadId,
        enabled: false,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not keep an orchestrator from settling", { threadId, cause }),
        ),
      );

  yield* forkParked(
    Effect.gen(function* () {
      for (const row of yield* store.agents) watched.add(row.threadId);
      for (const { threadId } of yield* store.orchestrators) yield* keepUnsettled(threadId);
      return yield* sweep.pipe(
        Effect.andThen(drain),
        Effect.andThen(publish),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            // The failed check may have owed a launch or report that no later event announces.
            queueWakeAt = Math.min(queueWakeAt, (yield* Clock.currentTimeMillis) + SWEEP_INTERVAL);
            yield* Effect.logWarning("Could not check orchestrators", { cause });
          }),
        ),
        Effect.andThen(
          Effect.gen(function* () {
            if (!watched.size && !Number.isFinite(queueWakeAt)) return yield* Queue.take(wake);
            const duration = Math.min(
              watched.size ? SWEEP_INTERVAL : 2_147_483_647,
              Math.max(0, queueWakeAt - (yield* Clock.currentTimeMillis)),
            );
            yield* Queue.take(wake).pipe(
              Effect.timeoutOrElse({ duration, orElse: () => Effect.void }),
            );
          }),
        ),
        Effect.forever,
      );
    }),
  );

  const ensureChat = Effect.fn("OrchestratorService.ensureChat")(
    function* (
      projectId: ProjectId,
      automatic: boolean,
      global = false,
      caller?: OrchestrationV2ThreadShell,
    ) {
      const existing = global
        ? yield* store.global
        : (yield* store.orchestrators).find((row) => row.projectId === projectId);
      if (existing != null && !caller) return existing.threadId;
      const project = yield* projects.getById(projectId);
      if (Option.isNone(project)) {
        if (automatic) return null;
        return yield* new OrchestratorError({ message: "This project is unavailable." });
      }
      if (automatic && project.value.archivedAt != null) return undefined;
      if (existing != null && project.value.archivedAt == null) return existing.threadId;
      if (
        caller &&
        (project.value.archivedAt != null || (yield* store.hasOrchestratorHistory(projectId)))
      ) {
        return yield* new OrchestratorError({
          message: "Open this project's orchestrator before sending work to it.",
        });
      }
      if (automatic && (yield* store.hasOrchestratorHistory(projectId))) return null;
      const defaults = resolveProjectSettings(
        yield* serverSettings.getSettings,
        projectId,
        project.value,
      ).settings;
      const available = yield* providers.getProviders;
      const configured = defaults.defaultModelSelection;
      const defaultSelection =
        automatic &&
        configured !== null &&
        !resolveProjectProviderInstanceEnabled(defaults, projectId, configured.instanceId)
          ? null
          : configured;
      const selection = resolveNewThreadModelSelection({
        defaultSelection: defaultSelection ?? firstUsableModel(available, defaults, projectId),
        fallbackSelection: defaults.fallbackModelSelection,
        providers: available,
        settings: defaults,
        projectId,
        now: yield* Clock.currentTimeMillis,
      }).selection;
      if (selection == null) {
        if (automatic) return undefined;
        return yield* new OrchestratorError({
          message: "Set up a provider in Settings before opening an orchestrator.",
        });
      }
      if (
        automatic &&
        !available.some(
          (provider) =>
            provider.instanceId === selection.instanceId &&
            isUsableProvider(provider, defaults, projectId),
        )
      )
        return undefined;
      const uuid = yield* randomUuidV4;
      if (
        caller &&
        exceededDispatchModeLimit(caller, {
          runtimeMode: defaults.defaultRuntimeMode,
          interactionMode: "default",
        })
      ) {
        return yield* new OrchestratorError({
          message: "The project's default modes exceed this chat's permissions.",
        });
      }
      const threadId = makeOrchestratorThreadId(global ? `global:${uuid}` : uuid);
      yield* launches.launch({
        commandId: CommandId.make(`orchestrator-open:${uuid}`),
        threadId,
        projectId,
        // Notifications and search show it without its project.
        title: global ? "Global orchestrator" : `${project.value.title} orchestrator`,
        titleRenamed: true,
        modelSelection: selection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: caller ? "agent" : automatic ? "system" : "user",
        creationSource: "server",
      });
      yield* store.adopt(threadId, projectId);
      yield* keepUnsettled(threadId);
      yield* publish;
      return threadId;
    },
    (effect, projectId) => projects.withProjectLock(projectId, lock.withPermits(1)(effect)),
    publicError("Could not open the orchestrator."),
  );

  const open = Effect.fn("OrchestratorService.open")(function* (
    projectId: ProjectId,
    global = false,
  ) {
    const threadId = yield* ensureChat(projectId, false, global);
    if (threadId != null) return threadId;
    return yield* new OrchestratorError({ message: "This project is unavailable." });
  });

  const setAgent = Effect.fn("OrchestratorService.setAgent")(
    function* (
      input: OrchestratorSetAgentInput,
      addedBy: AgentRow["addedBy"] = "user",
      caller?: ThreadId,
    ) {
      const { threadId, orchestratorThreadId } = input;
      const queued =
        orchestratorThreadId === null
          ? (yield* store.queue).find((row) => row.threadId === threadId)
          : undefined;
      if (queued !== undefined) {
        if (caller !== undefined && caller !== queued.orchestratorThreadId) {
          return yield* new OrchestratorError({
            message: "Only the orchestrator that queued a launch can drop it.",
          });
        }
        yield* dropQueued(queued);
        yield* notice(threadId);
        yield* publish;
        return;
      }
      if (input.queuedOnly)
        return yield* new OrchestratorError({ message: "This launch is no longer queued." });
      const owner = yield* store.ownerOf(threadId);
      if (caller && orchestratorThreadId && caller !== orchestratorThreadId)
        return yield* new OrchestratorError({
          message:
            "Only the project orchestrator may add its agents. Hand the work to that project.",
        });
      if (owner === orchestratorThreadId) return;
      const direct = orchestratorThreadId && isGlobalOrchestratorThreadId(orchestratorThreadId);
      if (owner && direct)
        return yield* new OrchestratorError({
          message: "A project orchestrator owns this chat. Hand the work to that project.",
        });
      if (caller && owner && caller !== owner) {
        return yield* new OrchestratorError({
          message:
            "Ask the owning project orchestrator to release this agent before reassigning it.",
        });
      }
      if (orchestratorThreadId === null) {
        yield* store.remove(threadId);
        yield* notice(threadId);
      } else {
        const lead = yield* requireOrchestrator(orchestratorThreadId);
        const shell = yield* liveShell(threadId);
        if (caller && shell && !direct && shell.projectId !== lead.projectId)
          return yield* new OrchestratorError({
            message: "Hand work in another project to its project orchestrator.",
          });
        if (
          shell === null ||
          isOrchestratorThreadId(threadId) ||
          isFenced(shell) ||
          !isListedThreadLineage(shell.lineage) ||
          shell.workflowRun !== undefined
        ) {
          return yield* new OrchestratorError({
            message:
              "Only an ordinary, unarchived chat can join an orchestrator, and not one a linked environment with limited access started.",
          });
        }
        yield* store.add({ threadId, orchestratorThreadId, addedBy, reported: BASELINE });
        yield* notice(threadId);
      }
      yield* publish;
    },
    lock.withPermits(1),
    publicError("Could not change this chat's orchestrator."),
  );

  const startAgent = Effect.fn("OrchestratorService.startAgent")(function* <A, E, R>(
    agent: { readonly threadId: ThreadId; readonly orchestratorThreadId: ThreadId },
    launch: Effect.Effect<A, E, R>,
    cleanupOnFailure = true,
    assignment?: OrchestratorTask,
    reviewOf?: string | null,
  ) {
    // A retried launch keeps its row, and what was already reported.
    const joined = (yield* store.ownerOf(agent.threadId)) !== null;
    if (!joined)
      yield* store.add({
        ...agent,
        addedBy: "orchestrator",
        reported: null,
        ...(assignment ? { task: assignment } : {}),
        ...(reviewOf ? { reviewOf } : {}),
      });
    const result = yield* launch.pipe(
      Effect.tapError(() =>
        cleanupOnFailure && !joined
          ? threads.getThreadShell(agent.threadId).pipe(
              Effect.flatMap((shell) =>
                shell === null ? store.remove(agent.threadId) : Effect.void,
              ),
              Effect.ignore,
            )
          : Effect.void,
      ),
    );
    yield* notice(agent.threadId);
    return result;
  });

  /** Accepted launches, keyed by their thread so retries share the reservation. */
  const starting = new Map<
    ThreadId,
    {
      readonly owner: ThreadId;
      readonly projectId: ProjectId;
      readonly newMembership: boolean;
      readonly reviewOf?: string;
      /** Still in the queue, while its files are copied. */
      readonly queued?: true;
      attempts: number;
    }
  >();

  /** The agents it launched that are working now. Chats the user added don't count. */
  const workingAgents = Effect.fnUntraced(function* (projectId: ProjectId, besides?: ThreadId) {
    const active = new Set<ThreadId>();
    for (const [threadId, reservation] of starting) {
      if (reservation.projectId === projectId) active.add(threadId);
    }
    for (const agent of yield* store.listedAgents) {
      if (agent.projectId !== projectId || agent.addedBy !== "orchestrator" || agent.settled) {
        continue;
      }
      const shell = yield* liveShell(agent.threadId);
      if (shell !== null && isAgentBusy(shell)) active.add(agent.threadId);
    }
    if (besides !== undefined) active.delete(besides);
    return active.size;
  });

  const validateDependencies = Effect.fnUntraced(function* (
    threadId: ThreadId,
    next: OrchestratorTask | null,
  ) {
    if (!next?.dependsOn?.length) return;
    const tasks = new Map((yield* store.agents).map((row) => [row.threadId, row.task]));
    for (const row of yield* store.queue) tasks.set(row.threadId, row.task);
    const seen = new Set<ThreadId>();
    const pending = [...next.dependsOn];
    for (const id of pending) {
      if (id === threadId)
        return yield* new OrchestratorError({
          message: "This dependency would create a cycle.",
        });
      if (seen.has(id)) continue;
      seen.add(id);
      const dependency = tasks.get(id);
      if (!dependency)
        return yield* new OrchestratorError({
          message: "Track the prerequisite's outcome in its project before depending on it.",
        });
      pending.push(...(dependency.dependsOn ?? []));
    }
  });

  const reviewAssignment = Effect.fn("OrchestratorService.reviewAssignment")(function* (
    owner: OrchestrationV2ThreadShell,
    reviewer: ThreadId,
    review: NonNullable<QueuedLaunch["reviewPullRequest"]>,
    projectId: ProjectId,
  ) {
    const candidate = (yield* store.reviewCandidates([
      { owner: owner.id, reviewer, target: review },
    ])).get(reviewer);
    if (!candidate || candidate.threadId === reviewer) return;
    const target = yield* liveShell(candidate.threadId).pipe(Effect.orDie);
    if (
      !target ||
      target.projectId !== projectId ||
      isFenced(target) ||
      target.settledOverride === "settled" ||
      exceededDispatchModeLimit(owner, target)
    )
      return;
    const task = yield* store.task(candidate.threadId);
    if (task && ownsReviewTarget(target, task, review)) return candidate.assignmentId;
  });

  const launchAgent = Effect.fn("OrchestratorService.launchAgent")(function* <A, E, R>(
    agent: {
      readonly threadId: ThreadId;
      readonly orchestratorThreadId: ThreadId;
      readonly origin?: OrchestrationV2ThreadShell;
    },
    launch: Effect.Effect<A, E, R>,
    queued?: QueuedLaunch,
    bypassLimit = false,
    plan?: OrchestratorTaskPlan,
  ) {
    const assigned = plan
      ? changeAssignment(undefined, { plan }, DateTime.formatIso(yield* DateTime.now))
      : null;
    if (typeof assigned === "string") return yield* new OrchestratorError({ message: assigned });
    const held =
      !!assigned?.dependsOn?.length ||
      assigned?.waitFor === "approval" ||
      assigned?.waitFor === "external";
    const admitted = Effect.acquireUseRelease(
      Effect.gen(function* () {
        const orchestrator = yield* requireOrchestrator(agent.orchestratorThreadId).pipe(
          publicError("Could not check this orchestrator."),
        );
        const direct = isGlobalOrchestratorThreadId(orchestrator.id);
        const projectId = queued?.projectId ?? orchestrator.projectId;
        if (!direct && projectId !== orchestrator.projectId)
          return yield* new OrchestratorError({
            message: "This project orchestrator cannot start an agent here now.",
          });
        const reservation = starting.get(agent.threadId);
        if (reservation !== undefined && !reservation.queued) {
          if (reservation.owner !== agent.orchestratorThreadId)
            return yield* new OrchestratorError({
              message: "Another orchestrator is launching this agent.",
            });
          reservation.attempts++;
          return "reserved" as const;
        }
        // The drain may have started this thread since the caller checked for a retry.
        const existing = yield* threads.getThreadShell(agent.threadId).pipe(Effect.orDie);
        if (existing !== null && existing.deletedAt === null) {
          if (
            direct
              ? (yield* store.ownerOf(agent.threadId)) !== orchestrator.id
              : existing.projectId !== orchestrator.projectId
          )
            return yield* new OrchestratorError({
              message: "Hand work in another project to its project orchestrator.",
            });
          return "direct" as const;
        }
        const queue = yield* store.queuedThreadIds(agent.orchestratorThreadId);
        // A retry of a queued launch stays queued once.
        if (queue.includes(agent.threadId)) return "queued" as const;
        if (
          direct &&
          (!assigned ||
            !queued ||
            agent.origin?.id !== orchestrator.id ||
            queued.initialMessage.senderThreadId !== orchestrator.id ||
            exceededDispatchModeLimit(orchestrator, queued))
        ) {
          return yield* new OrchestratorError({
            message: "A direct task needs a tracked launch from the current Global chat.",
          });
        }
        if (orchestrator.latestRunStopRequested || orchestrator.settledOverride === "settled")
          return yield* new OrchestratorError({
            message: "Wait for the user to restart this orchestrator.",
          });
        yield* validateDependencies(agent.threadId, assigned);
        const snoozed = isSnoozed(orchestrator, yield* Clock.currentTimeMillis);
        if ((held || snoozed) && !queued)
          return yield* new OrchestratorError({
            message:
              "This launch has to wait, and only a launch with a message can wait in the queue.",
          });
        if (!direct && agent.origin?.id === orchestrator.id && agent.origin.activeRunId)
          yield* store.handoffReports.linkLaunch(agent.origin, agent.threadId);
        if (queued === undefined) return "direct" as const;
        const reviewOf = queued.reviewPullRequest
          ? yield* reviewAssignment(
              orchestrator,
              agent.threadId,
              queued.reviewPullRequest,
              projectId,
            )
          : undefined;
        // Behind what already waits, so the queue keeps its order. A reservation left here belongs
        // to a removed launch of this thread that is still copying.
        if (
          reservation !== undefined ||
          held ||
          snoozed ||
          (!bypassLimit &&
            ((direct
              ? (yield* store.queue).some(
                  (row) =>
                    row.orchestratorThreadId === orchestrator.id &&
                    row.launch.projectId === projectId,
                )
              : queue.length > 0) ||
              (yield* workingAgents(projectId).pipe(Effect.orDie)) >=
                (yield* store.agentLimit(projectId))))
        ) {
          yield* store.enqueue(agent.orchestratorThreadId, queued, assigned ?? undefined, reviewOf);
          yield* Queue.offer(wake, undefined);
          return "queued" as const;
        }
        starting.set(agent.threadId, {
          owner: agent.orchestratorThreadId,
          projectId,
          newMembership: (yield* store.ownerOf(agent.threadId)) === null,
          ...(reviewOf ? { reviewOf } : {}),
          attempts: 1,
        });
        return "reserved" as const;
      }).pipe(lock.withPermits(1)),
      (admission) =>
        admission === "queued"
          ? publish.pipe(Effect.ignore, Effect.as(null))
          : startAgent(
              agent,
              launch,
              admission !== "reserved",
              assigned ?? undefined,
              admission === "reserved" ? starting.get(agent.threadId)?.reviewOf : undefined,
            ),
      (admission) =>
        Effect.gen(function* () {
          if (admission !== "reserved") return;
          const reservation = starting.get(agent.threadId);
          if (reservation === undefined) return;
          reservation.attempts--;
          if (reservation.attempts > 0) return;
          starting.delete(agent.threadId);
          if (reservation.newMembership) {
            const shell = yield* threads.getThreadShell(agent.threadId).pipe(Effect.option);
            if (
              Option.isSome(shell) &&
              shell.value === null &&
              (yield* store.ownerOf(agent.threadId)) === reservation.owner
            ) {
              yield* store.remove(agent.threadId);
            }
          }
          yield* Queue.offer(wake, undefined);
        }).pipe(lock.withPermits(1)),
    );
    return yield* agent.origin
      ? store.handoffReports.duringLaunch(agent.threadId, admitted)
      : admitted;
  });

  const reportQueued = Effect.fn("OrchestratorService.reportQueued")(function* (
    row: QueueRow,
    kind: "unstarted" | "waiting" | "blocked",
    reason: string,
    cause?: string,
  ) {
    const id = `orchestrator-${kind}:${row.threadId}:${row.id}${cause === undefined ? "" : `:${cause}`}`;
    const failed = kind !== "waiting";
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId: row.orchestratorThreadId,
      messageId: MessageId.make(`message:${id}`),
      text: failed
        ? `Queued agent "${row.title}" could not start: ${reason.slice(0, 300)} ${
            kind === "blocked"
              ? "It stays queued. Give it another prerequisite or cancel it, and tell the user what is missing."
              : "Launch it again once that is fixed."
          }`
        : `Queued agent "${row.title}" is still waiting: ${reason.slice(0, 300)} It stays queued and tries again by itself.`,
      notification: {
        source: { kind: "subagent" },
        outcome: failed ? "failed" : "updated",
        summary: `${row.title.trim() || "Agent"} ${failed ? "could not start" : "is still waiting"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // The command id already keeps a notice from repeating. This only spares the repeat dispatch.
  const blockedReported = new Set<string>();
  /** Tells the owner once that a queued launch waits for something that will not happen. */
  const reportBlocked = Effect.fnUntraced(function* (row: QueueRow, task: OrchestratorTask) {
    const missing = task.missingDependency;
    if (!missing || Date.parse(task.updatedAt) <= store.handoffReports.returnsSince) return;
    const once = `${row.id} ${missing}`;
    if (blockedReported.has(once)) return;
    const dueAt = yield* prerequisiteDueAt(task, missing);
    if ((yield* Clock.currentTimeMillis) < dueAt) {
      queueWakeAt = Math.min(queueWakeAt, dueAt);
      return;
    }
    yield* reportQueued(
      row,
      "blocked",
      `its prerequisite ${yield* threadName(missing)} can no longer finish by itself.`,
      missing,
    );
    blockedReported.add(once);
  });
  /** Queued launches that could not start yet through no fault of their own, by row id. */
  const retryAt = new Map<number, number>();
  const retryLater = Effect.fnUntraced(function* (row: QueueRow) {
    retryAt.set(row.id, (yield* Clock.currentTimeMillis) + RETRY_AFTER);
  });

  const launchKey = (row: QueueRow) => String(row.launch.commandId);

  /** Takes a launch out of the queue. Without a chat, nothing else would remove what it left. */
  const dropQueued = Effect.fnUntraced(function* (row: QueueRow) {
    const { attachments } = row.launch.initialMessage;
    // A copy in progress cleans up after itself when it finds the row gone.
    if (attachments.length > 0 && !starting.has(row.threadId)) {
      const shell = yield* threads.getThreadShell(row.threadId).pipe(Effect.option);
      if (Option.isSome(shell) && shell.value === null) {
        yield* store.remove(row.threadId);
        yield* intake.release(row.threadId, attachments, launchKey(row));
      }
    }
    // Last, so a crash before this leaves the row to clean up again.
    yield* store.dequeue(row.threadId);
    retryAt.delete(row.id);
  });

  /** Whether a queued launch may start now: its assignment if so, and whether later ones may. */
  const admit = Effect.fnUntraced(function* (row: QueueRow) {
    const id = row.orchestratorThreadId;
    // A cancellation or a change to the assignment can race the snapshot used by the drain.
    const currentRow = yield* store.queuedAssignment(row.id);
    if (!currentRow) return "next" as const;
    const orchestrator = yield* liveShell(id);
    if (
      orchestrator === null ||
      (isGlobalOrchestratorThreadId(id) && (yield* store.global)?.threadId !== id) ||
      orchestrator.latestRunStopRequested ||
      orchestrator.settledOverride === "settled" ||
      isFenced(orchestrator)
    ) {
      return "blocked" as const;
    }
    if (orchestrator.snoozedUntil && isSnoozed(orchestrator, yield* Clock.currentTimeMillis)) {
      queueWakeAt = Math.min(queueWakeAt, DateTime.toEpochMillis(orchestrator.snoozedUntil));
      return "blocked" as const;
    }
    if (
      (yield* workingAgents(row.launch.projectId, row.threadId)) >=
      (yield* store.agentLimit(row.launch.projectId))
    )
      return "blocked" as const;
    if (exceededDispatchModeLimit(orchestrator, row.launch)) return "blocked" as const;
    let assignment = currentRow.task;
    if (assignment) {
      if (assignment.waitFor === "approval" || assignment.waitFor === "external")
        return "next" as const;
      const resolved = yield* resolveDependencies(assignment, yield* Clock.currentTimeMillis);
      if (resolved !== assignment) yield* store.saveQueuedTask(row.id, resolved);
      assignment = resolved;
      if (assignment.dependsOn?.length) {
        yield* reportBlocked(row, assignment).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not report a blocked launch", {
              threadId: row.threadId,
              cause,
            }),
          ),
        );
        return "next" as const;
      }
    }
    return { assignment, reviewOf: currentRow.reviewOf };
  });

  const failQueued = Effect.fnUntraced(function* (row: QueueRow, cause: Cause.Cause<unknown>) {
    const error = Cause.squash(cause);
    yield* Effect.logWarning("Could not start a queued agent", { threadId: row.threadId, cause });
    yield* reportQueued(
      row,
      "unstarted",
      error instanceof Error ? error.message : "The launch failed.",
    ).pipe(Effect.ignore);
    starting.delete(row.threadId);
    yield* dropQueued(row);
  });

  type ClaimedLaunch = Parameters<typeof intake.launch>[0];
  const startQueued = Effect.fnUntraced(function* (
    row: QueueRow,
    claimed: ClaimedLaunch,
    admission: {
      readonly assignment: OrchestratorTask | undefined;
      readonly reviewOf: string | null | undefined;
    },
  ) {
    // A start cut short can leave a membership with no chat, which would look like a retry.
    if ((yield* threads.getThreadShell(row.threadId)) === null)
      yield* store.clearMembership(row.threadId);
    yield* startAgent(
      { threadId: row.threadId, orchestratorThreadId: row.orchestratorThreadId },
      intake.launch(claimed),
      true,
      admission.assignment,
      admission.reviewOf,
    ).pipe(
      Effect.matchCauseEffect({
        onSuccess: () => store.dequeue(row.threadId),
        onFailure: (cause) => failQueued(row, cause),
      }),
    );
  });

  const queuedInput = ({ launch: { sourceThreadIds: _, ...input } }: QueueRow) => input;

  /** Copies a reserved launch's files outside the lock, then starts it if it still may. */
  const copyAndStart = Effect.fnUntraced(function* (row: QueueRow) {
    const sources = yield* Effect.forEach(row.launch.sourceThreadIds ?? [], threads.getThreadShell);
    const copied = yield* Effect.gen(function* () {
      if (sources.some((source) => source === null || source.deletedAt !== null))
        return yield* new OrchestratorError({ message: "A chat its files come from was deleted." });
      return yield* intake.claim(queuedInput(row), launchKey(row));
    }).pipe(Effect.exit);
    yield* Effect.gen(function* () {
      const release = intake.release(
        row.threadId,
        row.launch.initialMessage.attachments,
        launchKey(row),
      );
      if (Exit.isSuccess(copied)) {
        const admission = yield* admit(row);
        if (typeof admission !== "string") return yield* startQueued(row, copied.value, admission);
        // Removed, or no longer allowed to start, while its files were copied.
        return yield* release;
      }
      yield* release;
      if ((yield* store.queuedAssignment(row.id)) === null) return;
      const error = Cause.squash(copied.cause);
      if (isDiskFull(error)) {
        yield* retryLater(row);
        return yield* reportQueued(row, "waiting", error.message).pipe(Effect.ignore);
      }
      yield* failQueued(row, copied.cause);
    }).pipe(lock.withPermits(1));
  });

  const drainRow = Effect.fnUntraced(function* (row: QueueRow) {
    if (starting.has(row.threadId)) return true;
    const retry = retryAt.get(row.id);
    if (retry !== undefined && retry > (yield* Clock.currentTimeMillis)) {
      queueWakeAt = Math.min(queueWakeAt, retry);
      return true;
    }
    const admission = yield* admit(row);
    if (typeof admission === "string") return admission === "next";
    let input = queuedInput(row);
    const { initialMessage } = input;
    const { messageId } = initialMessage;
    if (initialMessage.attachments.length > 0) {
      // The launch replays its command id, so one repeated after a crash starts nothing twice. If
      // its message was accepted before the crash, keep its files: the sources may be gone.
      const accepted =
        messageId === undefined
          ? Option.some(undefined)
          : yield* threads.getMessagesById(row.threadId, [messageId]).pipe(
              Effect.map((messages) => messages.get(messageId)),
              Effect.option,
            );
      if (Option.isNone(accepted)) {
        yield* retryLater(row);
        queueWakeAt = Math.min(queueWakeAt, retryAt.get(row.id)!);
        return true;
      }
      if (accepted.value === undefined) {
        starting.set(row.threadId, {
          owner: row.orchestratorThreadId,
          projectId: row.launch.projectId,
          newMembership: false,
          queued: true,
          attempts: 1,
        });
        // Copying can take long, and every project's orchestrator shares this lock.
        yield* copyAndStart(row).pipe(
          Effect.catchCause((cause) =>
            retryLater(row).pipe(
              Effect.andThen(
                Effect.logWarning("Could not prepare a queued agent", {
                  threadId: row.threadId,
                  cause,
                }),
              ),
            ),
          ),
          Effect.ensuring(
            Effect.sync(() => starting.delete(row.threadId)).pipe(
              Effect.andThen(Queue.offer(wake, undefined)),
            ),
          ),
          Effect.forkIn(serviceScope),
        );
        return true;
      }
      input = {
        ...input,
        initialMessage: { ...initialMessage, attachments: accepted.value.attachments },
      };
    }
    yield* startQueued(row, { input, claimedPaths: [] }, admission);
    return true;
  }, lock.withPermits(1));

  const drain = Effect.gen(function* () {
    // Global queues for many projects. One that is full must not hold back the others.
    const blocked = new Set<string>();
    for (const row of yield* store.queue) {
      const line = `${row.orchestratorThreadId} ${row.launch.projectId}`;
      if (!blocked.has(line) && !(yield* drainRow(row))) blocked.add(line);
    }
  });

  const pageShells = Effect.fnUntraced(function* (threadIds: ThreadId[]) {
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (threadIds.length) {
      const snapshot = yield* threads.getShellSnapshot({ threadIds });
      for (const thread of [...snapshot.threads, ...snapshot.archivedThreads])
        shells.set(thread.id, thread);
    }
    return shells;
  });

  const namePrerequisites = Effect.fn("OrchestratorService.namePrerequisites")(function* (
    items: ReadonlyArray<ProjectTask>,
    canWriteSourceControl: boolean,
  ) {
    const known = new Map(items.map((item) => [item.threadId, item]));
    const ids = new Set(items.flatMap((item) => item.task?.dependsOn ?? []));
    if (!ids.size) return items;
    const missing = [...ids].filter((id) => !known.has(id));
    if (missing.length) {
      const rows = yield* store.projectTaskRows({ threadIds: missing }, missing.length);
      const shells = yield* pageShells(
        rows.filter((row) => !row.queuedLaunch).map((row) => row.threadId),
      );
      const stages = resolveTaskStages([]);
      const now = yield* Clock.currentTimeMillis;
      for (const row of rows) {
        const item = projectTask(row, shells.get(row.threadId), stages, now, canWriteSourceControl);
        if (item) known.set(row.threadId, item);
      }
    }
    const crossProject = new Set<ProjectId>();
    for (const item of items) {
      for (const id of item.task?.dependsOn ?? []) {
        const other = known.get(id);
        if (other && other.projectId !== item.projectId) crossProject.add(other.projectId);
      }
    }
    const names = new Map(
      crossProject.size
        ? (yield* projects.listShells({ projectIds: [...crossProject] })).map(
            ({ id, title }) => [id, title] as const,
          )
        : [],
    );
    return items.map((item) => {
      const waitsOn = [...new Set(item.task?.dependsOn)].flatMap((threadId) => {
        const other = known.get(threadId);
        if (
          !other?.task ||
          other.archived ||
          other.state === "snoozed" ||
          other.threadId === item.threadId
        )
          return [];
        const projectTitle =
          other.projectId !== item.projectId ? names.get(other.projectId) : undefined;
        if (other.projectId !== item.projectId && !projectTitle) return [];
        return [
          {
            threadId,
            title: other.title,
            projectId: other.projectId,
            state: other.state,
            ...(projectTitle ? { projectTitle } : {}),
            ...(other.queuedLaunch ? { ownerThreadId: other.ownerThreadId } : {}),
          },
        ];
      });
      return item.task?.dependsOn?.length ? { ...item, waitsOn } : item;
    });
  });

  const deliveredCounts = Effect.fn("OrchestratorService.deliveredCounts")(function* (
    ids: readonly ProjectId[],
    since: string,
    includeGlobal: boolean,
  ) {
    const counts = new Map<ProjectId, number>();
    if (!ids.length) return counts;
    for (const candidate of yield* store.deliveries(ids, since, includeGlobal)) {
      const at = latestDelivery(candidate.task, taskPullRequests(candidate, candidate.task));
      if (at && at >= since)
        counts.set(candidate.projectId, (counts.get(candidate.projectId) ?? 0) + 1);
    }
    return counts;
  });

  const taskPage = Effect.fn("OrchestratorService.taskPage")(function* (
    input: WorkQuery,
    canWriteSourceControl: boolean,
  ) {
    if (!input.projectIds.length) return { items: [], nextCursor: null };
    const settings = yield* serverSettings.getSettings;
    const stages = new Map<ProjectId, ReturnType<typeof resolveTaskStages>>();
    const now = yield* Clock.currentTimeMillis;
    const items: ProjectTask[] = [];
    // A sparse page may be empty. The cursor is the last inspected position, even then.
    const limit = PAGE_SIZE * 4;
    const rows = yield* store.projectTaskRows(input, limit + 1);
    const candidates = rows.slice(0, limit);
    const ids = new Set(candidates.filter((row) => !row.queuedLaunch).map((row) => row.threadId));
    for (const row of candidates) if (row.reviewOf && row.ownerThreadId) ids.add(row.ownerThreadId);
    const shells = yield* pageShells([...ids]);
    const reviews = candidates.flatMap(({ threadId, reviewOf, ownerThreadId }) => {
      if (!reviewOf || !ownerThreadId) return [];
      const shell = shells.get(threadId);
      // Clients group only a running review, and matching reads every agent of its lead.
      if (!shell || !isAgentBusy(shell)) return [];
      const links = shell.pullRequests?.filter((pr) => pr.reviewTarget && pr.source === "agent");
      return links?.length === 1
        ? [{ owner: ownerThreadId, reviewer: threadId, target: links[0]! }]
        : [];
    });
    const authors = yield* store.reviewCandidates(reviews);
    const byId = new Map(candidates.map((row) => [row.threadId, row] as const));
    let nextCursor: ProjectTaskPage["nextCursor"] = null;
    for (const row of candidates) {
      const shell = shells.get(row.threadId);
      let configured = stages.get(row.projectId);
      if (!configured) {
        configured = resolveTaskStages(
          resolveProjectSettings(settings, row.projectId).settings.taskStages,
        );
        stages.set(row.projectId, configured);
      }
      const item = projectTask(row, shell, configured, now, canWriteSourceControl);
      if (
        !item ||
        (input.state && input.state !== item.state) ||
        (input.group && input.group !== projectTaskGroup(item.state)) ||
        (input.deliveredSince && (!item.deliveredAt || item.deliveredAt < input.deliveredSince)) ||
        (input.finishedSince && (!item.finishedAt || item.finishedAt < input.finishedSince))
      )
        continue;
      if (items.length === PAGE_SIZE) {
        const { updatedAt, threadId } = items[items.length - 1]!;
        nextCursor = { updatedAt, threadId };
        break;
      }
      const match = authors.get(row.threadId);
      const target =
        match && match.assignmentId === row.reviewOf ? byId.get(match.threadId) : undefined;
      const author = target && shells.get(target.threadId);
      const owner = row.ownerThreadId && shells.get(row.ownerThreadId);
      const review = match && reviews.find(({ reviewer }) => reviewer === row.threadId)?.target;
      if (
        review &&
        shell &&
        target &&
        author &&
        target.task &&
        !target.reviewOf &&
        owner &&
        target.threadId !== row.threadId &&
        target.ownerThreadId === owner.id &&
        target.projectId === row.projectId &&
        shell.projectId === row.projectId &&
        author.projectId === row.projectId &&
        (isGlobalOrchestratorThreadId(owner.id) || owner.projectId === row.projectId) &&
        !owner.deletedAt &&
        !owner.archivedAt &&
        !isFenced(owner) &&
        !exceededDispatchModeLimit(owner, author) &&
        !exceededDispatchModeLimit(owner, shell) &&
        !author.deletedAt &&
        !author.archivedAt &&
        !isFenced(author) &&
        author.settledOverride !== "settled" &&
        ownsReviewTarget(author, target.task, review)
      ) {
        items.push({ ...item, reviewOf: target.threadId });
      } else items.push(item);
    }
    if (!nextCursor && rows.length > limit) {
      const { updatedAt, threadId } = candidates[limit - 1]!;
      nextCursor = { updatedAt, threadId };
    }
    return { items: yield* namePrerequisites(items, canWriteSourceControl), nextCursor };
  });

  const projectTasks = Effect.fn("OrchestratorService.projectTasks")(function* (
    input: ProjectTasksInput,
    canWriteSourceControl = false,
  ) {
    if (Option.isNone(yield* projects.getById(input.projectId)))
      return yield* new OrchestratorError({ message: "This project is no longer available." });
    const projectIds = [input.projectId];
    const page = yield* taskPage(
      { ...input, projectIds, includeGlobal: false },
      canWriteSourceControl,
    );
    if (input.shippedSince === undefined) return page;
    const counts = yield* deliveredCounts(projectIds, input.shippedSince, false);
    return { ...page, shipped: counts.get(input.projectId) ?? 0 };
  }, publicError("Could not load project tasks."));

  const workOverview = Effect.fn("OrchestratorService.workOverview")(function* (
    input: WorkOverviewInput,
    canWriteSourceControl = false,
  ) {
    const projectIds = (yield* projects.listShells())
      .filter((project) => !project.archivedAt)
      .map(({ id }) => id);
    const query = input.query?.trim() ?? "";
    const page = yield* taskPage(
      {
        ...input,
        query,
        projectIds,
        includeGlobal: true,
        ...(input.finishedSince
          ? { group: "finished" as const }
          : input.state
            ? { group: projectTaskGroup(input.state) }
            : !query && !input.deliveredSince
              ? { group: "open" as const }
              : {}),
      },
      canWriteSourceControl,
    );
    const counts = yield* deliveredCounts(projectIds, input.shippedSince, true);
    return {
      ...page,
      projects: projectIds.map((projectId) => ({ projectId, shipped: counts.get(projectId) ?? 0 })),
    };
  }, publicError("Could not load work."));

  const history = Effect.fn("OrchestratorService.history")(function* (
    input: OrchestratorHistoryInput,
  ) {
    const host = yield* requireOrchestrator(input.orchestratorThreadId);
    const page = yield* store.workPage(
      input,
      isGlobalOrchestratorThreadId(host.id) ? null : host.projectId,
      true,
    );
    const shells = yield* pageShells(page.items.map((item) => item.threadId));
    return {
      ...page,
      items: page.items.flatMap(({ ownerThreadId: _, ...row }) => {
        const shell = shells.get(row.threadId);
        if (!shell || shell.deletedAt !== null || isFenced(shell)) return [];
        return [row.task ? { ...row, task: publicTask(row.task) } : row];
      }),
    };
  }, publicError("Could not load work history."));

  const status = Effect.fn("OrchestratorService.status")(function* (
    input: OrchestratorHistoryInput,
    history: boolean,
    projectId?: ProjectId,
    fits?: (page: OrchestratorWorkPage) => boolean,
  ) {
    const host = yield* requireOrchestrator(input.orchestratorThreadId);
    const scope = isGlobalOrchestratorThreadId(host.id) ? (projectId ?? null) : host.projectId;
    const page = yield* store.workPage(input, scope, history);
    const names = new Map(
      (yield* projects.listShells({
        projectIds: [...new Set(page.items.map((row) => row.projectId))],
      })).map(({ id, title }) => [id, title]),
    );
    const items: OrchestratorWorkPage["items"][number][] = [];
    const shells = yield* pageShells(page.items.map((item) => item.threadId));
    const now = yield* Clock.currentTimeMillis;
    for (const [index, row] of page.items.entries()) {
      const shell = shells.get(row.threadId);
      if (!shell || shell.deletedAt !== null || isFenced(shell)) continue;
      const status = taskStatus(shell, row.task);
      if (status.state === "idle" && !row.ownerThreadId && !shell.stage && !shell.goal) continue;
      if (shell.id === host.id && status.state !== "needs-you" && !taskPullRequests(shell).length)
        continue;
      const { state, nextAction } =
        !shell.archivedAt && isSnoozed(shell, now)
          ? { state: "snoozed" as const, nextAction: "Wait for the snooze to end." }
          : status;
      const ownerThreadId = row.ownerThreadId ?? shell.id;
      const stage = row.task ? deliveryFacts(row.task, shell).stage : shell.stage;
      items.push({
        ...row,
        ...(row.task && ownerThreadId !== host.id ? { task: publicTask(row.task) } : {}),
        state,
        nextAction,
        ownerThreadId,
        project: names.get(row.projectId) ?? row.projectId,
        ...(stage ? { stage } : {}),
        pullRequests: taskPullRequests(shell, row.task).map(({ url, snapshot }) => ({
          url,
          state: snapshot?.state ?? "unknown",
          ...(snapshot?.checksState ? { checks: snapshot.checksState } : {}),
          ...(snapshot?.reviewDecision ? { review: snapshot.reviewDecision } : {}),
          ...(snapshot?.mergedAt ? { mergedAt: snapshot.mergedAt } : {}),
        })),
      });
      // Offsets count source rows, including hidden ones. Leave the first omitted row for the next page.
      if (fits && !fits({ items, nextOffset: Number.MAX_SAFE_INTEGER })) {
        const overflow = items.pop()!;
        if (items.length) return { items, nextOffset: input.offset + index };
        const { task: _, ...summary } = overflow;
        items.push({
          ...summary,
          project: summary.project.slice(0, 80),
          title: summary.title.slice(0, 80),
          nextAction: "Read the owning chat for the full work item.",
          pullRequests: [],
        });
        if (!fits({ items, nextOffset: Number.MAX_SAFE_INTEGER }))
          return yield* new OrchestratorError({
            message: "Work item too large. Use reports for handoff results.",
          });
        // The trimmed item stands in for its source row, so the next page resumes after it.
        return { items, nextOffset: input.offset + index + 1 };
      }
    }
    return { items, nextOffset: page.nextOffset };
  }, publicError("Could not load the work summary."));

  const handoff = Effect.fn("OrchestratorService.handoff")(function* (
    caller: ThreadId,
    projectId: ProjectId,
    key: string,
    message: string,
    retry?: {
      readonly caller: OrchestrationV2ThreadShell;
      readonly threadId: ThreadId;
      readonly sourceSequence: number;
      readonly commandId: string;
    },
  ) {
    const sender = yield* requireOrchestrator(caller);
    if (
      sender.latestRunStopRequested ||
      sender.activeRunId === null ||
      sender.interactionMode === "plan" ||
      sender.linkOrigin !== undefined
    ) {
      return yield* new OrchestratorError({ message: "This chat cannot direct project work." });
    }
    const targetId = retry?.threadId ?? (yield* ensureChat(projectId, false, false, sender));
    const sequence = targetId ? yield* threads.getThreadEventSequence(targetId) : undefined;
    const target = targetId ? yield* requireOrchestrator(targetId) : null;
    if (!target || target.id === caller || target.linkOrigin !== undefined) {
      return yield* new OrchestratorError({
        message: "This chat cannot send work to that project orchestrator.",
      });
    }
    if (exceededDispatchModeLimit(sender, target)) {
      return yield* new OrchestratorError({
        message: "The project orchestrator has more permissions than this chat.",
      });
    }
    let id = handoffCommandId(caller, projectId, key);
    // A repeated handoff must learn that it arrived, whatever the target has done since. A reissue
    // sends a new message and is checked below.
    if (!retry) {
      const messageId = MessageId.make(`message:${id}`);
      const { messages } = yield* threads.getThreadRecords(target.id, ["messages"], {
        messageIds: [messageId],
      });
      const delivered = messages.find((entry) => entry.id === messageId);
      if (delivered !== undefined) {
        if (delivered.text.slice(delivered.text.indexOf("\n") + 1) === quote(message)) {
          return target.id;
        }
        return yield* new OrchestratorError({
          message:
            "A handoff with this key already arrived. Do not send the same work again. Use a new key only for different work.",
        });
      }
    }
    if (target.latestRunStopRequested) {
      return yield* new OrchestratorError({ message: "The project orchestrator was stopped." });
    }
    if (target.settledOverride === "settled") {
      return yield* new OrchestratorError({
        message: "The project orchestrator is marked finished.",
      });
    }
    if (isSnoozed(target, yield* Clock.currentTimeMillis)) {
      return yield* new OrchestratorError({ message: "The project orchestrator is snoozed." });
    }
    if (target.pendingRuntimeRequest !== null && target.pendingRuntimeRequest.blocking !== false) {
      return yield* new OrchestratorError({
        message: "The project orchestrator is waiting for a response to a blocking request.",
      });
    }
    if (retry) {
      if (
        !canReceiveReports(target, yield* Clock.currentTimeMillis) ||
        !(yield* providerReady(target))
      )
        return yield* new OrchestratorError({
          message: "The project lead cannot resume this report.",
        });
      const pending = yield* threads.getThreadRecords(target.id, ["runs", "turnItems"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
      });
      if (pending.runs.length || pending.turnItems.length)
        return yield* new OrchestratorError({ message: "The project lead has pending work." });
      const verified = yield* store.handoffReports.reissue(retry.caller, key);
      if (
        verified.threadId !== target.id ||
        verified.projectId !== projectId ||
        verified.id !== retry.commandId
      )
        return yield* new OrchestratorError({ message: "The handoff changed." });
      id = verified.id;
    }
    yield* threads.dispatch(
      {
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: target.id,
        messageId: MessageId.make(`message:${id}`),
        senderThreadId: sender.id,
        text: `Project handoff from ${formatThreadLink({ environmentId: null, threadId: caller }, sender.title)}. Keep ownership here. Check the user's authorization and existing assignments before acting.\n${quote(message)}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      },
      sequence,
      retry && {
        sources: new Map([[caller, retry.sourceSequence]]),
        validate: Effect.gen(function* () {
          const current = yield* store.handoffReports.reissue(retry.caller, key);
          return (
            current.id === id &&
            current.threadId === target.id &&
            current.projectId === projectId &&
            current.provider === target.providerInstanceId &&
            (yield* providerReady(sender)) &&
            (yield* providerReady(target))
          );
        }).pipe(Effect.orElseSucceed(() => false)),
        record: Effect.void,
      },
    );
    return target.id;
  }, publicError("Could not send the project handoff."));

  const updateTask = Effect.fn("OrchestratorService.updateTask")(
    function* (
      caller: ThreadId,
      threadId: ThreadId,
      change: { plan: OrchestratorTaskPlan | null } | { evidence: OrchestratorEvidence },
    ) {
      const agentOwner = yield* store.ownerOf(threadId);
      const shell = yield* liveShell(threadId);
      // A start cut short can leave a membership with no chat. The queued launch still stands.
      const queued =
        shell === null
          ? (yield* store.queue).find((entry) => entry.threadId === threadId)
          : undefined;
      const owner = agentOwner ?? queued?.orchestratorThreadId;
      if (!owner || (caller !== owner && !(caller === threadId && "evidence" in change))) {
        return yield* new OrchestratorError({
          message:
            "Only the owning project orchestrator may set an assignment. Its agent may report evidence.",
        });
      }
      const lead = yield* requireOrchestrator(owner);
      const modes = shell ?? queued?.launch;
      if (
        !modes ||
        (shell && isFenced(shell)) ||
        exceededDispatchModeLimit(lead, modes) ||
        (caller === threadId && exceededDispatchModeLimit(modes, lead))
      ) {
        return yield* new OrchestratorError({
          message: "This chat cannot update the assignment in its current mode.",
        });
      }
      if (queued && "evidence" in change)
        return yield* new OrchestratorError({ message: "A queued launch has not started." });
      const previous = queued ? queued.task : yield* store.task(threadId);
      const next = changeAssignment(
        previous,
        change,
        DateTime.formatIso(yield* DateTime.now),
        shell,
        caller === owner,
      );
      if (typeof next === "string") return yield* new OrchestratorError({ message: next });
      if (next === previous) return previous ?? null;
      yield* validateDependencies(threadId, next);
      if (queued && next === null) yield* dropQueued(queued);
      else if (queued) yield* store.saveQueuedTask(queued.id, next);
      else {
        // Follow the existing assignment boundary. Clearing prior evidence starts new work,
        // whereas a wording edit on an unfinished step keeps its charge and receipt.
        const newAssignment =
          next !== null &&
          (!previous ||
            previous.outcome !== next.outcome ||
            previous.target !== next.target ||
            (previous.evidence.length > 0 && next.evidence.length === 0));
        yield* store.saveTask(threadId, next, newAssignment);
      }
      yield* notice(threadId);
      return next;
    },
    lock.withPermits(1),
    publicError("Could not update the assignment."),
  );

  const contextDirectory = Effect.fn("OrchestratorService.contextDirectory")(function* (
    id: ThreadId,
  ) {
    const shell = yield* requireOrchestrator(id);
    return isGlobalOrchestratorThreadId(id)
      ? store.globalDirectory
      : store.directory(shell.projectId);
  });
  return OrchestratorService.of({
    handoffReports: store.handoffReports,
    list: readList,
    subscribe: SubscriptionRef.changes(current).pipe(
      Stream.filter((list): list is OrchestratorList => list !== null),
    ),
    open,
    projectTasks,
    workOverview,
    history,
    status,
    handoff,
    reissueReport: Effect.fn("OrchestratorService.reissueReport")(function* (
      caller: OrchestrationV2ThreadShell,
      key: string,
    ) {
      const sourceSequence = yield* threads
        .getThreadEventSequence(caller.id)
        .pipe(publicError("Could not verify the requesting chat."));
      const { projectId, threadId, id } = yield* store.handoffReports.reissue(caller, key);
      yield* handoff(
        caller.id,
        projectId,
        key,
        `Retry only the missed return for ${key}. Check its original request and evidence. If still authorized and ready, submit report with this key and finish with the result. Do not restart the work.`,
        { caller, threadId, sourceSequence, commandId: id },
      );
      return { threadId, handoffKey: key };
    }),
    updateTask,
    provision: Effect.fn("OrchestratorService.provision")(function* (projectId) {
      return (yield* ensureChat(projectId, true)) !== undefined;
    }),
    setAgent,
    launchAgent,
    isQueued: Effect.fn("OrchestratorService.isQueued")(function* (orchestratorThreadId, threadId) {
      return (yield* store.queuedThreadIds(orchestratorThreadId)).includes(threadId);
    }),
    setAgentLimit: Effect.fn("OrchestratorService.setAgentLimit")(
      function* ({ orchestratorThreadId, agentLimit }) {
        if (isGlobalOrchestratorThreadId(orchestratorThreadId))
          return yield* new OrchestratorError({
            message: "Set the agent limit on a project orchestrator.",
          });
        const { projectId } = yield* requireOrchestrator(orchestratorThreadId);
        yield* store.setAgentLimit(projectId, agentLimit);
        yield* Queue.offer(wake, undefined);
      },
      lock.withPermits(1),
      publicError("Could not change how many agents work at once."),
    ),
    context: Effect.fn("OrchestratorService.context")(function* (id) {
      const directory = yield* contextDirectory(id);
      const listed = yield* OrchestratorContext.listFiles(directory).pipe(Effect.provide(files));
      return { directory, files: listed };
    }, publicError("Could not read the context folder.")),
    readFile: Effect.fn("OrchestratorService.readFile")(function* (id, path) {
      return yield* OrchestratorContext.readFile(yield* contextDirectory(id), path).pipe(
        Effect.provide(files),
      );
    }, publicError("Could not read this file.")),
    writeFile: Effect.fn("OrchestratorService.writeFile")(
      function* (input) {
        const root = yield* contextDirectory(input.orchestratorThreadId);
        const result = yield* OrchestratorContext.writeFile(root, input).pipe(
          Effect.provide(files),
        );
        yield* Queue.offer(wake, undefined);
        return result;
      },
      fileLock.withPermits(1),
      publicError("Could not save this file."),
    ),
  });
});

export const layer = Layer.effect(
  OrchestratorService,
  Effect.gen(function* () {
    const intake =
      yield* Effect.context<Effect.Services<ReturnType<typeof ThreadMessageIntake.launchThread>>>();
    return yield* make({
      threads: yield* ThreadManagement.ThreadManagementService,
      launches: yield* ThreadLaunch.ThreadLaunchService,
      intake: {
        claim: (...args) =>
          ThreadMessageIntake.claimLaunch(...args).pipe(Effect.provideContext(intake)),
        launch: (...args) =>
          ThreadMessageIntake.launchClaimed(...args).pipe(Effect.provideContext(intake)),
        release: (...args) =>
          AttachmentClaims.releaseLaunchCopies(...args).pipe(Effect.provideContext(intake)),
      },
      projects: yield* ProjectService.ProjectService,
      providers: yield* ProviderRegistry.ProviderRegistry,
      scheduledTasks: yield* ScheduledTaskService.ScheduledTaskService,
    });
  }),
);

export const layerProvisionProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrators = yield* OrchestratorService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const wake = yield* Queue.dropping<void>(1);

    yield* forkParked(
      Effect.gen(function* () {
        const afterSequence = yield* events.latestApplicationSequence;
        yield* Queue.offer(wake, undefined);
        yield* events
          .streamProjectedApplicationEvents({
            afterSequence,
            project: ({ sequence }) => ({ sequence }),
            filter: (event) =>
              "aggregateKind" in event &&
              (event.type === "project.created" || event.type === "project.meta-updated"),
          })
          .pipe(Stream.runForEach(() => Queue.offer(wake, undefined)));
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not watch for new projects", { cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- a long-lived watcher must come back after any failure; it runs until the service's fiber is interrupted
        Effect.retry(Schedule.spaced(SWEEP_INTERVAL)),
      ),
    );

    const provision = Effect.fn("OrchestratorService.provisionPendingProject")(function* (
      projectId: ProjectId,
    ) {
      if (yield* orchestrators.provision(projectId)) {
        yield* projects.clearOrchestratorRequest(projectId);
      }
    });
    const recoverClones = Effect.gen(function* () {
      for (const { projectId, workspaceRoot } of yield* projects.pendingOrchestratorClones) {
        // Git publishes the index only after checking out the working tree.
        const index = yield* fs.stat(path.join(workspaceRoot, ".git", "index")).pipe(Effect.option);
        if (
          Option.isSome(index) &&
          index.value.type === "File" &&
          (yield* clones.get(projectId)) === null
        ) {
          yield* projects.releaseOrchestratorAfterClone(projectId);
        }
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not recover completed clones for provisioning", { cause }),
      ),
    );
    const drain = Effect.gen(function* () {
      const pending = yield* projects.pendingOrchestrators;
      yield* Effect.forEach(
        pending,
        (projectId) =>
          provision(projectId).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not provision a project's orchestrator", {
                projectId,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
      return pending.length > 0;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read pending project orchestrators", { cause }).pipe(
          Effect.as(true),
        ),
      ),
      Effect.flatMap((hasPending) =>
        hasPending
          ? Queue.take(wake).pipe(
              Effect.timeoutOrElse({ duration: SWEEP_INTERVAL, orElse: () => Effect.void }),
            )
          : Queue.take(wake),
      ),
      Effect.forever,
    );
    yield* forkParked(Effect.andThen(recoverClones, drain));
  }),
);
