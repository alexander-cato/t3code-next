import * as Effect from "effect/Effect";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { SandboxJob, SandboxJobId, SandboxJobsError } from "@t3tools/contracts/sandboxJobs";

import * as SandboxJobs from "../../../sandbox/SandboxJobs.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AGENT_PATHS_MAX, SandboxToolkit } from "./tools.ts";

/** Enough of a log's end to see why a check failed. */
const LOG_TAIL_BYTES = 12_000;

const forAgent = (job: SandboxJob) => ({
  ...SandboxJobs.sandboxJobSummary(job),
  command: job.command,
  queuePosition: job.queuePosition,
  limits: job.limits,
  missingFileCount: job.missingFileCount,
  preview: job.preview,
  source: {
    ...job.source,
    newFiles: job.source.newFiles.slice(0, AGENT_PATHS_MAX),
    leftOut: job.source.leftOut.slice(0, AGENT_PATHS_MAX),
  },
  files: job.files.slice(0, AGENT_PATHS_MAX).map(({ path, bytes }) => ({ path, bytes })),
  missingFiles: job.missingFiles.slice(0, AGENT_PATHS_MAX),
});

const toFailure = (error: SandboxJobsError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "storage"
        ? "orchestration_error"
        : error.reason === "needs-approval"
          ? "capability_denied"
          : "invalid_request",
    message: error.message,
  });

const callerThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return (yield* McpInvocationContext.requireThreadScope(scope, "This tool")).thread.threadId;
});

/** A chat reads and stops its own jobs; another chat's hold files it was never given. */
const ownJob = Effect.fnUntraced(function* (id: SandboxJobId) {
  const threadId = yield* callerThread;
  const job = yield* (yield* SandboxJobs.SandboxJobs).get(id).pipe(Effect.mapError(toFailure));
  if (job.threadId !== threadId) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This CCloud job belongs to another chat.",
    });
  }
  return job;
});

export const layer = McpToolAccess.toLayer(SandboxToolkit, {
  sandbox_run: McpToolAccess.actsAsCallerOnceAllowed(
    (input) =>
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        const threadId = yield* callerThread;
        const plan = yield* jobs.plan({ ...input, threadId }).pipe(Effect.mapError(toFailure));
        if (plan.asks.length === 0) return undefined;
        return {
          action: "sandbox-run" as const,
          scopes: [AuthOrchestrationOperateScope],
          values: [
            { field: "command", value: input.command },
            { field: "template", value: plan.template },
            ...plan.asks,
            ...(["include", "leaveOut", "outputs"] as const).flatMap((field) =>
              input[field] === undefined || input[field].length === 0
                ? []
                : [{ field, value: input[field].join(", ") }],
            ),
            ...(input.previewPort === undefined
              ? []
              : [{ field: "previewPort", value: String(input.previewPort) }]),
            ...(input.history === undefined
              ? []
              : [{ field: "history", value: String(input.history) }]),
          ],
          bound: plan.limits,
        };
      }),
    (input, _caller, allowed) =>
      Effect.gen(function* () {
        const jobs = yield* SandboxJobs.SandboxJobs;
        const threadId = yield* callerThread;
        return yield* jobs
          .submit({ ...input, threadId }, { approved: allowed })
          .pipe(Effect.map(SandboxJobs.sandboxJobSummary), Effect.mapError(toFailure));
      }),
  ),
  sandbox_read: McpToolAccess.readsAsCaller(({ id, offset, file }) =>
    Effect.gen(function* () {
      const jobs = yield* SandboxJobs.SandboxJobs;
      if (id === undefined) {
        return yield* jobs.list(yield* callerThread).pipe(Effect.mapError(toFailure));
      }
      const job = yield* ownJob(id);
      if (file !== undefined) {
        const { path } = yield* jobs.openFile({ id, path: file }).pipe(Effect.mapError(toFailure));
        return { job: forAgent(job), path };
      }
      const log = yield* jobs
        .log({ id, offset: offset ?? -LOG_TAIL_BYTES, maxBytes: LOG_TAIL_BYTES })
        .pipe(
          Effect.mapError(toFailure),
          // The state is still worth reading while CCloud cannot be reached.
          Effect.orElseSucceed(() => undefined),
        );
      return { job: forAgent(job), ...(log === undefined ? {} : { log }) };
    }),
  ),
  sandbox_cancel: McpToolAccess.actsAsCaller(({ id }) =>
    Effect.gen(function* () {
      yield* ownJob(id);
      return yield* (yield* SandboxJobs.SandboxJobs)
        .cancel(id)
        .pipe(Effect.map(SandboxJobs.sandboxJobSummary), Effect.mapError(toFailure));
    }),
  ),
});
