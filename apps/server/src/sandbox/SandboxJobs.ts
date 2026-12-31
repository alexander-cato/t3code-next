import * as NodeUtil from "node:util";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isFinalSandboxState,
  SANDBOX_JOBS_LISTED,
  SANDBOX_LOG_PAGE_MAX_BYTES,
  SANDBOX_OUTPUTS_MAX,
  SANDBOX_PATHS_MAX,
  type SandboxFileInput,
  SandboxJob,
  SandboxJobId,
  type SandboxJobList,
  SandboxJobsError,
  type SandboxJobState,
  type SandboxJobSummary,
  type SandboxLimits,
  type SandboxLogInput,
  type SandboxLogPage,
  type SandboxOpenedPreview,
  type SandboxSubmitInput,
} from "@t3tools/contracts/sandboxJobs";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as SandboxApi from "./SandboxApi.ts";
import * as SandboxPreviews from "./SandboxPreviews.ts";
import * as SandboxConnections from "./SandboxConnections.ts";
import * as SandboxSource from "./SandboxSource.ts";

/** CCloud keeps a finished job for 7 days; after that, asking again cannot find a result. */
const GIVE_UP_AFTER = Duration.days(8);
/** How long a job is offered to CCloud. After that its files are too old to start on. */
const SUBMIT_FOR = Duration.hours(24);
const KEEP_RECORDS = Duration.days(30);
const BUDGET_WINDOW = Duration.hours(24);
const POLL = Duration.seconds(2);
const POLL_LATER = Duration.seconds(10);
const POLL_LATER_AFTER = Duration.minutes(5);
/** Clean-up can need a person at CCloud, and nobody waits for it here. */
const CLOSE_OUT_AT_MOST = Duration.minutes(15);
/** A submit whose connection dropped can still be accepted once CCloud has checked its files. */
const LATE_ACCEPT = Duration.minutes(1);
const POLL_UNREACHABLE = Duration.seconds(60);
/** One upload request, which is also how much of the checkout is in memory at once. */
const UPLOAD_BYTES = 32 * 1024 * 1024;
/** How soon a restored chat gets the result that waited for it. */
const ARCHIVED_POLL = Duration.minutes(1);
/** Rounds of the same files before CCloud counts as not keeping them. */
const UPLOAD_ROUNDS = 3;
const LOG_POLL = Duration.seconds(1);

const storageBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

const Submission = Schema.Struct({
  topLevel: Schema.String,
  key: Schema.String,
  command: Schema.String,
  dir: Schema.String,
  template: Schema.String,
  image: Schema.NullOr(Schema.String),
  limits: SandboxJob.fields.limits,
  outputs: Schema.Array(Schema.String),
  previewPort: Schema.NullOr(Schema.Number),
  install: Schema.Boolean,
  baseCommit: Schema.String,
  edited: Schema.Boolean,
  newFiles: Schema.Array(Schema.String),
  leftOut: Schema.Array(Schema.String),
  leftOutNew: Schema.Array(Schema.String),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.Literals(["100644", "100755", "120000"]),
      size: Schema.Number,
      sha256: Schema.String,
      oid: Schema.String,
      loose: Schema.optional(Schema.Boolean),
    }),
  ),
});
type Submission = typeof Submission.Type;
const SubmissionJson = Schema.fromJsonString(Submission);
const JobJson = Schema.fromJsonString(SandboxJob);
const decodeSubmission = Schema.decodeEffect(SubmissionJson);
const encodeSubmission = Schema.encodeEffect(SubmissionJson);
const decodeJob = Schema.decodeEffect(JobJson);
const encodeJob = Schema.encodeEffect(JobJson);

interface Row {
  readonly projectId: ProjectId;
  readonly jobJson: string;
  readonly submissionJson: string | null;
  readonly submitAttempted: number;
  readonly completionEvent: string | null;
  readonly delivered: number;
  readonly createdAt: string;
}

/** The record of a job must land, or its chat never hears of it. Ends with the service's scope. */
const untilStored = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  // oxlint-disable-next-line t3code/no-unbounded-retry -- a job is followed until its chat has the result; waits out a lock or a full disk, and only shutdown ends it
  Effect.retry(effect, storageBackoff);

/** One thing a job wants beyond what may run without asking, as the approval card shows it. */
export interface SandboxAsk {
  readonly field: string;
  readonly value: string;
}

export interface SandboxPlan {
  readonly template: string;
  readonly limits: SandboxLimits;
  /** Empty when the job may run without asking. */
  readonly asks: ReadonlyArray<SandboxAsk>;
}

/**
 * Commands run in CCloud sandboxes for a chat. Each job is saved before it is submitted and
 * followed until its chat has the result, across restarts. Only CCloud's own word makes a job
 * passed or failed.
 */
export class SandboxJobs extends Context.Service<
  SandboxJobs,
  {
    /** What the job would use and what of it needs the user's approval. Starts nothing. */
    readonly plan: (input: SandboxSubmitInput) => Effect.Effect<SandboxPlan, SandboxJobsError>;
    /** Returns once the job is saved. The same `requestId` and input in a chat return the same job. */
    readonly submit: (
      input: SandboxSubmitInput,
      options?: { readonly approved?: boolean },
    ) => Effect.Effect<SandboxJob, SandboxJobsError>;
    readonly get: (id: SandboxJobId) => Effect.Effect<SandboxJob, SandboxJobsError>;
    readonly list: (threadId: ThreadId) => Effect.Effect<SandboxJobList, SandboxJobsError>;
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<SandboxJobList, SandboxJobsError>;
    /** One job with its files, again each time it changes. */
    readonly follow: (id: SandboxJobId) => Stream.Stream<SandboxJob, SandboxJobsError>;
    /** Asks CCloud to stop it. A job that already ended keeps its result. */
    readonly cancel: (id: SandboxJobId) => Effect.Effect<SandboxJob, SandboxJobsError>;
    readonly log: (input: SandboxLogInput) => Effect.Effect<SandboxLogPage, SandboxJobsError>;
    /** Pages from `offset` on, until the job's log ends. */
    readonly followLog: (input: SandboxLogInput) => Stream.Stream<SandboxLogPage, SandboxJobsError>;
    /** Signs in to the preview and serves it on this machine while the job's preview is open. */
    readonly openPreview: (
      id: SandboxJobId,
    ) => Effect.Effect<SandboxOpenedPreview, SandboxJobsError>;
    /** Copies a job's file here, checked against its hash, and returns where it is. */
    readonly openFile: (
      input: SandboxFileInput,
    ) => Effect.Effect<{ readonly path: string }, SandboxJobsError>;
    readonly closePreview: (id: SandboxJobId) => Effect.Effect<SandboxJob, SandboxJobsError>;
  }
>()("t3/sandbox/SandboxJobs") {}

const storageError = (cause: unknown) =>
  new SandboxJobsError({ reason: "storage", message: "The job record could not be used.", cause });

const apiError = (jobId?: SandboxJobId) => (error: SandboxApi.SandboxApiError) =>
  new SandboxJobsError({
    reason:
      error.reason === "unreachable" || error.reason === "gone" || error.reason === "conflict"
        ? error.reason
        : error.reason === "unknown-job"
          ? "not-found"
          : "refused",
    message: error.message,
    ...(jobId === undefined ? {} : { jobId }),
    cause: error,
  });

/** An answer that settles the submission. Anything else is retried, and never read as a result. */
const refusesSubmission = (error: SandboxApi.SandboxApiError) =>
  error.reason === "needs-approval" ||
  error.reason === "over-budget" ||
  error.reason === "not-possible" ||
  error.reason === "unauthorized";

/**
 * For a look at a job an earlier attempt may have started. Only CCloud's word that it does not
 * know the job settles that; a refusal, as for a changed token, says nothing about it.
 */
const inconclusive = <A>(look: Effect.Effect<A, SandboxApi.SandboxApiError>) =>
  Effect.mapError(look, (error) =>
    refusesSubmission(error)
      ? new SandboxApi.SandboxApiError({
          reason: "invalid-reply",
          message: error.message,
          cause: error,
        })
      : error,
  );

export const sandboxJobSummary = (job: SandboxJob): SandboxJobSummary => ({
  id: job.id,
  title: job.title,
  state: job.state,
  cancelRequested: job.cancelRequested,
  reachable: job.reachable,
  exitCode: job.exitCode,
  reason: job.reason,
  cleanup: job.cleanup,
  previewOpen: job.preview?.state === "open",
  fileCount: job.files.length,
  createdAt: job.createdAt,
  startedAt: job.startedAt,
  endedAt: job.endedAt,
});

const OUTCOMES: Partial<Record<SandboxJobState, "completed" | "failed" | "cancelled">> = {
  passed: "completed",
  failed: "failed",
  "timed-out": "failed",
  "out-of-memory": "failed",
  "out-of-disk": "failed",
  cancelled: "cancelled",
};

const ENDINGS: Partial<Record<SandboxJobState, string>> = {
  passed: "passed",
  failed: "failed",
  "timed-out": "stopped at its time limit",
  "out-of-memory": "ran out of memory",
  "out-of-disk": "ran out of disk space",
  cancelled: "was cancelled",
  "not-started": "was not started",
  "no-result": "ended without a provable result, which is neither a pass nor a failure",
};

/** The one message a chat gets. The job's own output stays out: it is untrusted text. */
const completionText = (job: SandboxJob) => {
  const ending =
    ENDINGS[job.state] ?? "has an unknown outcome, which is neither a pass nor a failure";
  return [
    `CCloud job "${job.title}" ${ending}${job.exitCode === null ? "" : ` (exit ${job.exitCode})`}.`,
    job.reason ?? "",
    job.files.length === 0 ? "" : `It returned ${job.files.length} file(s).`,
    job.cleanup === "unconfirmed" ? "CCloud could not confirm that its container is gone." : "",
    `Read it with sandbox_read, id ${job.id}.`,
  ]
    .filter((part) => part !== "")
    .join(" ");
};

/** Terminal codes would let a job draw over whatever shows its log. */
const plainText = (text: string) =>
  NodeUtil.stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\0-\x08\x0b-\x1f\x7f]/g, "");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const connections = yield* SandboxConnections.SandboxConnections;
  const sources = yield* SandboxSource.SandboxSource;
  const api = yield* SandboxApi.SandboxApi;
  const previews = yield* SandboxPreviews.SandboxPreviews;
  const filesDir = path.join((yield* ServerConfig.ServerConfig).stateDir, "sandbox-files");
  const lastChange = yield* SubscriptionRef.make<Pick<SandboxJob, "id" | "threadId"> | undefined>(
    undefined,
  );
  const changed = ({ id, threadId }: SandboxJob) =>
    SubscriptionRef.set(lastChange, { id, threadId });
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const ago = (duration: Duration.Duration) =>
    Effect.map(DateTime.now, (now) => DateTime.formatIso(DateTime.subtractDuration(now, duration)));
  const past = (iso: string, duration: Duration.Duration) =>
    Effect.map(ago(duration), (limit) => iso < limit);
  // Jobs are followed for as long as this service lives, not for as long as their caller does.
  const follows = yield* Scope.Scope;

  const columns = sql.literal(`
    project_id AS "projectId", job_json AS "jobJson", submission_json AS "submissionJson",
    submit_attempted AS "submitAttempted", completion_event AS "completionEvent",
    delivered AS "delivered", created_at AS "createdAt"`);

  const find = Effect.fnUntraced(function* (id: SandboxJobId) {
    const [row] = yield* sql<Row>`SELECT ${columns} FROM sandbox_jobs WHERE job_id = ${id}`.pipe(
      Effect.mapError(storageError),
    );
    if (row === undefined) {
      return yield* new SandboxJobsError({
        reason: "not-found",
        message: "This CCloud job is not on this machine.",
        jobId: id,
      });
    }
    return { row, job: yield* decodeJob(row.jobJson).pipe(Effect.mapError(storageError)) };
  });

  const get: SandboxJobs["Service"]["get"] = Effect.fn("SandboxJobs.get")((id) =>
    Effect.map(find(id), ({ job }) => job),
  );

  const requestHash = ({ threadId: _threadId, title: _title, ...input }: SandboxSubmitInput) =>
    digester.digestHex(
      Digest.sha256,
      new TextEncoder().encode(
        JSON.stringify(
          Object.entries(input)
            .filter(([, value]) => value !== undefined)
            .toSorted(([left], [right]) => (left < right ? -1 : 1)),
        ),
      ),
    );

  const findRequest = Effect.fnUntraced(function* (input: SandboxSubmitInput) {
    const [row] = yield* sql<{ readonly jobJson: string; readonly requestHash: string }>`
      SELECT job_json AS "jobJson", request_hash AS "requestHash" FROM sandbox_jobs
      WHERE thread_id = ${input.threadId} AND request_id = ${input.requestId}
    `.pipe(Effect.mapError(storageError));
    if (row === undefined) return undefined;
    const job = yield* decodeJob(row.jobJson).pipe(Effect.mapError(storageError));
    if (row.requestHash !== (yield* requestHash(input).pipe(Effect.mapError(storageError)))) {
      return yield* new SandboxJobsError({
        reason: "conflict",
        message: `The requestId "${input.requestId}" already belongs to a job with other input. Use a new one.`,
        jobId: job.id,
      });
    }
    return job;
  });

  /** A final state is written once: later news may only fill in clean-up and the preview. */
  const update = Effect.fnUntraced(function* (
    id: SandboxJobId,
    change: (job: SandboxJob) => Partial<SandboxJob>,
    completionEvent?: string | null,
  ) {
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const { job } = yield* find(id);
          const changes = change(job);
          const kept = isFinalSandboxState(job.state)
            ? {
                cleanup: changes.cleanup ?? job.cleanup,
                preview: changes.preview === undefined ? job.preview : changes.preview,
              }
            : changes;
          const merged = { ...job, ...kept };
          if (Equal.equals(merged, job) && completionEvent == null) return { job, wrote: false };
          const updated: SandboxJob = { ...merged, updatedAt: yield* nowIso };
          const json = yield* encodeJob(updated);
          yield* sql`UPDATE sandbox_jobs SET job_json = ${json} WHERE job_id = ${id}`;
          if (completionEvent != null) {
            yield* sql`UPDATE sandbox_jobs SET completion_event = ${completionEvent} WHERE job_id = ${id}`;
          }
          return { job: updated, wrote: true };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "SandboxJobsError" ? error : storageError(error),
        ),
      );
    if (next.wrote) yield* changed(next.job);
    return next.job;
  });

  const list: SandboxJobs["Service"]["list"] = Effect.fn("SandboxJobs.list")(function* (threadId) {
    const rows = yield* sql<{ readonly jobJson: string }>`
      SELECT job_json AS "jobJson" FROM sandbox_jobs WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, rowid DESC LIMIT ${SANDBOX_JOBS_LISTED}
    `;
    return {
      jobs: yield* Effect.forEach(rows, ({ jobJson }) =>
        Effect.map(decodeJob(jobJson), sandboxJobSummary),
      ),
    };
  }, Effect.mapError(storageError));

  /** Reads now and after each change that matters to the reader; the others cost it nothing. */
  const watching = <A, E>(
    matters: (change: Pick<SandboxJob, "id" | "threadId">) => boolean,
    look: Effect.Effect<A, E>,
  ) =>
    SubscriptionRef.changes(lastChange).pipe(
      Stream.zipWithIndex,
      Stream.filter(([change, index]) => index === 0 || (change !== undefined && matters(change))),
      Stream.mapEffect(() => look),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const subscribe: SandboxJobs["Service"]["subscribe"] = (threadId) =>
    watching((change) => change.threadId === threadId, list(threadId));
  const follow: SandboxJobs["Service"]["follow"] = (id) =>
    watching((change) => change.id === id, get(id));

  const notConfigured = new SandboxJobsError({
    reason: "not-configured",
    message:
      "CCloud sandboxes are not set up for this project on this machine. Tell the user. Do not run the work on this machine instead.",
  });

  const connectionFor = Effect.fnUntraced(function* (projectId: ProjectId) {
    const found = yield* connections
      .forProject(projectId)
      .pipe(
        Effect.mapError(
          (cause) =>
            new SandboxJobsError({ reason: "not-configured", message: cause.message, cause }),
        ),
      );
    return Option.isNone(found) ? yield* notConfigured : found.value;
  });

  /** Counts what was asked for, not what was used, so a burst cannot slip in before it ends. */
  const fitsBudget = Effect.fnUntraced(function* (
    projectId: ProjectId,
    runMinutes: number,
    automaticMinutesPerDay: number,
  ) {
    const [spent] = yield* sql<{ readonly minutes: number }>`
      SELECT COALESCE(SUM(automatic_minutes), 0) AS "minutes" FROM sandbox_jobs
      WHERE project_id = ${projectId} AND created_at > ${yield* ago(BUDGET_WINDOW)}
    `;
    return (spent?.minutes ?? 0) + runMinutes <= automaticMinutesPerDay;
  });

  /** Everything a job needs that does not touch the checkout. */
  const resolve = Effect.fnUntraced(function* (input: SandboxSubmitInput) {
    const thread = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(storageError));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new SandboxJobsError({
        reason: "not-found",
        message: "The chat was not found.",
      });
    }
    const project = yield* projects
      .get(thread.projectId)
      .pipe(Effect.mapError(storageError), Effect.map(Option.getOrUndefined));
    if (project === undefined) return yield* notConfigured;
    const cwd = thread.worktreePath ?? project.workspaceRoot;
    const { connection, automaticMinutesPerDay } = yield* connectionFor(project.projectId);
    const repository = yield* projectFiles
      .load(cwd)
      .pipe(Effect.mapError(storageError), Effect.map(Option.getOrUndefined));
    const outputs = new Set([...(repository?.sandbox?.outputs ?? []), ...(input.outputs ?? [])]);
    const leaveOut = new Set([...(repository?.sandbox?.leaveOut ?? []), ...(input.leaveOut ?? [])]);
    if (outputs.size > SANDBOX_OUTPUTS_MAX || leaveOut.size > SANDBOX_PATHS_MAX) {
      return yield* new SandboxJobsError({
        reason: "refused",
        message: `Together with those in t3.json, a job can name at most ${SANDBOX_OUTPUTS_MAX} outputs and ${SANDBOX_PATHS_MAX} paths to leave out. Name folders instead. Nothing was saved or sent.`,
      });
    }
    // Before anything is saved, sent or shown for approval. The message must not repeat the value.
    const words = [input.command, input.title ?? "", ...outputs];
    if (words.some(SandboxSource.holdsSecret)) {
      return yield* new SandboxJobsError({
        reason: "refused",
        message:
          "The command, title or an output pattern holds what looks like a key or token. Nothing was saved or sent. Run a command that needs no secret.",
      });
    }
    const { templates, maximum, scanAllow } = yield* api
      .project(connection)
      .pipe(Effect.mapError(apiError()));
    const name =
      input.template ??
      repository?.sandbox?.template ??
      (templates.length === 1 ? templates[0]?.name : undefined);
    const template = templates.find((candidate) => candidate.name === name);
    if (template === undefined) {
      return yield* new SandboxJobsError({
        reason: "refused",
        message: `${name === undefined ? "Name the template to use." : `CCloud has no template "${name}" for this project.`} It offers: ${templates.map((offered) => offered.name).join(", ") || "none"}.`,
      });
    }

    const limits: SandboxLimits = {
      cpus: input.cpus ?? template.limits.cpus,
      memoryMiB: input.memoryMiB ?? template.limits.memoryMiB,
      diskMiB: input.diskMiB ?? template.limits.diskMiB,
      runMinutes: input.runMinutes ?? template.limits.runMinutes,
    };
    const names = ["cpus", "memoryMiB", "diskMiB", "runMinutes"] as const;
    const impossible = names.filter((limit) => limits[limit] > maximum[limit]);
    if (impossible.length > 0) {
      return yield* new SandboxJobsError({
        reason: "refused",
        message: `Over what CCloud allows here: ${impossible.map((limit) => `${limit} is at most ${maximum[limit]}`).join(", ")}.`,
      });
    }

    const asks: SandboxAsk[] = names
      .filter((limit) => limits[limit] > template.limits[limit])
      .map((field) => ({ field, value: `${limits[field]} (normally ${template.limits[field]})` }));
    if (input.image !== undefined) asks.push({ field: "image", value: input.image });

    const fits = yield* fitsBudget(
      project.projectId,
      limits.runMinutes,
      automaticMinutesPerDay,
    ).pipe(Effect.mapError(storageError));
    if (!fits) {
      asks.push({
        field: "runMinutes",
        // Never the minutes used so far: they change while the user reads this.
        value: `${limits.runMinutes}, over the ${automaticMinutesPerDay} a day that need no permission`,
      });
    }
    return {
      project,
      cwd,
      repository,
      scanAllow,
      template,
      limits,
      asks,
      automaticMinutesPerDay,
    };
  });

  const plan: SandboxJobs["Service"]["plan"] = Effect.fn("SandboxJobs.plan")(function* (input) {
    const existing = yield* findRequest(input);
    if (existing !== undefined) {
      return { template: existing.template, limits: existing.limits, asks: [] };
    }
    const { template, limits, asks } = yield* resolve(input);
    return { template: template.name, limits, asks };
  });

  const submit: SandboxJobs["Service"]["submit"] = Effect.fn("SandboxJobs.submit")(
    function* (input, options) {
      const existing = yield* findRequest(input);
      if (existing !== undefined) return existing;
      const resolved = yield* resolve(input);
      if (resolved.asks.length > 0 && options?.approved !== true) {
        return yield* new SandboxJobsError({
          reason: "needs-approval",
          message: `This job needs the user's approval: ${resolved.asks.map(({ field, value }) => `${field} ${value}`).join("; ")}.`,
        });
      }

      const id = SandboxJobId.make(`sandbox-${yield* random.uuidV4().pipe(Effect.orDie)}`);
      const frozen = yield* sources
        .freeze({
          cwd: resolved.cwd,
          id,
          include: input.include ?? [],
          leaveOut: [...(resolved.repository?.sandbox?.leaveOut ?? []), ...(input.leaveOut ?? [])],
          history: input.history ?? resolved.repository?.sandbox?.history,
          allow: new Set(resolved.scanAllow),
        })
        .pipe(
          Effect.mapError(
            (cause) => new SandboxJobsError({ reason: "source", message: cause.message, cause }),
          ),
        );
      const digest = api.digest(frozen.files);
      const leftOut = [...frozen.leftOut, ...frozen.leftOutNew];
      const hash = yield* requestHash(input).pipe(Effect.mapError(storageError));
      const now = yield* nowIso;
      const job: SandboxJob = {
        id,
        threadId: input.threadId,
        projectId: resolved.project.projectId,
        title: input.title ?? input.command.split("\n")[0]!.slice(0, 80),
        command: input.command,
        state: "saving",
        cancelRequested: false,
        reachable: true,
        queuePosition: null,
        exitCode: null,
        reason: null,
        cleanup: "pending",
        template: resolved.template.name,
        limits: resolved.limits,
        source: {
          baseCommit: frozen.baseCommit,
          digest,
          edited: frozen.edited,
          fileCount: frozen.fileCount,
          newFiles: frozen.newFiles.slice(0, SANDBOX_PATHS_MAX),
          newFileCount: frozen.newFiles.length,
          leftOut: leftOut.slice(0, SANDBOX_PATHS_MAX),
          leftOutCount: leftOut.length,
        },
        files: [],
        missingFiles: [],
        missingFileCount: 0,
        preview: null,
        createdAt: now,
        startedAt: null,
        endedAt: null,
        updatedAt: now,
      };
      const submission: Submission = {
        topLevel: frozen.topLevel,
        key: id,
        command: input.command,
        dir: frozen.dir,
        template: resolved.template.name,
        image: input.image ?? null,
        limits: resolved.limits,
        outputs: [
          ...new Set(
            [...(resolved.repository?.sandbox?.outputs ?? []), ...(input.outputs ?? [])].map(
              (output) =>
                `${frozen.dir === "." ? "" : `${frozen.dir}/`}${output.replace(/^(\.\/)+/, "")}`,
            ),
          ),
        ],
        previewPort: input.previewPort ?? null,
        install: input.install ?? true,
        baseCommit: frozen.baseCommit,
        edited: frozen.edited,
        newFiles: frozen.newFiles,
        leftOut: frozen.leftOut,
        leftOutNew: frozen.leftOutNew,
        files: frozen.files,
      };
      const saved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Two calls can freeze at once; the first one saved is the job for both.
            const raced = yield* findRequest(input);
            if (raced !== undefined) return raced;
            // So can two that each fit the day's minutes, but not together.
            if (
              options?.approved !== true &&
              !(yield* fitsBudget(
                resolved.project.projectId,
                resolved.limits.runMinutes,
                resolved.automaticMinutesPerDay,
              ))
            ) {
              return yield* new SandboxJobsError({
                reason: "needs-approval",
                message:
                  "Other jobs just used the minutes that need no permission. Submit this one again to ask the user.",
              });
            }
            yield* sql`
              INSERT INTO sandbox_jobs (
                job_id, thread_id, project_id, request_id, request_hash, job_json, submission_json,
                automatic_minutes, created_at
              ) VALUES (
                ${id}, ${input.threadId}, ${resolved.project.projectId}, ${input.requestId},
                ${hash}, ${yield* encodeJob(job)}, ${yield* encodeSubmission(submission)},
                ${options?.approved === true ? 0 : resolved.limits.runMinutes}, ${now}
              )`;
            return job;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SandboxJobsError" ? error : storageError(error),
          ),
        );
      if (saved.id === id) {
        yield* changed(saved);
        yield* start(id);
      }
      return saved;
    },
  );

  const finish = (id: SandboxJobId, state: SandboxJobState, reason: string | null) =>
    Effect.flatMap(nowIso, (endedAt) =>
      update(id, () => ({ state, reason, endedAt, queuePosition: null })),
    );

  const applyRemote = (id: SandboxJobId, remote: SandboxApi.RemoteSandboxJob) =>
    update(
      id,
      (job) => {
        // CCloud checks the files before it runs them. A result for others is not this job's.
        const mismatch = remote.digest !== job.source.digest;
        return {
          reachable: true,
          state: mismatch ? "no-result" : remote.state,
          reason: mismatch
            ? "CCloud reported different files than the ones sent, so its result was not used."
            : remote.reason,
          queuePosition: remote.queuePosition,
          exitCode: mismatch ? null : remote.exitCode,
          cleanup: remote.cleanup,
          limits: remote.limits,
          files: mismatch ? [] : remote.files,
          missingFiles: remote.missingFiles,
          missingFileCount: remote.missingFileCount,
          preview: remote.preview,
          startedAt: remote.startedAt,
          endedAt: remote.endedAt,
        };
      },
      remote.completionEvent,
    );

  /** Sends the frozen job until CCloud holds all of it. Safe to repeat from any point. */
  const send = Effect.fn("SandboxJobs.send")(function* (
    connection: SandboxApi.SandboxConnection,
    submission: Submission,
  ) {
    const { topLevel, ...wire } = submission;
    const request = {
      ...wire,
      files: submission.files.map(({ oid: _oid, loose: _loose, ...file }) => file),
    };
    const byHash = new Map(submission.files.map((file) => [file.sha256, file]));
    let before: ReadonlySet<string> | undefined;
    let rounds = 0;
    while (true) {
      const answer = yield* api.submit(connection, request);
      if (answer.job !== null) return answer.job;
      const missing = new Set(answer.missing);
      const files = [...missing].flatMap((sha256) => byHash.get(sha256) ?? []);
      rounds = Equal.equals(missing, before) ? rounds + 1 : 1;
      // This answer also says that no job was made, so ending here loses none.
      if (missing.size === 0 || files.length < missing.size || rounds > UPLOAD_ROUNDS) {
        return yield* new SandboxApi.SandboxApiError({
          reason: "not-possible",
          message: "CCloud did not keep the files of this job, so nothing has run.",
        });
      }
      before = missing;
      let batch: Array<(typeof files)[number]> = [];
      let bytes = 0;
      const flush = Effect.suspend(() =>
        sources
          .read(topLevel, batch)
          .pipe(Effect.flatMap((contents) => api.upload(connection, contents))),
      );
      for (const file of files) {
        if (batch.length > 0 && bytes + file.size > UPLOAD_BYTES) {
          yield* flush;
          batch = [];
          bytes = 0;
        }
        batch.push(file);
        bytes += file.size;
      }
      yield* flush;
    }
  });

  const submitOnce = Effect.fnUntraced(function* (
    id: SandboxJobId,
    row: Row,
    connection: SandboxApi.SandboxConnection,
    cancelRequested: boolean,
  ) {
    if (cancelRequested) {
      if (row.submitAttempted === 0) return yield* finish(id, "cancelled", null);
      // An earlier attempt may have reached CCloud before its reply was lost.
      const ask = api.cancel(connection, id).pipe(
        inconclusive,
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason === "unknown-job",
          () => Effect.succeed(false),
        ),
      );
      const asked = (yield* ask) || (yield* Effect.delay(ask, LATE_ACCEPT));
      if (!asked) return yield* finish(id, "cancelled", null);
      return yield* applyRemote(id, yield* inconclusive(api.status(connection, id)));
    }
    if (row.submissionJson === null) {
      return yield* finish(
        id,
        "unknown",
        "The saved request is missing, so this job is unconfirmed.",
      );
    }
    const submission = yield* decodeSubmission(row.submissionJson).pipe(
      Effect.mapError(storageError),
    );
    // An earlier attempt may have been accepted before its reply was lost.
    const known =
      row.submitAttempted === 0
        ? null
        : yield* api.status(connection, id).pipe(
            inconclusive,
            Effect.catchIf(
              (error) => error.reason === "unknown-job",
              () => Effect.succeed(null),
            ),
          );
    yield* sql`UPDATE sandbox_jobs SET submit_attempted = 1 WHERE job_id = ${id}`.pipe(
      Effect.mapError(storageError),
    );
    const accepted = known ?? (yield* send(connection, submission));
    const job = yield* applyRemote(id, accepted);
    yield* sql`UPDATE sandbox_jobs SET submission_json = NULL WHERE job_id = ${id}`.pipe(
      Effect.mapError(storageError),
    );
    return job;
  });

  /** One look at CCloud. Trouble reaching it leaves the job as it was. */
  const advance = Effect.fn("SandboxJobs.advance")(function* (id: SandboxJobId) {
    const { row, job } = yield* find(id);
    if (isFinalSandboxState(job.state)) return job;
    const saving = job.state === "saving";
    const late = saving && !job.cancelRequested && (yield* past(row.createdAt, SUBMIT_FOR));
    if (late && row.submitAttempted === 0) {
      return yield* finish(
        id,
        "not-started",
        "CCode could not send this job within 24 hours, for example because it was not running. Nothing was sent.",
      );
    }
    const seen = yield* Effect.gen(function* () {
      const { connection } = yield* connectionFor(row.projectId);
      if (saving && !late) return yield* submitOnce(id, row, connection, job.cancelRequested);
      if (job.cancelRequested) yield* api.cancel(connection, id);
      return yield* applyRemote(id, yield* inconclusive(api.status(connection, id)));
    }).pipe(
      Effect.catchTags({
        SandboxSourceError: (error) => finish(id, "not-started", error.message),
        SandboxApiError: (error) => {
          if (error.reason === "gone") {
            return finish(id, "unknown", "CCloud no longer has a result for this job.");
          }
          if (error.reason === "unknown-job") {
            return saving
              ? finish(id, "not-started", job.reason ?? "CCloud did not get this job in 24 hours.")
              : finish(id, "unknown", "CCloud accepted this job but no longer knows it.");
          }
          if (error.reason === "conflict") {
            return finish(id, "unknown", "CCloud has a different job under this id.");
          }
          if (saving && refusesSubmission(error)) return finish(id, "not-started", error.message);
          // Nothing was stored, but it may be later: say why it waits.
          return update(id, () =>
            error.reason === "busy"
              ? { reachable: true, reason: error.message }
              : { reachable: false },
          );
        },
        SandboxJobsError: (error) =>
          error.reason === "not-configured"
            ? update(id, () => ({ reachable: false }))
            : Effect.fail(error),
      }),
    );
    // Only after that look: this machine may have slept while CCloud had the result.
    return !isFinalSandboxState(seen.state) && (yield* past(row.createdAt, GIVE_UP_AFTER))
      ? yield* finish(id, "unknown", "CCloud no longer has a result for this job.")
      : seen;
  });

  /**
   * The message and the receipt of its fixed command ID commit in one transaction, so a crash at
   * any point either repeats the delivery as a replay or finds it done. CCloud hears of it only
   * afterwards.
   */
  const deliver = Effect.fn("SandboxJobs.deliver")(function* (job: SandboxJob) {
    const thread = yield* threads.getThreadShell(job.threadId);
    if (thread === null || thread.deletedAt !== null) return true;
    if (thread.archivedAt !== null) return false;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:sandbox-job:${job.id}`),
      threadId: job.threadId,
      messageId: MessageId.make(`message:sandbox-job:${job.id}`),
      text: completionText(job),
      notification: {
        source: { kind: "system", sandboxJobId: job.id },
        outcome: OUTCOMES[job.state] ?? "unknown",
        summary: `CCloud job ${ENDINGS[job.state] === undefined ? "has an unknown outcome" : job.state.replaceAll("-", " ")}: ${job.title}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return true;
  });

  /** False while the chat is archived: its message waits until it is restored. */
  const report = Effect.fnUntraced(function* (id: SandboxJobId) {
    const { row, job } = yield* find(id);
    if (row.delivered === 1) return true;
    const settled = yield* deliver(job).pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- the chat is owed this message; anything but a storage error ends it, and so does shutdown
      Effect.retry({
        schedule: storageBackoff,
        while: (error) =>
          error._tag === "OrchestratorProjectionError" ||
          error._tag === "OrchestratorDispatchError",
      }),
      // A recorded refusal never changes; the job itself stays visible in the chat.
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("A sandbox job's message was refused", { jobId: id, cause }).pipe(
              Effect.as(true),
            ),
      ),
    );
    if (settled) yield* sql`UPDATE sandbox_jobs SET delivered = 1 WHERE job_id = ${id}`;
    return settled;
  });

  /**
   * After the chat has the result: waits for CCloud's word on clean-up, then tells it the result
   * was saved. True once nothing is left to do.
   */
  const closeOut = Effect.fn("SandboxJobs.closeOut")(function* (id: SandboxJobId) {
    const { row } = yield* find(id);
    if (row.submitAttempted === 0 || (yield* past(row.createdAt, GIVE_UP_AFTER))) return true;
    return yield* Effect.gen(function* () {
      const { connection } = yield* connectionFor(row.projectId);
      let event = row.completionEvent;
      if (event === null) {
        const remote = yield* api.status(connection, id);
        yield* applyRemote(id, remote);
        event = remote.completionEvent;
      }
      if (event === null) return false;
      yield* api.acknowledge(connection, id, event);
      return true;
    }).pipe(
      Effect.catchTags({
        SandboxApiError: (error) =>
          Effect.succeed(error.reason === "gone" || error.reason === "unknown-job"),
        SandboxJobsError: (error) =>
          error.reason === "not-configured" ? Effect.succeed(false) : Effect.fail(error),
      }),
    );
  });

  const run = Effect.fnUntraced(function* (id: SandboxJobId) {
    const startedAt = yield* DateTime.now;
    let failures = 0;
    while (true) {
      const job = yield* untilStored(advance(id));
      if (job.preview?.state !== "open") yield* previews.close(id);
      if (isFinalSandboxState(job.state)) break;
      failures = job.reachable && job.state !== "saving" ? 0 : failures + 1;
      const waited = DateTime.distance(startedAt, yield* DateTime.now);
      yield* Effect.sleep(
        failures > 0
          ? Duration.min(Duration.times(POLL, 2 ** Math.min(failures, 6)), POLL_UNREACHABLE)
          : Duration.isGreaterThan(waited, POLL_LATER_AFTER)
            ? POLL_LATER
            : POLL,
      );
    }
    yield* previews.close(id);
    while (!(yield* untilStored(report(id)))) yield* Effect.sleep(ARCHIVED_POLL);
    failures = 0;
    while (!(yield* untilStored(closeOut(id)))) {
      failures += 1;
      yield* Effect.sleep(
        Duration.min(Duration.times(POLL, 2 ** Math.min(failures, 9)), CLOSE_OUT_AT_MOST),
      );
    }
    yield* sql`UPDATE sandbox_jobs SET settled = 1, submission_json = NULL WHERE job_id = ${id}`.pipe(
      untilStored,
    );
  });

  const running = new Set<SandboxJobId>();
  function start(id: SandboxJobId) {
    // A job saved while the start-up scan runs is found by it too.
    if (running.has(id)) return Effect.void;
    running.add(id);
    return run(id).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logError("Following a sandbox job stopped; a restart resumes it", {
              jobId: id,
              cause,
            }),
      ),
      Effect.ensuring(Effect.sync(() => running.delete(id))),
      withoutParentSpan,
      Effect.forkIn(follows),
      Effect.asVoid,
    );
  }

  const cancel: SandboxJobs["Service"]["cancel"] = Effect.fn("SandboxJobs.cancel")(function* (id) {
    const { row, job } = yield* find(id);
    if (isFinalSandboxState(job.state)) return job;
    // Saved first: the job's own loop asks again until CCloud has heard it.
    const saved = yield* update(id, () => ({ cancelRequested: true }));
    if (job.state !== "saving") {
      yield* connectionFor(row.projectId).pipe(
        Effect.flatMap(({ connection }) => api.cancel(connection, id)),
        Effect.ignoreCause({ log: true }),
      );
    }
    return saved;
  });

  const readLog = Effect.fnUntraced(function* (
    id: SandboxJobId,
    wanted: number,
    maxBytes = SANDBOX_LOG_PAGE_MAX_BYTES,
  ) {
    const { row, job } = yield* find(id);
    if (job.startedAt === null) {
      const ended = isFinalSandboxState(job.state);
      return { text: "", offset: 0, nextOffset: 0, cut: false, ended } satisfies SandboxLogPage;
    }
    const { connection } = yield* connectionFor(row.projectId);
    return yield* Effect.gen(function* () {
      const offset =
        wanted < 0 ? Math.max(0, (yield* api.status(connection, id)).logBytes + wanted) : wanted;
      const page = yield* api.log(connection, id, offset, maxBytes);
      return { ...page, text: plainText(page.text) };
    }).pipe(Effect.mapError(apiError(id)));
  });

  const log: SandboxJobs["Service"]["log"] = Effect.fn("SandboxJobs.log")(
    ({ id, offset = -SANDBOX_LOG_PAGE_MAX_BYTES, maxBytes }) => readLog(id, offset, maxBytes),
  );

  const followLog: SandboxJobs["Service"]["followLog"] = ({
    id,
    offset = -SANDBOX_LOG_PAGE_MAX_BYTES,
  }) =>
    Stream.unfold({ offset, done: false, first: true }, (state) =>
      state.done
        ? Effect.undefined
        : Effect.gen(function* () {
            let from = state.offset;
            while (true) {
              const page = yield* readLog(id, from).pipe(
                // oxlint-disable-next-line t3code/no-unbounded-retry -- an open log view waits for CCloud to come back; closing the view ends it
                Effect.retry({
                  while: (error) => error.reason === "unreachable",
                  schedule: Schedule.spaced(POLL_LATER),
                }),
              );
              // A tail is only fixed once there is a log to count back from.
              if (page.nextOffset > 0) from = page.nextOffset;
              if (state.first || page.text !== "" || page.cut || page.ended) {
                return [page, { offset: from, done: page.ended, first: false }] as const;
              }
              yield* Effect.sleep(LOG_POLL);
            }
          }),
    );

  const previewClosed = (id: SandboxJobId) =>
    new SandboxJobsError({
      reason: "gone",
      message: "This job's preview is not open.",
      jobId: id,
    });
  const openPreview: SandboxJobs["Service"]["openPreview"] = Effect.fn("SandboxJobs.openPreview")(
    function* (id) {
      const { row, job } = yield* find(id);
      if (job.preview?.state !== "open") {
        return yield* previewClosed(id);
      }
      const { connection } = yield* connectionFor(row.projectId);
      const opened = yield* previews
        .open(id, connection, api.previewAccess(connection, id))
        .pipe(Effect.mapError(apiError(id)));
      // The job can end during the sign-in, after its own loop closed what was open.
      const now = yield* get(id);
      if (now.preview?.state === "open" && !isFinalSandboxState(now.state)) return opened;
      yield* previews.close(id);
      return yield* previewClosed(id);
    },
  );

  const openFile: SandboxJobs["Service"]["openFile"] = Effect.fn("SandboxJobs.openFile")(
    function* ({ id, path: wanted }) {
      const { row, job } = yield* find(id);
      const index = job.files.findIndex((file) => file.path === wanted);
      const file = job.files[index];
      if (file === undefined) {
        return yield* new SandboxJobsError({
          reason: "not-found",
          message: "This job returned no such file.",
          jobId: id,
        });
      }
      // The name comes from the job, so only its last part is used, in a folder of its own.
      const name = path
        .basename(file.path)
        .replace(/[^\w.-]+/g, "_")
        .replace(/^\.+/, "_");
      const folder = path.join(filesDir, id, String(index));
      const target = path.join(folder, name === "" ? "file" : name);
      const matches = Effect.fnUntraced(function* (bytes: Uint8Array) {
        return (
          bytes.length === file.bytes &&
          (yield* digester.digestHex(Digest.sha256, bytes)) === file.sha256
        );
      });
      const have = yield* fileSystem.readFile(target).pipe(Effect.option);
      if (Option.isSome(have) && (yield* matches(have.value).pipe(Effect.mapError(storageError)))) {
        return { path: target };
      }
      const { connection } = yield* connectionFor(row.projectId);
      const bytes = yield* api.file(connection, id, file.id).pipe(Effect.mapError(apiError(id)));
      if (!(yield* matches(bytes).pipe(Effect.mapError(storageError)))) {
        return yield* new SandboxJobsError({
          reason: "refused",
          message: "The file CCloud returned does not match its recorded hash, so it was not kept.",
          jobId: id,
        });
      }
      const partial = `${target}.${yield* random.uuidV4().pipe(Effect.orDie)}.partial`;
      yield* fileSystem
        .makeDirectory(folder, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.andThen(fileSystem.writeFile(partial, bytes, { mode: 0o600 })),
          Effect.andThen(fileSystem.rename(partial, target)),
          Effect.mapError(storageError),
        );
      return { path: target };
    },
  );

  const closePreview: SandboxJobs["Service"]["closePreview"] = Effect.fn(
    "SandboxJobs.closePreview",
  )(function* (id) {
    const { row, job } = yield* find(id);
    if (job.preview === null) return job;
    const { connection } = yield* connectionFor(row.projectId);
    yield* previews.close(id);
    yield* api.closePreview(connection, id).pipe(Effect.mapError(apiError(id)));
    return yield* update(id, (current) => ({
      preview: current.preview === null ? null : { ...current.preview, state: "closed" },
    }));
  });

  yield* forkParked(
    Effect.gen(function* () {
      const old = yield* sql<{ readonly id: string }>`
        SELECT job_id AS "id" FROM sandbox_jobs
        WHERE settled = 1
          AND COALESCE(json_extract(job_json, '$.endedAt'), created_at) < ${yield* ago(KEEP_RECORDS)}`;
      for (const { id } of old) {
        yield* fileSystem.remove(path.join(filesDir, id), { recursive: true, force: true });
        yield* sql`DELETE FROM sandbox_jobs WHERE job_id = ${id}`;
      }
    }).pipe(Effect.ignoreCause({ log: true }), Effect.repeat(Schedule.spaced(Duration.days(1)))),
  );
  yield* forkParked(
    sql<{ readonly id: SandboxJobId }>`
      SELECT job_id AS "id" FROM sandbox_jobs WHERE settled = 0
    `.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Reading the open sandbox jobs failed; retrying", { cause }),
      ),
      untilStored,
      Effect.flatMap((open) => Effect.forEach(open, ({ id }) => start(id), { discard: true })),
      Effect.ignoreCause({ log: true }),
    ),
  );

  return SandboxJobs.of({
    plan,
    submit,
    get,
    list,
    subscribe,
    follow,
    cancel,
    log,
    followLog,
    openPreview,
    openFile,
    closePreview,
  });
});

export const layer = Layer.effect(SandboxJobs, make);
