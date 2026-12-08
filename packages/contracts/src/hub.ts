import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const HubTaskKey = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const HubMarkdown = Schema.String.check(Schema.isMaxLength(16_384));
const HubFileName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));

export const HubConfig = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  instructions: HubMarkdown,
  paused: Schema.Boolean,
});
export type HubConfig = typeof HubConfig.Type;

export const HubTaskDraft = Schema.Struct({
  key: HubTaskKey,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
  modelSelection: ModelSelection,
});
export type HubTaskDraft = typeof HubTaskDraft.Type;

export const HubTask = Schema.Struct({
  ...HubTaskDraft.fields,
  state: Schema.Literals([
    "todo",
    "queued",
    "dispatching",
    "working",
    "waiting_on_user",
    "completed",
    "failed",
    "cancelled",
  ]),
  workerThreadId: ThreadId,
  runId: Schema.NullOr(RunId),
  recoveryAttempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  statusDetail: Schema.NullOr(Schema.String),
  stalled: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type HubTask = typeof HubTask.Type;

/** A project's one orchestrator chat, created the first time it is opened. */
export const OrchestratorOpenInput = Schema.Struct({ projectId: ProjectId });
export const OrchestratorOpenResult = Schema.Struct({ threadId: ThreadId });

export const ORCHESTRATOR_THREAD_PREFIX = "orchestrator:";
export const isOrchestratorThreadId = (id: string) => id.startsWith(ORCHESTRATOR_THREAD_PREFIX);

export const HubAddress = Schema.Struct({ coordinatorThreadId: ThreadId });
export type HubAddress = typeof HubAddress.Type;

export const HubTaskBucket = Schema.Literals([
  "running",
  "waiting_on_user",
  "queued",
  "todo",
  "settled",
]);
export type HubTaskBucket = typeof HubTaskBucket.Type;
const HubTaskCursor = Schema.String.check(Schema.isMaxLength(128));

export const HubTaskPageRequest = Schema.Struct({
  bucket: HubTaskBucket,
  cursor: Schema.optional(HubTaskCursor),
});
export type HubTaskPageRequest = typeof HubTaskPageRequest.Type;
export const HubTasksPageInput = Schema.Struct({
  ...HubAddress.fields,
  ...HubTaskPageRequest.fields,
});
export const HubTasksPage = Schema.Struct({
  tasks: Schema.Array(HubTask),
  nextCursor: Schema.NullOr(HubTaskCursor),
});
export type HubTasksPage = typeof HubTasksPage.Type;

export const HubSnapshot = Schema.Struct({
  ...HubAddress.fields,
  config: Schema.NullOr(HubConfig),
  tasks: Schema.Array(HubTask),
  nextTaskCursors: Schema.optional(Schema.Record(HubTaskBucket, Schema.NullOr(HubTaskCursor))),
});
export type HubSnapshot = typeof HubSnapshot.Type;

export const HubTaskAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("add"), task: HubTaskDraft, enqueue: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("edit"), task: HubTaskDraft }),
  Schema.Struct({ action: Schema.Literal("queue"), key: HubTaskKey }),
  Schema.Struct({ action: Schema.Literal("cancel"), key: HubTaskKey }),
  Schema.Struct({ action: Schema.Literal("retry"), key: HubTaskKey }),
  Schema.Struct({ action: Schema.Literal("stop"), key: HubTaskKey }),
]);
export type HubTaskAction = typeof HubTaskAction.Type;

export const HubConfigureInput = Schema.Struct({ ...HubAddress.fields, config: HubConfig });
export const HubTaskInput = Schema.Struct({ ...HubAddress.fields, change: HubTaskAction });

export const HubDocument = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("memory") }),
  Schema.Struct({ kind: Schema.Literal("library"), name: HubFileName }),
]);
export type HubDocument = typeof HubDocument.Type;

export const HubDocumentAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("read"),
    document: HubDocument,
    version: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/))),
  }),
  Schema.Struct({ action: Schema.Literal("history"), document: HubDocument }),
  Schema.Struct({
    action: Schema.Literal("write"),
    document: HubDocument,
    text: HubMarkdown,
    expectedVersion: Schema.NullOr(Schema.String),
  }),
]);
export type HubDocumentAction = typeof HubDocumentAction.Type;
export const HubDocumentInput = Schema.Struct({ ...HubAddress.fields, change: HubDocumentAction });

export const HubDocumentEntry = Schema.Struct({
  document: HubDocument,
  path: Schema.String,
  version: Schema.NullOr(Schema.String),
});
export const HubDocumentResult = Schema.Struct({
  entries: Schema.Array(HubDocumentEntry),
  text: Schema.optional(HubMarkdown),
});
export type HubDocumentResult = typeof HubDocumentResult.Type;

export class HubError extends Schema.TaggedError<HubError>()("HubError", {
  message: Schema.String,
}) {}
