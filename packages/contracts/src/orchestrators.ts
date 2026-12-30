import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import type { OrchestrationV2ConversationMessage } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ThreadPullRequestKey } from "./threadPullRequest.ts";

const ORCHESTRATOR_THREAD_PREFIX = "orchestrator:";
const GLOBAL_ORCHESTRATOR_PREFIX = "orchestrator:global:";
export const makeOrchestratorThreadId = (id: string) =>
  ThreadId.make(`${ORCHESTRATOR_THREAD_PREFIX}${id}`);
export const isOrchestratorThreadId = (id: string) => id.startsWith(ORCHESTRATOR_THREAD_PREFIX);
export const isGlobalOrchestratorThreadId = (id: string) =>
  id.startsWith(GLOBAL_ORCHESTRATOR_PREFIX);

/** Keep assignments between leads visible. A worker can also write directly from another environment. */
export function isOrchestratorWorkerMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "senderThreadId" | "linkedSender"
  >,
) {
  const sender = message.senderThreadId ?? message.linkedSender?.threadId;
  return message.createdBy === "agent" && sender !== undefined && !isOrchestratorThreadId(sender);
}

/** The starter can be outside the loaded history page. A failed launch stays visible. */
export function isOrchestratorReport(
  message: OrchestrationV2ConversationMessage | Pick<OrchestrationV2ConversationMessage, "id">,
) {
  if (message.id.startsWith("message:orchestrator-unstarted:")) return false;
  if (message.id.startsWith("message:orchestrator-news:")) return true;
  if (!("createdBy" in message)) return false;
  return (
    isOrchestratorWorkerMessage(message) ||
    message.notification?.source.kind === "subagent" ||
    message.notification?.source.kind === "delegated_task" ||
    message.delegatedCompletion !== undefined
  );
}

export const DeliveryStage = Schema.Literals([
  "implemented",
  "verified",
  "merged",
  "released",
  "installed",
  "confirmed",
]);
export type DeliveryStage = typeof DeliveryStage.Type;

const TaskDetail = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export const OrchestratorTaskPlan = Schema.Struct({
  outcome: DeliveryStage,
  nextAction: TaskDetail,
  target: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  dependsOn: Schema.optionalKey(Schema.Array(ThreadId).check(Schema.isMaxLength(12))),
  waitFor: Schema.optionalKey(
    Schema.Literals(["external", "approval", "review", "release", "install"]),
  ),
  instructions: Schema.optionalKey(TaskDetail),
});
export type OrchestratorTaskPlan = typeof OrchestratorTaskPlan.Type;

export const OrchestratorEvidence = Schema.Struct({
  stage: DeliveryStage,
  detail: TaskDetail,
  target: OrchestratorTaskPlan.fields.target,
});
export type OrchestratorEvidence = typeof OrchestratorEvidence.Type;

/** One live assignment per agent. Its existing membership is the only source of ownership. */
export const OrchestratorTask = Schema.Struct({
  ...OrchestratorTaskPlan.fields,
  evidence: Schema.Array(Schema.Struct({ ...OrchestratorEvidence.fields, at: IsoDateTime })),
  observedLinks: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Older links can merge after reassignment. Only fresh evidence can reclaim them. */
  priorDelivery: Schema.optionalKey(
    Schema.Struct({
      stage: Schema.NullOr(Schema.Literals(["done", "released"])),
      links: Schema.Array(Schema.String),
    }),
  ),
  missingDependency: Schema.optionalKey(ThreadId),
  /** Launch provenance for prerequisites outside the limited live roster. */
  launchedDependencies: Schema.optionalKey(Schema.Array(ThreadId)),
  /** Recovery retains failure identity across missing CI, watch changes and restarts. */
  recoveryChecks: Schema.optionalKey(
    Schema.Struct({
      revision: NonNegativeInt,
      results: Schema.Array(
        Schema.Struct({
          url: Schema.String,
          changedAt: IsoDateTime,
          headSha: Schema.optionalKey(Schema.String),
          failed: Schema.NullOr(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
  attempts: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type OrchestratorTask = typeof OrchestratorTask.Type;
export const ORCHESTRATOR_RECOVERY_LIMIT = 2;

/** An ordinary chat that works for an orchestrator. A chat belongs to one orchestrator at most. */
export const OrchestratorAgent = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  addedBy: Schema.Literals(["orchestrator", "user"]),
  settled: Schema.Boolean,
  task: Schema.optionalKey(OrchestratorTask),
});
export type OrchestratorAgent = typeof OrchestratorAgent.Type;

export const ORCHESTRATOR_DEFAULT_AGENT_LIMIT = 6;
export const ORCHESTRATOR_MAX_AGENT_LIMIT = 20;
export const OrchestratorAgentLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: ORCHESTRATOR_MAX_AGENT_LIMIT }),
);

/** An agent waiting on a prerequisite, approval or free slot. It has no chat until it starts. */
export const OrchestratorQueuedAgent = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  queuedAt: IsoDateTime,
  task: Schema.optionalKey(OrchestratorTask),
  /** Where it will run, when that differs from its orchestrator's project, as for the global one. */
  projectId: Schema.optionalKey(ProjectId),
});
export type OrchestratorQueuedAgent = typeof OrchestratorQueuedAgent.Type;

/** A project's coordinator chat. Deleting or archiving it lets the next open start a fresh one. */
export const Orchestrator = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  createdAt: IsoDateTime,
  /** Every agent still in play, then the most recently added settled ones. */
  agents: Schema.Array(OrchestratorAgent),
  /** Settled agents left out of `agents`. */
  olderAgentCount: NonNegativeInt,
  /** The newest change in the shared context folder, or null while it is empty. */
  contextUpdatedAt: Schema.NullOr(IsoDateTime),
  /** How many of its agents may work at once. Absent from servers without a queue. */
  agentLimit: Schema.optional(OrchestratorAgentLimit),
  /** Global advertises the paged overview only on servers that implement it. */
  workOverview: Schema.optionalKey(Schema.Literal(true)),
  /** Launches waiting to start, oldest first. */
  queue: Schema.optional(Schema.Array(OrchestratorQueuedAgent)),
  /** The soonest run of an enabled scheduled task bound to its chat. Absent when none is due. */
  nextWakeAt: Schema.optional(IsoDateTime),
});
export type Orchestrator = typeof Orchestrator.Type;

/** One per project at most. */
export const OrchestratorList = Schema.Struct({
  orchestrators: Schema.Array(Orchestrator),
  /** Absent on older servers. The project hosts the chat, without owning its scope. */
  global: Schema.optionalKey(Schema.NullOr(Orchestrator)),
});
export type OrchestratorList = typeof OrchestratorList.Type;

/** Opens the project's orchestrator, creating the chat the first time. Starts no turn. */
export const OrchestratorOpenInput = Schema.Struct({
  projectId: ProjectId,
  global: Schema.optionalKey(Schema.Boolean),
});
export const OrchestratorOpenResult = Schema.Struct({ threadId: ThreadId });

export const OrchestratorHistoryInput = Schema.Struct({
  orchestratorThreadId: ThreadId,
  query: Schema.String.check(Schema.isMaxLength(256)),
  offset: NonNegativeInt,
});
export type OrchestratorHistoryInput = typeof OrchestratorHistoryInput.Type;
export const OrchestratorHistoryItem = Schema.Struct({
  threadId: ThreadId,
  addedBy: Schema.optionalKey(OrchestratorAgent.fields.addedBy),
  projectId: ProjectId,
  title: Schema.String,
  archived: Schema.optionalKey(Schema.Boolean),
  updatedAt: IsoDateTime,
  task: Schema.optionalKey(OrchestratorTask),
});
export type OrchestratorHistoryItem = typeof OrchestratorHistoryItem.Type;
export const OrchestratorHistory = Schema.Struct({
  items: Schema.Array(OrchestratorHistoryItem),
  nextOffset: Schema.NullOr(NonNegativeInt),
});
export type OrchestratorHistory = typeof OrchestratorHistory.Type;

export const ProjectTaskState = Schema.Literals([
  "queued",
  "working",
  "waiting",
  "needs-you",
  "blocked",
  "ready",
  "complete",
  "stopped",
  "archived",
  "snoozed",
]);
export type ProjectTaskState = typeof ProjectTaskState.Type;
export const ProjectTaskCursor = Schema.Struct({ updatedAt: IsoDateTime, threadId: ThreadId });
export type ProjectTaskCursor = typeof ProjectTaskCursor.Type;
/** Finished is complete, stopped or archived. Open is everything else. */
export const ProjectTaskGroup = Schema.Literals(["open", "finished"]);
export type ProjectTaskGroup = typeof ProjectTaskGroup.Type;
export const projectTaskGroup = (state: ProjectTaskState): ProjectTaskGroup =>
  state === "complete" || state === "stopped" || state === "archived" ? "finished" : "open";
export const ProjectTasksInput = Schema.Struct({
  projectId: ProjectId,
  query: OrchestratorHistoryInput.fields.query,
  state: Schema.optionalKey(ProjectTaskState),
  /** Older servers ignore it and page every task, so clients still check each row. */
  group: Schema.optionalKey(ProjectTaskGroup),
  cursor: Schema.optionalKey(ProjectTaskCursor),
  /** The start of the viewer's day, independent of search and pagination. */
  shippedSince: Schema.optionalKey(IsoDateTime),
  /** Only show work with a dated delivery since the supplied boundary. */
  deliveredSince: Schema.optionalKey(IsoDateTime),
  finishedSince: Schema.optionalKey(IsoDateTime),
});
export type ProjectTasksInput = typeof ProjectTasksInput.Type;

export const ProjectTask = Schema.Struct({
  ...OrchestratorHistoryItem.fields,
  ownerThreadId: ThreadId,
  ownerTitle: Schema.optionalKey(Schema.String),
  /** This agent has no chat yet. Open its owner instead. */
  queuedLaunch: Schema.optionalKey(Schema.Literal(true)),
  userStarted: Schema.optionalKey(Schema.Literal(true)),
  state: ProjectTaskState,
  stage: Schema.optionalKey(Schema.String),
  stageLabel: Schema.optionalKey(Schema.String),
  /** Agents that ran here, newest first. */
  agents: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  delivery: Schema.optionalKey(DeliveryStage),
  reason: Schema.optionalKey(
    Schema.Literals([
      "checks",
      "review",
      "release",
      "install",
      "approval",
      "external",
      "dependencies",
      "dependency-missing",
      "usage-reset",
      "provider",
      "recovery",
      "failed",
      "agents",
      "merge",
      "workflow",
      "turn-ended",
      "held",
      "changes-requested",
      "conflicts",
      "rebase",
      "checks-failed",
      "question",
      "plan",
      "guest",
      "draft",
    ]),
  ),
  /**
   * A more exact reason, read before `reason`. Released clients reject a page whose `reason` they
   * do not know, so new values go here as open text.
   */
  cause: Schema.optionalKey(Schema.String),
  /** Narrows the `checks` reason; older clients ignore it. */
  checksUnreported: Schema.optionalKey(Schema.Literal(true)),
  snoozedUntil: Schema.optionalKey(IsoDateTime),
  /** When the reported stage began. Absent for inferred stages and older threads. */
  since: Schema.optionalKey(IsoDateTime),
  deliveredAt: Schema.optionalKey(IsoDateTime),
  finishedAt: Schema.optionalKey(IsoDateTime),
  /** A dedicated reviewer bound to a current assignment by its launch. */
  reviewOf: Schema.optionalKey(ThreadId),
  /** The pull request its state is about, with check progress while a watch reports it. */
  pullRequest: Schema.optionalKey(
    Schema.Struct({
      ...ThreadPullRequestKey.fields,
      url: TrimmedNonEmptyString,
      checksDone: Schema.optionalKey(NonNegativeInt),
      checksTotal: Schema.optionalKey(PositiveInt),
    }),
  ),
  /** When the provider's usage limit lifts. */
  resetAt: Schema.optionalKey(IsoDateTime),
  /** The unfinished prerequisites in `task.dependsOn` that still exist, named for the row. */
  waitsOn: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: Schema.String,
        projectId: ProjectId,
        projectTitle: Schema.optionalKey(Schema.String),
        state: ProjectTaskState,
        /** Queued work has no chat. */
        ownerThreadId: Schema.optionalKey(ThreadId),
      }),
    ),
  ),
});
export type ProjectTask = typeof ProjectTask.Type;
export const ProjectTaskPage = Schema.Struct({
  items: Schema.Array(ProjectTask),
  nextCursor: Schema.NullOr(ProjectTaskCursor),
  /** Tasks that merged or went further since `shippedSince`. Absent unless asked, and on older servers. */
  shipped: Schema.optionalKey(NonNegativeInt),
});
export type ProjectTaskPage = typeof ProjectTaskPage.Type;

/** Global also covers projects without a lead and the Global chat's own requests. */
export const WorkOverviewInput = Schema.Struct({
  shippedSince: IsoDateTime,
  state: Schema.optionalKey(ProjectTaskState),
  query: Schema.optionalKey(OrchestratorHistoryInput.fields.query),
  cursor: Schema.optionalKey(ProjectTaskCursor),
  deliveredSince: Schema.optionalKey(IsoDateTime),
  finishedSince: Schema.optionalKey(IsoDateTime),
});
export type WorkOverviewInput = typeof WorkOverviewInput.Type;
export const WorkOverview = Schema.Struct({
  items: ProjectTaskPage.fields.items,
  nextCursor: ProjectTaskPage.fields.nextCursor,
  projects: Schema.Array(Schema.Struct({ projectId: ProjectId, shipped: NonNegativeInt })),
});
export type WorkOverview = typeof WorkOverview.Type;

export const OrchestratorWorkPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      ...OrchestratorHistoryItem.fields,
      project: Schema.String,
      ownerThreadId: ThreadId,
      state: Schema.Union([ProjectTaskState, Schema.Literal("idle")]),
      nextAction: Schema.String,
      stage: Schema.optionalKey(Schema.String),
      pullRequests: Schema.Array(
        Schema.Struct({
          url: Schema.String,
          state: Schema.String,
          checks: Schema.optionalKey(Schema.String),
          review: Schema.optionalKey(Schema.String),
          mergedAt: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  nextOffset: Schema.NullOr(NonNegativeInt),
});
export type OrchestratorWorkPage = typeof OrchestratorWorkPage.Type;

/** Where a project stands, written from all of its chats. Kept current only while someone looks. */
export const OrchestratorBriefInput = Schema.Struct({ projectId: ProjectId });
export const OrchestratorBrief = Schema.Struct({
  /** Markdown with thread links. Null before the first one, or while the project has no chats. */
  text: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(IsoDateTime),
  /** `failed` keeps the last text and tries again in a few minutes. */
  status: Schema.Literals(["current", "updating", "failed"]),
});
export type OrchestratorBrief = typeof OrchestratorBrief.Type;

/**
 * Adds a chat to an orchestrator, moving it from another one if needed. Null removes it, or drops a
 * queued launch that has not started.
 */
export const OrchestratorSetAgentInput = Schema.Struct({
  threadId: ThreadId,
  orchestratorThreadId: Schema.NullOr(ThreadId),
  /** A cancellation must not detach a worker that started while the user was deciding. */
  queuedOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestratorSetAgentInput = typeof OrchestratorSetAgentInput.Type;

/** Kept per project, so it outlives the orchestrator chat. */
export const OrchestratorSetAgentLimitInput = Schema.Struct({
  orchestratorThreadId: ThreadId,
  agentLimit: OrchestratorAgentLimit,
});
export type OrchestratorSetAgentLimitInput = typeof OrchestratorSetAgentLimitInput.Type;

/** Relative to the context folder, with forward slashes. */
const ContextPath = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export const ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS = 262_144;
/** How much of preferences.md a turn gets. Lines past it are left out, and the turn and the file list say so. */
export const ORCHESTRATOR_PREFERENCES_MAX_CHARS = 20_000;

export const OrchestratorContextInput = Schema.Struct({ orchestratorThreadId: ThreadId });
export const OrchestratorContextFile = Schema.Struct({
  path: Schema.String,
  size: NonNegativeInt,
  updatedAt: IsoDateTime,
  /** preferences.md only: lines at its end that turns do not get, because the file is over the limit. */
  unsentLines: Schema.optionalKey(NonNegativeInt),
  /** preferences.md only: why turns get none of it. */
  unsent: Schema.optionalKey(Schema.Literals(["tooLarge", "notText", "unreadable"])),
});
export type OrchestratorContextFile = typeof OrchestratorContextFile.Type;
export const OrchestratorContextResult = Schema.Struct({
  /** Where the folder is on the environment's machine. */
  directory: Schema.String,
  files: Schema.Array(OrchestratorContextFile),
});
export type OrchestratorContextResult = typeof OrchestratorContextResult.Type;

export const OrchestratorReadFileInput = Schema.Struct({
  orchestratorThreadId: ThreadId,
  path: ContextPath,
});
export const OrchestratorFileContent = Schema.Struct({
  text: Schema.String,
  /** Pass it back when saving, so a save never overwrites an agent's newer edit. */
  version: Schema.String,
});
export type OrchestratorFileContent = typeof OrchestratorFileContent.Type;

export const OrchestratorWriteFileInput = Schema.Struct({
  orchestratorThreadId: ThreadId,
  path: ContextPath,
  /** Null deletes the file. */
  text: Schema.NullOr(Schema.String.check(Schema.isMaxLength(ORCHESTRATOR_CONTEXT_FILE_MAX_CHARS))),
  /** The version being replaced, or null to create a file. */
  expectedVersion: Schema.NullOr(Schema.String),
});
export type OrchestratorWriteFileInput = typeof OrchestratorWriteFileInput.Type;
export const OrchestratorWriteFileResult = Schema.Struct({
  version: Schema.NullOr(Schema.String),
});

export class OrchestratorError extends Schema.TaggedError<OrchestratorError>()(
  "OrchestratorError",
  { message: Schema.String },
) {}
