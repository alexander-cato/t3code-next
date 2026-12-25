import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { forkParked } from "../serverActivation.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  WORKER_IDLE_TIMEOUT,
  WORKER_NUDGE_TIMEOUT,
  WORKER_RECOVERY_LIMIT,
  WORKER_START_TIMEOUT,
  workerToolTypes,
} from "./workerHealth.ts";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

export class DelegatedWorkerHealth extends Context.Service<
  DelegatedWorkerHealth,
  { readonly reconcile: Effect.Effect<void> }
>()("t3/orchestration-v2/DelegatedWorkerHealth") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const reconcileChild = Effect.fn("DelegatedWorkerHealth.reconcileChild")(function* (
    id: ThreadId,
  ) {
    const sequence = yield* threads.getThreadEventSequence(id);
    const child = yield* threads.getThreadShell(id);
    const now = yield* Clock.currentTimeMillis;
    if (
      child === null ||
      child.deletedAt !== null ||
      child.archivedAt !== null ||
      child.linkOrigin !== undefined ||
      child.delegatedFrom !== undefined ||
      child.lineage.relationshipToParent !== "subagent" ||
      child.lineage.parentThreadId === null ||
      child.forkedFrom?.type !== "node" ||
      child.latestRunId === null ||
      child.latestUserAuthoredMessageAt != null ||
      child.pendingRuntimeRequest !== null ||
      child.latestRunStopRequested ||
      child.settledOverride === "settled" ||
      child.blockedOnThreadWait ||
      (child.pendingBackgroundTasks?.length ?? 0) > 0 ||
      (child.snoozedUntil != null && DateTime.toEpochMillis(child.snoozedUntil) > now)
    )
      return;
    const parentId = child.lineage.parentThreadId;
    const taskId = child.forkedFrom.nodeId;
    const parent = yield* projections.getThreadRecords(parentId, ["subagents"], {
      subagentIds: [taskId],
    });
    const task = parent.subagents.find((row) => row.id === taskId);
    if (
      parent.thread.deletedAt !== null ||
      parent.thread.archivedAt !== null ||
      task?.origin !== "app_owned" ||
      task.childThreadId !== id ||
      task.result !== null ||
      task.cancelledRunId !== undefined ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return;

    const { runs } = yield* projections.getThreadRecords(id, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
      latestRunLimit: 8,
    });
    const run = runs.find((row) => row.id === child.latestRunId);
    if (
      run === undefined ||
      (run.status !== "preparing" && run.status !== "starting" && run.status !== "running") ||
      (run.delegatedTaskId !== undefined && run.delegatedTaskId !== taskId) ||
      runs.some(
        (row) =>
          row.id !== run.id &&
          (row.status === "queued" || !ThreadManagement.isTerminalRunStatus(row.status)),
      )
    )
      return;

    let source = run;
    while (source.restartContinuationOfRunId !== undefined) {
      const previous = runs.find((row) => row.id === source.restartContinuationOfRunId);
      if (previous === undefined || previous.ordinal >= source.ordinal) return;
      source = previous;
    }
    if (source.ordinal !== 1) return;

    const sourcePrompt = (yield* threads.getMessagesById(id, [source.userMessageId])).get(
      source.userMessageId,
    );
    if (sourcePrompt?.createdBy !== "agent" || sourcePrompt.senderThreadId !== parentId) return;

    const { turnItems, attempts, runtimeRequests } = yield* projections.getThreadRecords(
      id,
      ["turnItems", "attempts", "runtimeRequests"],
      {
        turnItemRunIds: [run.id],
        turnItemTypes: [...workerToolTypes, "assistant_message", "reasoning", "user_message"],
        runtimeRequestStatuses: ["pending"],
        attemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    if (
      runtimeRequests.length > 0 ||
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          // A recovery replaces the run's message, so the original prompt is not a newcomer.
          item.inputIntent !== "turn_start" &&
          item.messageId !== run.userMessageId &&
          (item.createdBy === "user" || item.creationSource === "mcp"),
      )
    )
      return;
    if (
      turnItems.some(
        (item) =>
          item.type !== "assistant_message" &&
          item.type !== "reasoning" &&
          item.type !== "user_message" &&
          (item.status === "pending" || item.status === "running" || item.status === "waiting"),
      )
    )
      return;

    const attempt = attempts.find((row) => row.id === run.activeAttemptId);
    const restarted = (row: typeof run) =>
      row.userMessageId.startsWith(`delegated-worker-restart:${id}:`);
    const recoveries = yield* Effect.forEach([1, 2], (number) =>
      receipts.getByCommandId(CommandId.make(`delegated-worker-restart:${source.id}:${number}`)),
    );
    const accepted = recoveries.filter((receipt) =>
      Option.exists(receipt, (row) => row.status === "accepted"),
    );
    const lastRecovery = Option.getOrUndefined(accepted.at(-1) ?? Option.none());
    const startedAt =
      attempt?.startedAt ??
      (restarted(run) ? lastRecovery?.acceptedAt : (run.workStartedAt ?? run.startedAt)) ??
      run.requestedAt;
    const activity = turnItems.reduce(
      (latest, item) =>
        item.type === "user_message"
          ? latest
          : Math.max(latest, DateTime.toEpochMillis(item.updatedAt)),
      DateTime.toEpochMillis(startedAt),
    );
    const running = run.status === "running";
    const attention = child.delegatedWorkerAttention;
    const flag = (
      reason: NonNullable<OrchestrationV2ThreadShell["delegatedWorkerAttention"]>["reason"] | null,
    ) =>
      threads.dispatch(
        {
          type: "delegated-worker.attention",
          commandId: CommandId.make(`delegated-worker-attention:${run.id}:${sequence}`),
          threadId: id,
          attention:
            reason === null
              ? null
              : { runId: run.id, since: DateTime.formatIso(DateTime.makeUnsafe(now)), reason },
        },
        sequence,
      );

    if (attention !== undefined) {
      if (
        (attention.reason === "starting" && running) ||
        now < activity + (running ? WORKER_IDLE_TIMEOUT : WORKER_START_TIMEOUT)
      ) {
        yield* flag(null);
      }
      return;
    }
    if (now < activity + (running ? WORKER_IDLE_TIMEOUT : WORKER_START_TIMEOUT)) return;
    if (!running) {
      // Until the provider acknowledges start there may be a launch in flight.
      // Runtime recovery owns redispatch after the session is known to be gone.
      yield* flag("starting");
      return;
    }
    if (accepted.length >= WORKER_RECOVERY_LIMIT) {
      yield* flag("stalled");
      return;
    }

    const nudgeId = CommandId.make(`delegated-worker-nudge:${run.id}:${activity}`);
    const nudge = yield* receipts.getByCommandId(nudgeId);
    const base = {
      type: "message.dispatch" as const,
      threadId: id,
      senderThreadId: parentId,
      createdBy: "agent" as const,
      creationSource: "server" as const,
      attachments: [],
      modelSelection: run.modelSelection,
    };
    const modes = {
      runtimeMode: parent.thread.runtimeMode,
      interactionMode: parent.thread.interactionMode,
    };
    if (Option.isNone(nudge)) {
      yield* threads
        .dispatch(
          {
            ...base,
            commandId: nudgeId,
            messageId: MessageId.make(`delegated-worker-nudge:${id}:${run.id}:${activity}`),
            text: "Please give a brief status update on the delegated task, including any blocker, before continuing.",
            deliveryIntent: "steer",
            dispatchMode: { type: "steer_active", targetRunId: run.id },
          },
          sequence,
        )
        .pipe(Effect.provideService(DispatchModeLimit, modes), Effect.ignore);
      // Mode and provider policy can refuse before writing a receipt.
      if (
        now >= activity + WORKER_IDLE_TIMEOUT + WORKER_NUDGE_TIMEOUT &&
        Option.isNone(yield* receipts.getByCommandId(nudgeId))
      )
        yield* flag("restart_unavailable");
      return;
    }
    if (now < DateTime.toEpochMillis(nudge.value.acceptedAt) + WORKER_NUDGE_TIMEOUT) return;
    const next = accepted.length + 1;
    const commandId = CommandId.make(`delegated-worker-restart:${source.id}:${next}`);
    const previous = Option.getOrUndefined(recoveries[next - 1] ?? Option.none());
    if (previous?.status === "rejected") {
      yield* flag("restart_unavailable");
      return;
    }
    const result = yield* threads
      .dispatch(
        {
          ...base,
          commandId,
          messageId: MessageId.make(`delegated-worker-restart:${id}:${source.id}:${next}`),
          text:
            "Resume the delegated task below. Before repeating anything that changes state, verify whether it already took effect. Report any uncertainty to the parent.\n\n" +
            task.prompt,
          deliveryIntent: "restart",
          dispatchMode: { type: "restart_active", targetRunId: run.id },
        },
        sequence,
      )
      .pipe(Effect.provideService(DispatchModeLimit, modes), Effect.option);
    if (Option.isNone(result) && (yield* threads.getThreadEventSequence(id)) === sequence)
      yield* flag("restart_unavailable");
  });

  const reconcile = Effect.fn("DelegatedWorkerHealth.reconcile")(
    function* () {
      const ids = yield* projections.getRecoveryThreadIds("delegated-workers");
      for (const id of ids) {
        yield* reconcileChild(id).pipe(
          Effect.catch((cause) =>
            Effect.logDebug("Could not check delegated worker", { id, cause }),
          ),
        );
      }
    },
    Effect.catch((cause) => Effect.logWarning("Could not find delegated workers", { cause })),
  );
  return DelegatedWorkerHealth.of({ reconcile: reconcile() });
});

export const layer = Layer.effect(DelegatedWorkerHealth, make);

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const { reconcile } = yield* DelegatedWorkerHealth;
    yield* forkParked(Effect.forever(reconcile.pipe(Effect.andThen(Effect.sleep("15 seconds")))));
  }),
);
