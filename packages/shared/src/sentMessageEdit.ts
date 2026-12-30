import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
  SentMessageEditGuard,
} from "@t3tools/contracts/orchestrationV2";
import { isSlashCommand } from "./composerTrigger.ts";

// Some commands are intercepted before the host inspects attachments.
export function isEditCommand(text: string) {
  return isSlashCommand({ text, attachments: [] });
}

export const EDIT_CHANGED_MESSAGE =
  "The thread has changed. Select the message again before sending.";

export const REVIEW_HELD_CORRECTION =
  "A paused correction needs review. Edit it to queue it as a follow-up, or remove it.";

export function isHeldCorrection(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
) {
  return (
    run.status === "queued" &&
    run.queueHeld === true &&
    message?.sentMessageEdit?.delivery.kind === "queue"
  );
}

export function isHumanPrompt(message: {
  readonly id?: string;
  readonly role: string;
  readonly createdBy?: string;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly scheduledTaskId?: unknown;
  readonly notification?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly idleCompaction?: unknown;
  readonly workflowScript?: boolean | undefined;
  readonly context?: { readonly guest?: unknown } | undefined;
}) {
  return (
    message.role === "user" &&
    (message.createdBy === "user" || message.createdBy === undefined) &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.context?.guest === undefined &&
    !/^scheduled-task-message:.+:\d+:(?:scheduled|manual)$/u.test(message.id ?? "")
  );
}

/** Excludes commands that are interpreted before the provider claims its prompt. */
export function canAmendOpeningPrompt(
  run: OrchestrationV2Run,
  attempt: OrchestrationV2RunAttempt | undefined,
  message: OrchestrationV2ConversationMessage,
) {
  return (
    (run.status === "preparing" || run.status === "starting") &&
    run.startedAt == null &&
    run.userMessageId === message.id &&
    run.id === message.runId &&
    attempt !== undefined &&
    attempt.id === run.activeAttemptId &&
    attempt.reason === "initial" &&
    attempt.attemptOrdinal === 1 &&
    attempt.status === "pending" &&
    attempt.promptLocked !== true &&
    attempt.promptDelivery === undefined &&
    run.cancelledStartAttemptId === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.outputSchema === undefined &&
    message.sentMessageEdit === undefined &&
    isHumanPrompt(message) &&
    !isEditCommand(message.text)
  );
}

export function editTarget(run: OrchestrationV2Run | null) {
  if (!run) return null;
  const { id, activeAttemptId, userMessageId, rootNodeId } = run;
  return { id, activeAttemptId, userMessageId, rootNodeId };
}

export function sameEditTarget(
  current: OrchestrationV2Run | null,
  expected: SentMessageEditGuard["active"],
) {
  return current === null || expected === null
    ? current === expected
    : current.id === expected.id &&
        current.activeAttemptId === expected.activeAttemptId &&
        current.userMessageId === expected.userMessageId &&
        current.rootNodeId === expected.rootNodeId;
}

export function editQueue(runs: ReadonlyArray<OrchestrationV2Run>) {
  return runs
    .filter((run) => run.status === "queued")
    .sort((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
    .map((run) => run.id);
}

export function editRequests(requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) {
  return requests
    .filter((request) => request.status === "pending")
    .map((request) => request.id)
    .sort();
}

export function lastFinishedRunId(runs: ReadonlyArray<OrchestrationV2Run>) {
  return (
    runs.reduce<(typeof runs)[number] | null>(
      (latest, run) =>
        (run.status === "completed" ||
          run.status === "interrupted" ||
          run.status === "failed" ||
          run.status === "cancelled") &&
        (latest === null || run.ordinal > latest.ordinal)
          ? run
          : latest,
      null,
    )?.id ?? null
  );
}
