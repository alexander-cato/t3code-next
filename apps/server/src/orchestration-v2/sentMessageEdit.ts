import {
  TurnItemId,
  type RunId,
  type RunAttemptId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type SentMessageEditGuard,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  canAmendOpeningPrompt,
  editQueue,
  editRequests,
  isHumanPrompt,
  sameEditTarget,
  lastFinishedRunId,
} from "@t3tools/shared/sentMessageEdit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isActiveRun } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const sameIds = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && actual.every((id, i) => id === expected[i]);

type CorrectionItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
export function correctionNotice(
  item: CorrectionItem,
  failure: NonNullable<CorrectionItem["correctionFailure"]>,
  now: DateTime.Utc,
): OrchestrationV2TurnItem {
  return {
    type: "system_notice",
    id: TurnItemId.make(`turn-item:correction:${item.messageId}`),
    threadId: item.threadId,
    runId: item.runId,
    nodeId: item.nodeId,
    providerThreadId: item.providerThreadId,
    providerTurnId: item.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: item.ordinal,
    status: "completed",
    title: failure === "declined" ? "Correction not sent" : "Correction delivery unconfirmed",
    message:
      failure === "declined"
        ? "The provider could not take this correction. Review the saved edit before sending it again."
        : "Check the thread before sending this correction again. It may already have been read.",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
}

type Phase =
  | { readonly kind: "admit" | "rewind" | "steer" }
  | { readonly kind: "dequeue"; readonly runId: RunId }
  | { readonly kind: "start"; readonly runId: RunId; readonly attemptId: RunAttemptId };

/** Admission, queue consumption and the provider handoff are separate decisions. */
export const makeEditCheck = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  /** A later message can restart the turn a correction waits behind. A retry or recovery cannot count. */
  const restartedBySteering = Effect.fn("SentMessageEdit.restartedBySteering")(function* (
    target: OrchestrationV2Run,
    expected: NonNullable<SentMessageEditGuard["active"]>,
  ) {
    const { attempts } = yield* store.getThreadRecords(target.threadId, ["attempts"], {
      recentCommandRuns: { keepRunIds: [target.id], omitOlderCompletedRuns: true },
    });
    const own = attempts
      .filter((attempt) => attempt.runId === target.id)
      .sort((left, right) => left.attemptOrdinal - right.attemptOrdinal);
    const from = own.findIndex((attempt) => attempt.id === expected.activeAttemptId);
    return (
      from !== -1 &&
      own.at(-1)?.id === target.activeAttemptId &&
      own.slice(from + 1).every((attempt) => attempt.reason === "steering_restart")
    );
  });
  return Effect.fn("SentMessageEdit.check")(function* (
    threadId: ThreadId,
    edit: SentMessageEditGuard,
    phase: Phase,
  ) {
    const { delivery, active } = edit;
    const { thread, runs, runtimeRequests } = yield* store.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests"],
      {
        recentCommandRuns: {
          keepRunIds: [edit.sourceRunId, active?.id, edit.lastFinishedRunId].filter(
            (id): id is RunId => id != null,
          ),
          omitOlderCompletedRuns: true,
        },
      },
    );
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      (thread.handoff && thread.handoff.state !== "failed") ||
      isProviderNativeSubagentThread(thread) ||
      thread.interactionMode !== edit.interactionMode ||
      thread.runtimeMode !== edit.runtimeMode ||
      !modelSelectionsEqual(thread.modelSelection, edit.modelSelection)
    )
      return false;
    const held = runs.filter((run) => run.status === "queued" && run.queueHeld);
    if (held.length) {
      // A recovered head can continue past later automatic waits. It cannot release them.
      if (delivery.kind !== "queue" || (phase.kind !== "dequeue" && phase.kind !== "start"))
        return false;
      const head = runs.find((run) => run.id === phase.runId);
      if (
        !head ||
        head.queueHeld ||
        (phase.kind === "dequeue" && editQueue(runs)[0] !== head.id) ||
        held.some(
          (run) =>
            run.queueHoldReason !== "restart" ||
            edit.queuedRunIds.includes(run.id) ||
            DateTime.isLessThan(run.requestedAt, head.requestedAt),
        )
      )
        return false;
    }
    const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["secret_request"],
      turnItemStatuses: ["waiting"],
    });
    if (turnItems.some((item) => item.type === "secret_request" && item.secretStatus === "pending"))
      return false;
    const live = runs.find(isActiveRun) ?? null;
    const requests = editRequests(runtimeRequests);
    const deferred = phase.kind === "dequeue" || phase.kind === "start";
    if (deferred) {
      if (requests.length) return false;
      if (phase.kind === "start") {
        if (
          live?.id !== phase.runId ||
          live.activeAttemptId !== phase.attemptId ||
          (yield* store.hasRunInterruptRequest(threadId, live.id))
        )
          return false;
      } else if (live !== null) return false;
    } else {
      if (
        !sameEditTarget(live, active) ||
        !sameIds(editQueue(runs), edit.queuedRunIds) ||
        !sameIds(requests, edit.requestIds) ||
        (requests.length && delivery.kind !== "queue")
      )
        return false;
    }
    if (active) {
      const target = runs.find((run) => run.id === active.id);
      if (
        !target ||
        (!sameEditTarget(target, active) &&
          !(
            deferred &&
            delivery.kind === "queue" &&
            (yield* restartedBySteering(target, active))
          )) ||
        target.cancelledStartAttemptId != null ||
        (deferred && target.status !== "completed") ||
        (yield* store.hasRunInterruptRequest(threadId, active.id))
      )
        return false;
    }
    // The original is deliberately absent after an idle replacement. Only this rewind may own it.
    if (delivery.kind === "replace" && phase.kind !== "rewind") {
      return (
        thread.rollbackRequestId === delivery.rollbackRequestId &&
        !thread.rollbackFailure &&
        runs.some((run) => run.id === edit.lastFinishedRunId && run.status === "rolled_back") &&
        !runs.some(
          (run) =>
            run.status !== "rolled_back" &&
            run.ordinal > delivery.turnCount &&
            (phase.kind !== "start" || run.id !== phase.runId),
        )
      );
    }
    if (!deferred && lastFinishedRunId(runs) !== edit.lastFinishedRunId) return false;
    const source = yield* store.getThreadRecords(threadId, ["messages", "turnItems"], {
      messageIds: [edit.sourceMessageId],
      firstUserMessageItemForMessageId: edit.sourceMessageId,
    });
    const message = source.messages.find((row) => row.id === edit.sourceMessageId);
    const item = source.turnItems.find(
      (row) => row.type === "user_message" && row.messageId === edit.sourceMessageId,
    );
    if (
      !message ||
      !isHumanPrompt(message) ||
      message.threadId !== threadId ||
      !item ||
      item.type !== "user_message" ||
      item.runId !== edit.sourceRunId ||
      message.runId !== item.runId ||
      DateTime.formatIso(message.updatedAt) !== edit.sourceUpdatedAt ||
      runs.some(
        (run) =>
          run.id === message.runId && (run.status === "queued" || run.status === "rolled_back"),
      )
    )
      return false;
    switch (delivery.kind) {
      case "amend": {
        if (!live?.activeAttemptId) return false;
        const { attempts } = yield* store.getThreadRecords(threadId, ["attempts"], {
          attemptIds: [live.activeAttemptId],
        });
        return canAmendOpeningPrompt(live, attempts[0], message);
      }
      case "steer": {
        if (
          !live?.activeAttemptId ||
          live.id !== item.runId ||
          live.status !== "running" ||
          !modelSelectionsEqual(live.modelSelection, edit.modelSelection)
        )
          return false;
        const { providerTurns } = yield* store.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: [live.activeAttemptId],
        });
        return providerTurns.some(
          (turn) =>
            turn.id === delivery.providerTurnId &&
            turn.nodeId === live.rootNodeId &&
            turn.status === "running",
        );
      }
      case "queue":
        return active !== null;
      case "followUp":
        return active === null && edit.queuedRunIds.length === 0;
      case "replace":
        return (
          active === null &&
          edit.queuedRunIds.length === 0 &&
          item.runId !== null &&
          runs.some(
            (run) =>
              run.id === item.runId &&
              run.userMessageId === item.messageId &&
              run.ordinal > delivery.turnCount,
          ) &&
          !message.attachments.length &&
          !message.context?.records.length
        );
    }
  });
});
