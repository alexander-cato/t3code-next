import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** A value a newer server adds reads as `fallback`, so an older client never mistakes it. */
const LiteralOr = <const Values extends ReadonlyArray<string>>(
  values: Values,
  fallback: Values[number],
) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.Literals(values),
      SchemaTransformation.transform<Values[number], string>({
        decode: (value) => (values.includes(value) ? (value as Values[number]) : fallback),
        encode: (value) => value,
      }),
    ),
  );

/**
 * Sandbox jobs: one command run in a throwaway CCloud container on an exact copy of a chat's
 * files. The chat's own server keeps the record, so a job outlives the client and the agent that
 * asked for it.
 */
export const SANDBOX_COMMAND_MAX_LENGTH = 8_000;
export const SANDBOX_TITLE_MAX_LENGTH = 120;
export const SANDBOX_PATHS_MAX = 200;
export const SANDBOX_LOG_PAGE_MAX_BYTES = 64 * 1024;
export const SANDBOX_JOBS_LISTED = 50;

export const SandboxJobId = TrimmedNonEmptyString.pipe(Schema.brand("SandboxJobId"));
export type SandboxJobId = typeof SandboxJobId.Type;

/**
 * `saving` is before CCloud confirmed the job. The last nine are final. `no-result` means it ran
 * but how it ended cannot be proven; `unknown` means CCloud no longer has the job or answers with
 * something this version does not know. Neither is ever a pass or a failure.
 */
export const SandboxJobState = LiteralOr(
  [
    "saving",
    "queued",
    "running",
    "passed",
    "failed",
    "timed-out",
    "out-of-memory",
    "out-of-disk",
    "cancelled",
    "not-started",
    "no-result",
    "unknown",
  ],
  "unknown",
);
export type SandboxJobState = typeof SandboxJobState.Type;

/** Apart from the result: a container that may still exist does not change how the command ended. */
export const SandboxCleanup = LiteralOr(["pending", "confirmed", "unconfirmed"], "unconfirmed");
export type SandboxCleanup = typeof SandboxCleanup.Type;

const RelativePath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(1_024),
  Schema.makeFilter(
    (path: string) =>
      (!path.startsWith("/") && !path.split("/").includes("..") && !path.includes("\0")) ||
      "Expected a path inside the project",
  ),
);

const NetworkHost = Schema.String.check(
  Schema.isPattern(
    /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
  ),
);

export const SandboxLimits = Schema.Struct({
  cpus: PositiveInt,
  memoryMiB: PositiveInt,
  diskMiB: PositiveInt,
  /** The absolute time limit of the command itself. */
  runMinutes: PositiveInt,
});
export type SandboxLimits = typeof SandboxLimits.Type;

/** What a caller may ask for. Anything beyond the template's own limits needs approval. */
export const SandboxRequest = Schema.Struct({
  template: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  image: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  cpus: Schema.optional(PositiveInt),
  memoryMiB: Schema.optional(PositiveInt),
  diskMiB: Schema.optional(PositiveInt),
  runMinutes: Schema.optional(PositiveInt),
  network: Schema.optional(
    Schema.Array(NetworkHost)
      .check(Schema.isMaxLength(20))
      .annotate({ description: "Hosts the command may reach. It has no network otherwise." }),
  ),
  outputs: Schema.optional(
    Schema.Array(RelativePath)
      .check(Schema.isMaxLength(50))
      .annotate({ description: "Files to bring back: paths or patterns such as test-results/**." }),
  ),
  previewPort: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(65_535)).annotate({
      description: "Port the command serves, opened to the user as a temporary preview.",
    }),
  ),
  history: Schema.optional(
    Schema.Boolean.annotate({
      description: "Send this branch's commits too, for a command that compares with main.",
    }),
  ),
  install: Schema.optional(
    Schema.Boolean.annotate({ description: "false skips the package install." }),
  ),
});
export type SandboxRequest = typeof SandboxRequest.Type;

export const SandboxSubmitInput = Schema.Struct({
  threadId: ThreadId,
  /** Repeating a call with the same id returns the job it made. */
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(SANDBOX_TITLE_MAX_LENGTH))),
  /** One shell command, run in the project folder. */
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(SANDBOX_COMMAND_MAX_LENGTH)),
  include: Schema.optional(Schema.Array(RelativePath).check(Schema.isMaxLength(SANDBOX_PATHS_MAX))),
  leaveOut: Schema.optional(
    Schema.Array(RelativePath).check(Schema.isMaxLength(SANDBOX_PATHS_MAX)),
  ),
  ...SandboxRequest.fields,
});
export type SandboxSubmitInput = typeof SandboxSubmitInput.Type;

export const SandboxFile = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  bytes: NonNegativeInt,
  sha256: Schema.String,
});
export type SandboxFile = typeof SandboxFile.Type;

export const SandboxPreview = Schema.Struct({
  state: LiteralOr(["waiting", "open", "closed", "expired"], "closed"),
  port: PositiveInt,
  expiresAt: Schema.NullOr(IsoDateTime),
});
export type SandboxPreview = typeof SandboxPreview.Type;

export const SandboxSource = Schema.Struct({
  baseCommit: Schema.String,
  digest: Schema.String,
  edited: Schema.Boolean,
  fileCount: NonNegativeInt,
  newFiles: Schema.Array(Schema.String),
  leftOut: Schema.Array(Schema.String),
});
export type SandboxSource = typeof SandboxSource.Type;

export const SandboxJob = Schema.Struct({
  id: SandboxJobId,
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  title: Schema.String,
  command: Schema.String,
  state: SandboxJobState,
  /** Asked for, but not confirmed. A job that ended first keeps its real result. */
  cancelRequested: Schema.Boolean,
  /** Whether the last look at CCloud worked. A job keeps its last known state meanwhile. */
  reachable: Schema.Boolean,
  queuePosition: Schema.NullOr(NonNegativeInt),
  exitCode: Schema.NullOr(Schema.Int),
  /** Why it has not started or has no result, in plain words. */
  reason: Schema.NullOr(Schema.String),
  cleanup: SandboxCleanup,
  template: Schema.String,
  limits: SandboxLimits,
  network: Schema.Array(Schema.String),
  source: SandboxSource,
  files: Schema.Array(SandboxFile),
  /** Outputs it was asked for that were missing or not kept. */
  missingFiles: Schema.Array(Schema.String),
  preview: Schema.NullOr(SandboxPreview),
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type SandboxJob = typeof SandboxJob.Type;

export const SandboxJobsSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type SandboxJobsSubscribeInput = typeof SandboxJobsSubscribeInput.Type;
export const SandboxJobList = Schema.Struct({ jobs: Schema.Array(SandboxJob) });
export type SandboxJobList = typeof SandboxJobList.Type;

export const SandboxJobInput = Schema.Struct({ id: SandboxJobId });
export type SandboxJobInput = typeof SandboxJobInput.Type;

export const SandboxLogInput = Schema.Struct({
  id: SandboxJobId,
  /** Bytes already read. Negative reads that many bytes from the end. */
  offset: Schema.optional(Schema.Int),
  maxBytes: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(SANDBOX_LOG_PAGE_MAX_BYTES)),
  ),
});
export type SandboxLogInput = typeof SandboxLogInput.Type;

export const SandboxLogPage = Schema.Struct({
  text: Schema.String,
  /** Where this page starts, and where the next one does. */
  offset: NonNegativeInt,
  nextOffset: NonNegativeInt,
  /** The job wrote more than CCloud keeps, so the log has a gap or no end. */
  cut: Schema.Boolean,
  /** Nothing more will come. */
  ended: Schema.Boolean,
});
export type SandboxLogPage = typeof SandboxLogPage.Type;

export const SandboxFileInput = Schema.Struct({ id: SandboxJobId, path: Schema.String });
export type SandboxFileInput = typeof SandboxFileInput.Type;

/** An address on the machine that runs this server, opened like any dev server there. */
export const SandboxOpenedPreview = Schema.Struct({ url: Schema.String });
export type SandboxOpenedPreview = typeof SandboxOpenedPreview.Type;

export const SandboxOpenedFile = Schema.Struct({ path: Schema.String });
export type SandboxOpenedFile = typeof SandboxOpenedFile.Type;

export const SandboxJobsErrorReason = LiteralOr(
  [
    "not-configured",
    "not-found",
    "source",
    "needs-approval",
    "over-budget",
    "refused",
    "conflict",
    "unreachable",
    "gone",
    "storage",
  ],
  "refused",
);
export type SandboxJobsErrorReason = typeof SandboxJobsErrorReason.Type;

export class SandboxJobsError extends Schema.TaggedError<SandboxJobsError>()("SandboxJobsError", {
  reason: SandboxJobsErrorReason,
  message: Schema.String,
  jobId: Schema.optional(SandboxJobId),
  cause: Schema.optional(Schema.Defect()),
}) {}

const FINAL_STATES: ReadonlySet<SandboxJobState> = new Set<SandboxJobState>([
  "passed",
  "failed",
  "timed-out",
  "out-of-memory",
  "out-of-disk",
  "cancelled",
  "not-started",
  "no-result",
  "unknown",
]);

export const isFinalSandboxState = (state: SandboxJobState) => FINAL_STATES.has(state);
