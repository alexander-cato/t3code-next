import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const ORCHESTRATOR_THREAD_PREFIX = "orchestrator:";
export const makeOrchestratorThreadId = (id: string) =>
  ThreadId.make(`${ORCHESTRATOR_THREAD_PREFIX}${id}`);
export const isOrchestratorThreadId = (id: string) => id.startsWith(ORCHESTRATOR_THREAD_PREFIX);

/** An ordinary chat that works for an orchestrator. A chat belongs to one orchestrator at most. */
export const OrchestratorAgent = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  addedBy: Schema.Literals(["orchestrator", "user"]),
  settled: Schema.Boolean,
});
export type OrchestratorAgent = typeof OrchestratorAgent.Type;

export const ORCHESTRATOR_DEFAULT_AGENT_LIMIT = 6;
export const ORCHESTRATOR_MAX_AGENT_LIMIT = 20;
export const OrchestratorAgentLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: ORCHESTRATOR_MAX_AGENT_LIMIT }),
);

/** An agent the orchestrator launched while its limit was reached. It has no chat until it starts. */
export const OrchestratorQueuedAgent = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  queuedAt: IsoDateTime,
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
  /** Launches waiting for one of those agents to finish, oldest first. */
  queue: Schema.optional(Schema.Array(OrchestratorQueuedAgent)),
  /** The soonest run of an enabled scheduled task bound to its chat. Absent when none is due. */
  nextWakeAt: Schema.optional(IsoDateTime),
});
export type Orchestrator = typeof Orchestrator.Type;

/** One per project at most. */
export const OrchestratorList = Schema.Struct({ orchestrators: Schema.Array(Orchestrator) });
export type OrchestratorList = typeof OrchestratorList.Type;

/** Opens the project's orchestrator, creating the chat the first time. Starts no turn. */
export const OrchestratorOpenInput = Schema.Struct({ projectId: ProjectId });
export const OrchestratorOpenResult = Schema.Struct({ threadId: ThreadId });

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

export const OrchestratorContextInput = Schema.Struct({ orchestratorThreadId: ThreadId });
export const OrchestratorContextFile = Schema.Struct({
  path: Schema.String,
  size: NonNegativeInt,
  updatedAt: IsoDateTime,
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
