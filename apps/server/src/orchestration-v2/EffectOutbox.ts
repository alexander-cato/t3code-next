// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recovery identities require a synchronous SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RunAttemptId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ProviderThread,
  OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";

const monitorBinding = {
  sourceOrdinal: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  providerThreadId: ProviderThreadId,
  providerSessionId: ProviderSessionId,
  nativeThreadId: Schema.String,
  attemptId: Schema.NullOr(RunAttemptId),
  cutoff: Schema.optional(Schema.Number),
  driver: Schema.optional(Schema.String),
  instance: Schema.optional(Schema.String),
  waiting: Schema.optional(Schema.Boolean),
};
const MonitorSource = Schema.Struct({
  ...monitorBinding,
  recoveryCancelledAt: Schema.optional(Schema.Number),
  note: Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
});
export type MonitorSource = typeof MonitorSource.Type;

const MonitorCleanup = Schema.Struct({
  ...monitorBinding,
  digest: Schema.optional(Schema.String),
  workKeys: Schema.Array(Schema.String),
  rosterKeys: Schema.optional(Schema.Array(Schema.String)),
  itemKeys: Schema.optional(Schema.Array(Schema.String)),
});
export type MonitorCleanup = typeof MonitorCleanup.Type;

// The payload is private. A partial or legacy snapshot may protect work but
// cannot prove the entire original set, even if one awaited key still matches.
export function monitorDigest(threadId: ThreadId, runId: RunId, saved: MonitorCleanup) {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        threadId,
        runId,
        saved.providerSessionId,
        saved.providerThreadId,
        saved.nativeThreadId,
        saved.attemptId,
        saved.driver,
        saved.instance,
        saved.waiting,
        saved.cutoff,
        saved.workKeys,
        saved.rosterKeys,
        saved.itemKeys,
        ...(saved.sourceOrdinal === undefined ? [] : [saved.sourceOrdinal]),
      ]),
    )
    .digest("hex");
}

// The verifier must still see this exact unpublished start when the worker
// picks up the successor, even after a process cut between the two commits.
const RestartVerification = Schema.Struct({
  attemptId: RunAttemptId,
  providerThreadId: ProviderThreadId,
  nativeThreadId: Schema.String,
  digest: Schema.String,
});
export type RestartVerification = typeof RestartVerification.Type;

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("native-subagent-message.send"),
    messageId: MessageId,
    parentThreadId: ThreadId,
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    nativeTaskId: Schema.String,
    startedAt: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    policyWaits: Schema.optional(NonNegativeInt),
    sourceRunId: RunId,
    cleanup: Schema.optional(MonitorCleanup),
    monitorSource: Schema.optional(MonitorSource),
    /** Queued runs only a restart paused, including those from earlier restarts of the same turn. */
    unheldQueuedRunIds: Schema.optional(Schema.Array(RunId)),
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
    handoffRunId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.settle-cancelled"),
    runId: RunId,
    attemptId: RunAttemptId,
    startEffectId: Schema.String,
    startAttemptCount: NonNegativeInt,
    startGeneration: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    recoveryAttemptId: Schema.optional(RunAttemptId),
    verification: Schema.optional(RestartVerification),
    claimGeneration: Schema.optional(NonNegativeInt),
    retiredForRecovery: Schema.optional(Schema.Literal(true)),
    policyWaits: Schema.optional(NonNegativeInt),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
    keepDelegatedTasks: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    correction: Schema.optional(Schema.Literal(true)),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
          handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("device.cleanup"),
    settledAt: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "native-subagent-message.send",
  "provider-runtime.continue",
  "provider-turn.settle-cancelled",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
  "thread-title.generate",
  "delegated-tasks.stop",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const EFFECT_LANES = ["control", "turns", "titles", "housekeeping"] as const;
export type EffectLane = (typeof EFFECT_LANES)[number];

// Each lane has its own worker pool, so a wedged provider turn cannot starve a Stop or a cleanup.
const EFFECT_LANE_BY_TYPE: Record<OrchestrationEffectRequestV2["type"], EffectLane> = {
  "provider-turn.interrupt": "control",
  "runtime-request.respond": "control",
  "provider-session.detach": "control",
  "provider-session.apply-model-selection": "control",
  "provider-session.apply-thread-title": "control",
  "delegated-tasks.stop": "control",
  "provider-thread.rollback": "control",
  "provider-turn.start": "turns",
  "provider-turn.settle-cancelled": "turns",
  "provider-turn.restart": "turns",
  "provider-turn.steer": "turns",
  "provider-runtime.continue": "turns",
  "native-subagent-message.send": "turns",
  "thread-title.generate": "titles",
  "checkpoint.capture": "housekeeping",
  "scheduled-tasks.cleanup": "housekeeping",
  "terminal.cleanup": "housekeeping",
  "device.cleanup": "housekeeping",
  "preview.cleanup": "housekeeping",
  "attachment.cleanup": "housekeeping",
  "thread-content.purge": "housekeeping",
};

const EFFECT_TYPES_BY_LANE: Record<
  EffectLane,
  ReadonlyArray<OrchestrationEffectRequestV2["type"]>
> = (() => {
  const grouped: Record<EffectLane, Array<OrchestrationEffectRequestV2["type"]>> = {
    control: [],
    turns: [],
    titles: [],
    housekeeping: [],
  };
  for (const [effectType, lane] of Object.entries(EFFECT_LANE_BY_TYPE) as Array<
    [OrchestrationEffectRequestV2["type"], EffectLane]
  >) {
    grouped[lane].push(effectType);
  }
  return grouped;
})();

export const lanesForEffects = (
  effects: ReadonlyArray<{
    readonly request: { readonly type: OrchestrationEffectRequestV2["type"] };
  }>,
): ReadonlyArray<EffectLane> => {
  const seen = new Set<EffectLane>();
  for (const effect of effects) {
    seen.add(EFFECT_LANE_BY_TYPE[effect.request.type]);
  }
  return Array.from(seen);
};

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

export function checkpointCaptureEffect(
  run: Pick<OrchestrationV2Run, "id" | "threadId">,
  scopeId: CheckpointScopeId,
) {
  return {
    id: `effect:checkpoint.capture:${run.id}`,
    commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
    threadId: run.threadId,
    request: { type: "checkpoint.capture" as const, runId: run.id, scopeId },
  } satisfies PendingOrchestrationEffectV2;
}

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
  /** Only the transaction that finishes roster cleanup may promote its reservation. */
  readonly releaseCleanup?: boolean;
  /** An accepted loss may supersede an old no-op, never an active owner. */
  readonly acceptedLossAttemptId?: RunAttemptId;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface ClaimOptions {
  readonly lane?: EffectLane;
  readonly delegateFilter?: "foreground" | readonly [string, string | null][] | undefined;
}

export interface MonitorBoundary {
  readonly sourceRunId: RunId;
  readonly root: ProviderThreadId | null;
  readonly historyRoots?: ReadonlyArray<ProviderThreadId>;
  readonly executionRoot?: ProviderThreadId;
  readonly ownerRoot: ProviderThreadId | null;
  readonly ordinal: number | null;
  readonly reservedAtMs?: number;
}

export interface EffectOutboxV2Shape {
  readonly listMonitorBoundaries: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<MonitorBoundary>, EffectOutboxError>;
  readonly awaitAvailable: (lane: EffectLane) => Effect.Effect<void>;
  /** Wakes up to `count` idle workers in each given lane (every lane by default). */
  readonly notifyAvailable: (
    lanes?: ReadonlyArray<EffectLane>,
    count?: number,
  ) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly hasPendingStartSettlement: (
    threadId: ThreadId,
    attemptId: RunAttemptId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasPendingRestartContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** With a message id, only the steers that deliver that message. */
  readonly listUnsettledSteerEffectIds: (
    threadId: ThreadId,
    messageId?: MessageId,
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Each message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteers: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, OrchestrationEffectV2>, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
    readonly retireStarts?: boolean;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  /**
   * Resolves once the thread's interrupted turns have been resumed or declined, or a resume is
   * still waiting for its recovery setting to become readable.
   */
  readonly awaitRestartContinuations: (
    threadId: ThreadId,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (
    input: ClaimOptions & {
      readonly workerId: string;
      readonly excludeRestartContinuations?: boolean;
    },
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (
    input?: ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly setResendWaiting: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly waiting: boolean;
  }) => Effect.Effect<void, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly attemptCount?: number;
    readonly claimGeneration?: number;
    readonly workerId: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly reconsiderPolicy: Effect.Effect<void, EffectOutboxError>;
  readonly retry: (input: {
    readonly policyWaits?: number;
    readonly effectId: string;
    readonly attemptCount?: number;
    readonly claimGeneration?: number;
    readonly workerId: string;
    readonly error: string;
    readonly delayMs: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly attemptCount?: number;
    readonly claimGeneration?: number;
    readonly workerId: string;
    readonly error: string;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

/** The request that started a continuation run, whose crash budget and waiting runs carry forward. */
export const previousContinueRequest = (outbox: Pick<EffectOutboxV2Shape, "get">, source?: RunId) =>
  source === undefined
    ? Effect.undefined
    : outbox.get(`effect:restart-continuation:${source}`).pipe(
        Effect.map((row) => {
          const request = Option.getOrUndefined(row)?.request;
          return request?.type === "provider-runtime.continue" ? request : undefined;
        }),
      );

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const decodeRawRequest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeReconstructedRequest = Schema.decodeUnknownEffect(OrchestrationEffectRequestV2);
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export function matchesUnsettledAttempt(
  run: OrchestrationV2Run,
  attempt: OrchestrationV2RunAttempt | undefined,
) {
  return (
    attempt !== undefined &&
    attempt.id === run.activeAttemptId &&
    attempt.runId === run.id &&
    attempt.providerThreadId === run.providerThreadId &&
    attempt.providerInstanceId === run.providerInstanceId &&
    attempt.rootNodeId === run.rootNodeId &&
    attempt.completedAt === null &&
    attempt.providerTurnId === null &&
    (attempt.status === "pending" || attempt.status === "running")
  );
}

// A retired reservation alone cannot prove cancellation. Conflicting owners
// give neither a snapshot nor a click authority to release queued work.
export function cancelledRecoveryStart(
  run: OrchestrationV2Run,
  effects: ReadonlyArray<OrchestrationEffectV2>,
) {
  if (!run.restartContinuationOfRunId || !run.activeAttemptId) return;
  const original = `command:restart-continuation:${run.restartContinuationOfRunId}`;
  const resend = `command:restart-resend:${run.id}`;
  let originalFound = false;
  let selected: OrchestrationEffectV2 | undefined;
  for (const row of effects) {
    const request = row.request;
    if (request.type !== "provider-turn.start") continue;
    const isOriginal =
      row.commandId === original && row.id === `effect:${original}:provider-turn.start:${run.id}`;
    const isResend =
      row.commandId === resend &&
      ["startup", "shutdown"].some((trigger) => {
        const prefix = `effect:restart-resend:${run.id}:command:runtime-reconcile:${trigger}:${run.threadId}:`;
        if (!row.id.startsWith(prefix)) return false;
        const timestamp = row.id.slice(prefix.length);
        const parsed = DateTime.make(timestamp);
        return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === timestamp;
      });
    if (
      (!isOriginal && !isResend) ||
      row.threadId !== run.threadId ||
      request.runId !== run.id ||
      request.recoveryAttemptId !== run.activeAttemptId ||
      row.status !== "cancelled" ||
      row.leaseOwner !== null ||
      row.completedAt === null
    )
      return;
    if (isOriginal) originalFound = true;
    if (request.retiredForRecovery) continue;
    if (
      selected ||
      !Number.isSafeInteger(row.attemptCount) ||
      row.attemptCount < 0 ||
      (request.claimGeneration ?? 0) < row.attemptCount
    )
      return;
    selected = row;
  }
  if (!originalFound || selected?.request.type !== "provider-turn.start") return;
  const generation = selected.request.claimGeneration ?? 0;
  return {
    startEffectId: selected.id,
    startAttemptCount: selected.attemptCount,
    startGeneration: generation,
    version: NodeCrypto.createHash("sha256")
      .update(JSON.stringify([selected.id, selected.attemptCount, generation]))
      .digest("hex"),
  };
}

export const readCancelledRecoveryStart = Effect.fn("EffectOutbox.readCancelledRecoveryStart")(
  function* (sql: SqlClient.SqlClient, run: OrchestrationV2Run) {
    const rows = yield* sql<EffectRow>`
      SELECT * FROM orchestration_v2_effect_outbox
      WHERE command_id IN (${`command:restart-continuation:${run.restartContinuationOfRunId}`},
                           ${`command:restart-resend:${run.id}`})
        AND effect_type = 'provider-turn.start'
    `;
    return cancelledRecoveryStart(run, yield* Effect.forEach(rows, rowToEffect));
  },
);

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = {
      control: yield* Queue.dropping<void>(64),
      turns: yield* Queue.dropping<void>(64),
      titles: yield* Queue.dropping<void>(64),
      housekeeping: yield* Queue.dropping<void>(64),
    } satisfies Record<EffectLane, Queue.Queue<void>>;
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const pausedSignals = new Map<string, Deferred.Deferred<void>>();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const notifyAvailable = (lanes: ReadonlyArray<EffectLane> = EFFECT_LANES, count = 1) => {
      const tokens = Array.from(
        { length: Math.min(64, Math.max(0, Math.floor(count))) },
        () => undefined,
      );
      return Effect.forEach(lanes, (lane) => Queue.offerAll(available[lane], tokens), {
        discard: true,
      });
    };
    interface SettledRow {
      readonly effect_id: string;
      readonly effect_type: string;
      readonly thread_id: string;
    }
    // Settling an effect can free capacity in its lane and unblock its thread's later effects,
    // nothing else. An idle lane that wakes scans the whole backlog to find that out.
    const wakeAfterSettling = (settled: SettledRow) =>
      sql<{ readonly effect_type: string }>`
        SELECT DISTINCT effect_type FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${settled.thread_id} AND status = 'pending'
      `.pipe(
        Effect.map((pending) => [
          ...new Set(
            [settled, ...pending].map(({ effect_type }): EffectLane =>
              Object.hasOwn(EFFECT_LANE_BY_TYPE, effect_type)
                ? EFFECT_LANE_BY_TYPE[effect_type as OrchestrationEffectRequestV2["type"]]
                : "housekeeping",
            ),
          ),
        ]),
        Effect.orElseSucceed(() => EFFECT_LANES),
        Effect.flatMap((lanes) => notifyAvailable(lanes)),
      );
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      availableBefore?: string,
      excludeRestartContinuations = false,
      lane?: EffectLane,
      delegateFilter?: ClaimOptions["delegateFilter"],
    ) =>
      sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND ${
          delegateFilter
            ? sql`NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
                JOIN orchestration_v2_projection_messages m
                  ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
                WHERE candidate.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                  AND r.run_id = json_extract(candidate.payload_json, '$.runId')
                  AND ${
                    delegateFilter === "foreground"
                      ? sql`1 = 1`
                      : sql`(EXISTS (
                        SELECT 1 FROM json_each(${JSON.stringify(delegateFilter)}) block
                        WHERE block.value ->> 0 = r.provider_instance_id
                          AND (block.value ->> 1 IS NULL OR block.value ->> 1 = json_extract(r.payload_json, '$.modelSelection.model'))
                      )
                        OR (r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.model')) IN (
                        SELECT busy.provider_instance_id, json_extract(busy.payload_json, '$.modelSelection.model')
                        FROM orchestration_v2_effect_outbox running
                        JOIN orchestration_v2_projection_runs busy ON busy.run_id = json_extract(running.payload_json, '$.runId')
                        WHERE running.status = 'running' AND running.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                          AND busy.status = 'starting'
                      ))`
                  }
                  AND json_extract(m.payload_json, '$.createdBy') = 'agent'
                  AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL)
              )`
            : sql`1 = 1`
        }
        AND ${
          lane === undefined
            ? sql`1 = 1`
            : lane === "housekeeping"
              ? // Also claims types this build does not know (after a downgrade) so they fail as unreadable.
                sql`candidate.effect_type NOT IN ${sql.in(
                  EFFECT_LANES.filter((other) => other !== lane).flatMap(
                    (other) => EFFECT_TYPES_BY_LANE[other],
                  ),
                )}`
              : sql`candidate.effect_type IN ${sql.in(EFFECT_TYPES_BY_LANE[lane])}`
        }
        AND (candidate.effect_type!='provider-runtime.continue' OR CASE WHEN json_valid(candidate.payload_json) THEN json_type(candidate.payload_json,'$.cleanup') IS NULL ELSE 1 END)
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.status IN ('running', 'pending')
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND CASE WHEN json_valid(active.payload_json) THEN
                  (active.effect_type!='provider-runtime.continue' OR json_type(active.payload_json,'$.cleanup') IS NULL)
                  AND COALESCE(json_extract(active.payload_json, '$.policyWaits'), 0) = 0
                ELSE 1 END
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
            -- A conversation-only rewind touches no files, and a capture that commits after it
            -- finds its run rolled back and discards itself.
            AND NOT (
              candidate.effect_type = 'provider-thread.rollback'
              AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0
              AND active.effect_type = 'checkpoint.capture'
            )
            -- A provider can hold a steer for minutes (Cursor while subagents run); Stop must
            -- not wait for it. A steer the interrupt overtakes is requeued as unread.
            AND NOT (
              candidate.effect_type = 'provider-turn.interrupt'
              AND active.effect_type = 'provider-turn.steer'
            )
        )
      `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    // The old no-op and the genuine loss share a key. Only a transaction
    // cancelling the accepted turn can replace that specific settled preparation.
    const replaceObsoletePreparation = (attemptId: RunAttemptId) => sql`
      status='pending', completed_at=NULL, last_error=NULL, attempt_count=0,
      payload_json=excluded.payload_json, command_id=excluded.command_id,
      available_at=excluded.available_at, updated_at=excluded.updated_at
      WHERE orchestration_v2_effect_outbox.thread_id=excluded.thread_id
        AND excluded.effect_type='provider-runtime.continue'
        AND orchestration_v2_effect_outbox.effect_type=excluded.effect_type
        AND orchestration_v2_effect_outbox.status='succeeded'
        AND orchestration_v2_effect_outbox.lease_owner IS NULL
        AND orchestration_v2_effect_outbox.command_id='command:restart-prepare:' ||
          json_extract(excluded.payload_json,'$.sourceRunId')
        AND json_extract(orchestration_v2_effect_outbox.payload_json,'$.sourceRunId')=
          json_extract(excluded.payload_json,'$.sourceRunId')
        AND json_type(orchestration_v2_effect_outbox.payload_json,'$.cleanup') IS NULL
        AND json_type(orchestration_v2_effect_outbox.payload_json,'$.monitorSource') IS NULL
        AND json_type(orchestration_v2_effect_outbox.payload_json,'$.cause') IS NULL
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS source
          JOIN orchestration_v2_projection_provider_turns AS turn
            ON turn.thread_id=source.thread_id
            AND turn.run_attempt_id=json_extract(source.payload_json,'$.activeAttemptId')
            AND turn.provider_thread_id=json_extract(source.payload_json,'$.providerThreadId')
          WHERE source.thread_id=excluded.thread_id AND source.status IN ('cancelled','failed')
            AND source.run_id=json_extract(excluded.payload_json,'$.sourceRunId')
            AND excluded.effect_id='effect:restart-continuation:' || source.run_id
            AND json_extract(source.payload_json,'$.userMessageId')='message:restart-continuation:' ||
              json_extract(source.payload_json,'$.restartContinuationOfRunId')
            AND turn.run_attempt_id=${attemptId}
            AND turn.status='cancelled' AND COALESCE(json_extract(turn.payload_json,'$.promptDropped'),0)=0
            AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts
              WHERE command_id='command:restart-continuation:' || source.run_id)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS successor
              WHERE successor.thread_id=source.thread_id
                AND json_extract(successor.payload_json,'$.restartContinuationOfRunId')=source.run_id)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox AS other
              WHERE other.thread_id=source.thread_id AND other.status IN ('pending','running')
                AND (other.command_id='command:restart-continuation:' || source.run_id OR
                  (other.effect_type='provider-runtime.continue'
                    AND json_extract(other.payload_json,'$.sourceRunId')=source.run_id)))
        )
    `;

    let lastClaimMs = 0;
    // Rows written later than now predate a clock set back. Restart each row's own delay from this
    // clock, or its thread waits until the old time comes around again.
    const rescheduleAfterClockSetBack = (nowIso: string) =>
      sql`
        UPDATE orchestration_v2_effect_outbox
        SET
          available_at = strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            ${nowIso},
            printf(
              '+%.3f seconds',
              MAX(0, unixepoch(available_at, 'subsec') - unixepoch(updated_at, 'subsec'))
            )
          ),
          updated_at = ${nowIso}
        WHERE status = 'pending' AND updated_at > ${nowIso}
      `;

    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO UPDATE SET
              ${
                effect.acceptedLossAttemptId
                  ? replaceObsoletePreparation(effect.acceptedLossAttemptId)
                  : sql`-- Promotion follows projection in this transaction. Freeze the exact note
                -- and binding while dropping the now-consumed cleanup authority.
                payload_json=json_set(excluded.payload_json, '$.monitorSource', json_set(
                  json_remove(json_extract(orchestration_v2_effect_outbox.payload_json, '$.cleanup'),
                    '$.workKeys', '$.itemKeys', '$.rosterKeys', '$.digest'),
                  '$.note', json(COALESCE((
                    SELECT json_extract(source.payload_json, '$.restartCancelledBackgroundWork')
                    FROM orchestration_v2_projection_runs AS source
                    WHERE source.thread_id = orchestration_v2_effect_outbox.thread_id
                      AND source.run_id = json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                  ), '[]'))
                )),
                available_at=excluded.available_at,
                command_id=excluded.command_id, updated_at=excluded.updated_at
              WHERE ${effect.releaseCleanup === true ? 1 : 0}
                AND orchestration_v2_effect_outbox.status='pending'
                AND orchestration_v2_effect_outbox.thread_id=excluded.thread_id
                AND json_type(orchestration_v2_effect_outbox.payload_json,'$.cleanup')='object'`
              }
            `,
            { concurrency: 1, discard: true },
          );
          // A purge runs only after the thread's earlier jobs, so the mark holds until they are done.
          yield* Effect.forEach(
            effects.filter((effect) => effect.request.type === "thread-content.purge"),
            (purge) => sql`
              UPDATE orchestration_v2_effect_outbox
              SET deleted_thread_cleanup = 1
              WHERE thread_id = ${purge.threadId}
                AND status IN ('pending', 'running')
                AND effect_type IN (
                  'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
                  'attachment.cleanup', 'thread-content.purge'
                )
            `,
            { concurrency: 1, discard: true },
          );
          // EventSink owns the corresponding post-commit notification.
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      hasPendingStartSettlement: Effect.fn("EffectOutbox.hasPendingStartSettlement")(
        (threadId, attemptId) =>
          sql`
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.settle-cancelled'
              AND json_extract(payload_json, '$.attemptId') = ${attemptId}
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-pending-start-settlement", cause }),
            ),
          ),
      ),
      hasUnsettledCheckpointCapture: Effect.fn("EffectOutbox.hasUnsettledCheckpointCapture")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'checkpoint.capture'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-unsettled-checkpoint-capture", cause }),
            ),
          ),
      ),
      hasPendingRestartContinuation: Effect.fn("EffectOutbox.hasPendingRestartContinuation")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-pending-restart-continuation", cause }),
            ),
          ),
      ),
      listUnsettledSteerEffectIds: Effect.fn("EffectOutbox.listUnsettledSteerEffectIds")(
        (threadId, messageId) =>
          sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.steer'
              ${messageId === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') = ${messageId}`}
            ORDER BY created_at ASC, effect_id ASC
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.map(({ effect_id }) => effect_id)),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
            ),
          ),
      ),
      notifyAvailable,
      awaitAvailable: (lane) => Queue.take(available[lane]),
      // Protection outlives the claim. Orphan-only owners need not be in the
      // runtime projection's small set of recent runs.
      listMonitorBoundaries: Effect.fn("EffectOutbox.listMonitorBoundaries")(
        function* (threadId) {
          const rows = yield* sql<MonitorBoundary & { payload: string | null; reservedAt: string }>`
            SELECT json_extract(e.payload_json, '$.sourceRunId') AS sourceRunId,
                   COALESCE(json_extract(e.payload_json, '$.cleanup.providerThreadId'),
                            json_extract(e.payload_json, '$.monitorSource.providerThreadId')) AS root,
                   r.provider_thread_id AS ownerRoot, r.ordinal AS ordinal,
                   CASE WHEN r.run_id IS NULL THEN e.payload_json END AS payload,
                   e.created_at AS reservedAt
            FROM orchestration_v2_effect_outbox e
            LEFT JOIN orchestration_v2_projection_runs r
              ON r.thread_id = e.thread_id AND r.run_id = json_extract(e.payload_json, '$.sourceRunId')
            WHERE e.thread_id = ${threadId} AND e.effect_type = 'provider-runtime.continue'
              AND json_valid(e.payload_json)
              AND (json_type(e.payload_json, '$.cleanup') = 'object'
                OR json_type(e.payload_json, '$.monitorSource') = 'object')
          `.pipe(NodeSqliteClient.readOnly);
          return yield* Effect.forEach(rows, ({ payload, reservedAt, ...boundary }) =>
            Effect.gen(function* () {
              if (payload === null) return boundary;
              // An absent projection is exceptional. A queued run can move before
              // execution, so neither its creation ordinal nor raw JSON is proof.
              const { sourceRunId } = boundary;
              const history = yield* sql<{
                type: string;
                thread: string;
                root: ProviderThreadId | null;
                instance: string;
                attempt: string | null;
                ordinal: number;
                started: string | null;
                status: string;
                occurred: string;
              }>`
                SELECT event_type AS type, occurred_at AS occurred,
                  json_extract(payload_json, '$.threadId') AS thread,
                  json_extract(payload_json, '$.providerThreadId') AS root,
                  json_extract(payload_json, '$.providerInstanceId') AS instance,
                  json_extract(payload_json, '$.activeAttemptId') AS attempt,
                  json_extract(payload_json, '$.ordinal') AS ordinal,
                  json_extract(payload_json, '$.startedAt') AS started,
                  json_extract(payload_json, '$.status') AS status
                FROM orchestration_events
                WHERE application_event_version = 2 AND aggregate_kind = 'thread'
                  AND stream_id = ${threadId} AND event_type IN ('run.created','run.updated')
                  AND json_extract(payload_json, '$.id') = ${sourceRunId}
                ORDER BY sequence
              `.pipe(NodeSqliteClient.readOnly);
              // Protection does not require a decodable request. With no trustworthy
              // execution root the caller must keep all possible owners.
              const roots = [
                ...new Set(
                  history.flatMap((row) =>
                    row.thread === threadId && row.started && row.root ? [row.root] : [],
                  ),
                ),
              ];
              const held = { ...boundary, historyRoots: roots };
              const executionRoot = roots[0];
              if (!executionRoot || roots.length !== 1 || !Number.isFinite(Date.parse(reservedAt)))
                return held;
              // Reconstruct only the missing join for ordering. Never repair or
              // dispatch the damaged request. Any cleanup digest must still verify.
              const raw = yield* decodeRawRequest(payload);
              const binding = raw.cleanup ?? raw.monitorSource;
              if (typeof binding !== "object" || binding === null || Array.isArray(binding))
                return held;
              const decoded = yield* Effect.option(
                decodeReconstructedRequest({
                  ...raw,
                  [raw.cleanup ? "cleanup" : "monitorSource"]: {
                    ...binding,
                    providerThreadId: executionRoot,
                  },
                }),
              );
              if (Option.isNone(decoded) || decoded.value.type !== "provider-runtime.continue")
                return held;
              const { cleanup, monitorSource } = decoded.value;
              const saved = cleanup ?? monitorSource;
              if (
                !saved ||
                (cleanup && monitorSource) ||
                !saved.instance ||
                !saved.driver ||
                !saved.attemptId ||
                saved.cutoff === undefined ||
                saved.waiting === undefined ||
                saved.cutoff > Date.parse(reservedAt) ||
                (cleanup && cleanup.digest !== monitorDigest(threadId, sourceRunId, cleanup))
              )
                return held;
              let ordinal: number | null = null;
              let started: string | undefined;
              let confirmed = false;
              for (const [index, row] of history.entries()) {
                if (
                  (index === 0) !== (row.type === "run.created") ||
                  row.thread !== threadId ||
                  !Number.isFinite(Date.parse(row.occurred)) ||
                  !Number.isSafeInteger(row.ordinal) ||
                  row.ordinal <= 0
                )
                  return held;
                if (
                  row.started === null &&
                  ordinal === null &&
                  ["queued", "preparing", "starting"].includes(row.status)
                )
                  continue;
                if (
                  !row.started ||
                  (started && row.started !== started) ||
                  !(Date.parse(row.started) <= saved.cutoff) ||
                  row.root !== executionRoot ||
                  row.instance !== saved.instance ||
                  row.attempt !== saved.attemptId ||
                  (ordinal !== null && row.ordinal !== ordinal) ||
                  (saved.sourceOrdinal !== undefined && row.ordinal !== saved.sourceOrdinal)
                )
                  return held;
                started = row.started;
                ordinal = row.ordinal;
                if (Date.parse(row.occurred) <= Date.parse(reservedAt))
                  confirmed = row.status === (saved.waiting ? "waiting" : "completed");
              }
              return confirmed
                ? { ...held, executionRoot, ordinal, reservedAtMs: Date.parse(reservedAt) }
                : held;
            }),
          );
        },
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "list-monitor-boundaries", cause }),
        ),
      ),
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      firstSteers: (threadId, messageIds) =>
        (messageIds.length === 0
          ? Effect.succeed([])
          : sql<EffectRow>`
              SELECT *
              FROM orchestration_v2_effect_outbox
              WHERE rowid IN (
                SELECT MIN(rowid)
                FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId}
                  AND effect_type = 'provider-turn.steer'
                  AND json_extract(payload_json, '$.messageId') IN ${sql.in(messageIds)}
                GROUP BY json_extract(payload_json, '$.messageId')
              )
            `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map(
            (effects) =>
              new Map(
                effects.flatMap((effect) =>
                  effect.request.type === "provider-turn.steer"
                    ? [[effect.request.messageId, effect] as const]
                    : [],
                ),
              ),
          ),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, threadIds, effectTypes, reason, retireStarts }) {
          const targetThreadIds = Array.from(new Set(threadIds ?? [threadId]));
          if (effectTypes.length === 0 || targetThreadIds.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason},
              payload_json = CASE
                WHEN ${retireStarts ? 1 : 0} AND effect_type = 'provider-turn.start'
                  AND json_valid(payload_json) AND json_type(payload_json, '$.recoveryAttemptId') = 'text'
                THEN json_set(payload_json, '$.retiredForRecovery', json('true'))
                ELSE payload_json END
            WHERE thread_id IN ${sql.in(targetThreadIds)}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(EFFECT_LANES, effectIds.length);
      }),
      awaitCancellation: (effectId) => Deferred.await(cancellationSignal(effectId)),
      clearCancellation: (effectId) => {
        const signal = cancellationSignals.get(effectId);
        return Effect.sync(() => {
          if (cancellationSignals.get(effectId) === signal) cancellationSignals.delete(effectId);
        });
      },
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const effect = yield* service.get(effectId);
        if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      reconsiderPolicy: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = CASE WHEN status='pending' THEN ${now} ELSE available_at END,
              updated_at = ${now},
              payload_json = CASE WHEN status='running' THEN json_set(payload_json, '$.policyChanged', 1)
                ELSE json_remove(payload_json, '$.policyChanged', '$.policyWaits') END
          WHERE json_valid(payload_json) AND (effect_type='provider-runtime.continue'
            OR (effect_type='provider-turn.start' AND json_extract(payload_json, '$.recoveryAttemptId') IS NOT NULL))
            AND (status='running' OR (status='pending' AND json_extract(payload_json, '$.policyWaits') > 0))
          RETURNING effect_id
        `;
        if (rows.length) yield* notifyAvailable(EFFECT_LANES, rows.length);
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "retry-policy", cause })),
      ),
      awaitRestartContinuations: Effect.fn("EffectOutbox.awaitRestartContinuations")(
        function* (threadId) {
          const rows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
              -- A monitor's cleanup reservation is never claimed, so it would never settle.
              AND CASE WHEN json_valid(payload_json)
                THEN json_type(payload_json, '$.cleanup') IS NULL ELSE 1 END
          `.pipe(NodeSqliteClient.readOnly);
          if (rows.length === 0) return;
          const effectIds = rows.map(({ effect_id }) => effect_id);
          yield* Effect.gen(function* () {
            const waits = effectIds.map((effectId) => {
              const paused = pausedSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
              pausedSignals.set(effectId, paused);
              return { effectId, paused };
            });
            // A paused continuation can wait for hours. Try it once more so it keeps its place
            // before the caller; if it pauses again, the caller goes ahead.
            const now = DateTime.formatIso(yield* DateTime.now);
            const resumed = yield* sql<{ readonly effect_id: string }>`
              UPDATE orchestration_v2_effect_outbox
              SET available_at = ${now}, updated_at = ${now},
                payload_json = json_remove(payload_json, '$.policyChanged', '$.policyWaits')
              WHERE effect_id IN ${sql.in(effectIds)} AND status = 'pending'
                AND CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.policyWaits') > 0 ELSE 0 END
              RETURNING effect_id
            `;
            if (resumed.length > 0) yield* notifyAvailable(EFFECT_LANES, resumed.length);
            yield* Effect.forEach(
              waits,
              ({ effectId, paused }) =>
                Effect.raceFirst(service.awaitSettled(effectId), Deferred.await(paused)),
              { discard: true },
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const effectId of effectIds) pausedSignals.delete(effectId);
              }),
            ),
          );
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "await-restart-continuations", cause }),
        ),
      ),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        // Older shutdowns could reserve a successor before the admitted start had sent.
        // Free that key only for the exact unsent attempt, including a settled no-op.
        yield* sql`
          DELETE FROM orchestration_v2_effect_outbox AS wake
          WHERE wake.command_id GLOB 'command:restart-prepare:*'
            AND wake.effect_type = 'provider-runtime.continue'
            AND json_valid(wake.payload_json)
            AND json_type(wake.payload_json, '$.cleanup') IS NULL
            AND json_type(wake.payload_json, '$.monitorSource') IS NULL
            AND json_type(wake.payload_json, '$.cause') IS NULL
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS owner
              JOIN orchestration_v2_projection_run_attempts AS attempt
                ON attempt.thread_id = owner.thread_id AND attempt.run_id = owner.run_id
                AND attempt.attempt_id = json_extract(owner.payload_json, '$.activeAttemptId')
              JOIN orchestration_v2_effect_outbox AS start
                ON start.thread_id = owner.thread_id
                AND start.command_id = 'command:restart-continuation:' ||
                  json_extract(owner.payload_json, '$.restartContinuationOfRunId')
                AND start.effect_id = 'effect:' || start.command_id || ':provider-turn.start:' || owner.run_id
              WHERE owner.thread_id = wake.thread_id
                AND owner.run_id = json_extract(wake.payload_json, '$.sourceRunId')
                AND owner.status IN ('starting', 'cancelled')
                AND wake.effect_id = 'effect:restart-continuation:' || owner.run_id
                AND wake.command_id = 'command:restart-prepare:' || owner.run_id
                AND json_extract(owner.payload_json, '$.userMessageId') =
                  'message:restart-continuation:' || json_extract(owner.payload_json, '$.restartContinuationOfRunId')
                AND start.effect_type = 'provider-turn.start'
                AND json_extract(start.payload_json, '$.runId') = owner.run_id
                AND json_extract(start.payload_json, '$.recoveryAttemptId') = attempt.attempt_id
                AND COALESCE(json_extract(attempt.payload_json, '$.promptDelivery'), 'prepared') = 'prepared'
                AND attempt.provider_turn_id IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
                  WHERE turn.thread_id = owner.thread_id AND turn.run_attempt_id = attempt.attempt_id
                )
            )
        `;
        const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND (effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
              OR (effect_type='provider-runtime.continue' AND json_valid(payload_json) AND (
                json_type(payload_json,'$.cleanup')='object' OR (
                  json_type(payload_json,'$.monitorSource')='object' AND (NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS source
                    WHERE source.thread_id = orchestration_v2_effect_outbox.thread_id
                      AND source.run_id = json_extract(orchestration_v2_effect_outbox.payload_json,'$.sourceRunId')
                  ) OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS owner
                    JOIN orchestration_v2_projection_runs AS newer
                      ON newer.thread_id = owner.thread_id AND newer.ordinal > owner.ordinal
                    WHERE owner.thread_id = orchestration_v2_effect_outbox.thread_id
                      AND owner.run_id = json_extract(orchestration_v2_effect_outbox.payload_json,'$.sourceRunId')
                      AND newer.status NOT IN ('queued', 'rolled_back')
                      AND (json_extract(newer.payload_json, '$.startedAt') IS NOT NULL
                        OR json_extract(newer.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)
                  ))
                )
              )))
          RETURNING effect_id
        `;
        const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
          RETURNING effect_id
        `;
        yield* service.reconsiderPolicy;
        if (cancelledRows.length > 0)
          yield* service.signalCancellations(cancelledRows.map((row) => row.effect_id));
        if (requeuedRows.length > 0 || cancelledRows.length > 0) {
          yield* notifyAvailable(EFFECT_LANES, requeuedRows.length + cancelledRows.length);
        }
        return { requeued: requeuedRows.length, cancelled: cancelledRows.length };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({ workerId, lane, excludeRestartContinuations = false, delegateFilter }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const nowMs = DateTime.toEpochMillis(now);
          if (nowMs < lastClaimMs) yield* rescheduleAfterClockSetBack(nowIso);
          lastClaimMs = nowMs;
          const eligible = sql`
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(nowIso, excludeRestartContinuations, lane, delegateFilter)}
              AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
          `;
          const first = sql`ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id LIMIT 1`;
          const canClaimDeletedThreadCleanup = lane === undefined || lane === "housekeeping";
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              -- Refunding a policy wait must never resurrect the previous start lease.
              payload_json = CASE WHEN effect_type='provider-turn.start' AND json_valid(payload_json)
                AND json_type(payload_json, '$.recoveryAttemptId')='text'
                THEN json_set(payload_json,'$.claimGeneration',COALESCE(json_extract(payload_json,'$.claimGeneration'),0)+1)
                ELSE payload_json END,
              lease_owner = ${workerId},
              updated_at = ${nowIso},
              last_error = NULL
            -- Other threads' work goes ahead of deletion cleanup. Two indexed lookups, because
            -- sorting by that priority would scan the entire backlog on every claim.
            WHERE effect_id = COALESCE(
              (SELECT candidate.effect_id ${eligible} AND candidate.deleted_thread_cleanup = 0 ${first}),
              ${canClaimDeletedThreadCleanup ? sql`(SELECT candidate.effect_id ${eligible} ${first})` : sql`NULL`}
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({ lane, delegateFilter }: ClaimOptions = {}) {
          const readNext = sql<{
            readonly available_at: string | null;
            readonly updated_at: string;
          }>`
            SELECT candidate.available_at, candidate.updated_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(undefined, false, lane, delegateFilter)}
            ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          let row = (yield* readNext)[0];
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          // Claims cannot see a clock that was set back while the server was down.
          if (row !== undefined && row.updated_at > nowIso) {
            yield* rescheduleAfterClockSetBack(nowIso);
            row = (yield* readNext)[0];
          }
          const availableAt = row?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      setResendWaiting: Effect.fn("EffectOutbox.setResendWaiting")(
        function* ({ effectId, workerId, waiting }) {
          // Recovery counts resends that reached startup. Keep the lease while
          // waiting for admission, without spending a crash retry on the wait.
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET attempt_count = ${waiting ? 0 : 1}
            WHERE effect_id = ${effectId} AND status = 'running' AND lease_owner = ${workerId}
              AND attempt_count = ${waiting ? 1 : 0}
            RETURNING effect_id
          `;
          if (!rows.length) return yield* Effect.interrupt;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "resend-wait", effectId, cause }),
            ),
          ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, attemptCount, claimGeneration, workerId }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<SettledRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND attempt_count = COALESCE(${attemptCount ?? null}, attempt_count)
              AND (${claimGeneration ?? null} IS NULL OR json_extract(payload_json,'$.claimGeneration') = ${claimGeneration ?? null})
            RETURNING effect_id, effect_type, thread_id
          `;
          const settled = rows[0];
          if (settled !== undefined) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* wakeAfterSettling(settled);
          }
          return settled !== undefined;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({
          effectId,
          attemptCount,
          claimGeneration,
          workerId,
          error,
          delayMs,
          policyWaits,
        }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const payload =
            policyWaits === undefined
              ? sql`CASE WHEN effect_type IN ('provider-turn.start','provider-runtime.continue')
                    THEN json_remove(payload_json, '$.policyWaits', '$.policyChanged') ELSE payload_json END`
              : sql`CASE WHEN json_extract(payload_json, '$.policyChanged') = 1
                     THEN json_remove(payload_json,'$.policyChanged','$.policyWaits')
                     ELSE json_set(payload_json, '$.policyWaits', ${policyWaits}) END`;
          const rows = yield* sql<{ readonly policy_waits: number | null }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = CASE WHEN ${policyWaits === undefined ? 0 : 1} AND json_extract(payload_json,'$.policyChanged')=1
                THEN ${nowIso} ELSE ${availableAt} END,
              attempt_count = MAX(0, attempt_count - ${policyWaits === undefined ? 0 : 1}),
              payload_json = ${payload},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND attempt_count = COALESCE(${attemptCount ?? null}, attempt_count)
              AND (${claimGeneration ?? null} IS NULL OR json_extract(payload_json,'$.claimGeneration') = ${claimGeneration ?? null})
            RETURNING json_extract(payload_json, '$.policyWaits') AS policy_waits
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            const paused = pausedSignals.get(effectId);
            if (paused !== undefined && (rows[0]?.policy_waits ?? 0) > 0) {
              yield* Deferred.succeed(paused, undefined);
            }
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, attemptCount, claimGeneration, workerId, error }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<SettledRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND attempt_count = COALESCE(${attemptCount ?? null}, attempt_count)
              AND (${claimGeneration ?? null} IS NULL OR json_extract(payload_json,'$.claimGeneration') = ${claimGeneration ?? null})
            RETURNING effect_id, effect_type, thread_id
          `;
          const settled = rows[0];
          if (settled !== undefined) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* wakeAfterSettling(settled);
          }
          return settled !== undefined;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // A cancelled retry's receipt is the only record that its failed start settled, until a
        // successor run exists; run rows are never pruned, so the receipt is redundant then.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              -- A discarded reservation can still distinguish replacement work on the next
              -- startup. Retain that boundary while the thread still has background work.
              AND NOT (
                effect_type = 'provider-runtime.continue' AND json_valid(payload_json)
                AND (json_type(payload_json, '$.cleanup') IS 'object'
                  OR json_type(payload_json, '$.monitorSource') IS 'object')
                AND (EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND item.type IN ('command_execution','dynamic_tool','subagent')
                    AND item.status IN ('pending','running','waiting')
                ) OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS child
                  WHERE child.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND child.origin = 'provider_native'
                    AND child.status IN ('pending','starting','running','waiting')
                ) OR EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_provider_threads AS pt
                  WHERE pt.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND json_array_length(pt.payload_json,'$.pendingBackgroundTasks') > 0
                ))
              )
              -- A replacement start needs both the original admission and its used retry budget.
              AND NOT (
                effect_type = 'provider-turn.start' AND json_valid(payload_json)
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS owner
                  WHERE owner.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND owner.run_id = json_extract(orchestration_v2_effect_outbox.payload_json, '$.runId')
                    AND owner.status IN ('starting', 'running')
                    AND json_extract(owner.payload_json, '$.activeAttemptId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.recoveryAttemptId')
                )
              )
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
              AND NOT (
                status = 'cancelled'
                AND effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS cut_run
                  WHERE cut_run.run_id =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                    AND cut_run.status = 'failed'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS successor_run
                  WHERE successor_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND json_extract(successor_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
