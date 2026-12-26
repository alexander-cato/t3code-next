import type { CommandId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadReadPosition,
} from "@t3tools/contracts/orchestrationV2";

// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The reporter runs from viewport handlers, outside an Effect runtime.

export const MESSAGE_READ_DWELL_MS = 600;
export const MESSAGE_READ_INTERVAL_MS = 3_000;

export interface MessageReadTarget {
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly at: string;
  readonly completedAt?: string;
}

export interface MessageReadWindow {
  readonly since: string | null | undefined;
  readonly position: OrchestrationV2ThreadReadPosition | undefined;
  readonly resetId: CommandId | undefined;
  readonly enabled: boolean;
}

export function messageReadTarget(
  row: OrchestrationV2ProjectedTurnItem | undefined,
  at: string,
): MessageReadTarget | undefined {
  if (row?.visibility !== "local") return undefined;
  if (row.item.type !== "user_message" && row.item.type !== "assistant_message") return undefined;
  return { itemId: row.item.id, ordinal: row.item.ordinal, at };
}

export function isUnreadMessage(
  target: MessageReadTarget,
  position: OrchestrationV2ThreadReadPosition | undefined,
  visitedAt: string | null | undefined,
) {
  if (position !== undefined) {
    return (
      target.ordinal > position.ordinal ||
      (target.ordinal === position.ordinal && position.before === true)
    );
  }
  return (
    visitedAt === null || (visitedAt !== undefined && Date.parse(target.at) > Date.parse(visitedAt))
  );
}

// An orchestrator's final answer summarizes the intervening agent reports. Reading it
// can advance past an offscreen backlog, unless the reader bookmarked a specific message.
export function orchestratorReadThrough(
  threadId: ThreadId | undefined,
  run:
    | { readonly runId: string; readonly status: string; readonly completedAt: string | null }
    | null
    | undefined,
  position: OrchestrationV2ThreadReadPosition | undefined,
  message:
    | { readonly role: string; readonly runId?: string | null; readonly streaming?: boolean }
    | undefined,
  target: MessageReadTarget | undefined,
) {
  if (
    !threadId ||
    !isOrchestratorThreadId(threadId) ||
    position?.before ||
    run?.status !== "completed" ||
    !run.completedAt ||
    message?.role !== "assistant" ||
    message.runId !== run.runId ||
    message.streaming ||
    target === undefined
  )
    return undefined;
  return { ...target, completedAt: run.completedAt };
}

export function isUnreadHistoryMissing(
  hasMoreHistory: boolean,
  window: Pick<MessageReadWindow, "position" | "since">,
  oldest: MessageReadTarget | undefined,
) {
  if (!hasMoreHistory || oldest === undefined) return false;
  return window.position === undefined
    ? window.since === null ||
        (window.since !== undefined && Date.parse(window.since) < Date.parse(oldest.at))
    : oldest.ordinal > window.position.ordinal;
}

export function unreadGapBefore<Gap extends { readonly ordinal: number }>(
  gaps: ReadonlyArray<Gap> | undefined,
  readOrdinal: number | undefined,
  target: MessageReadTarget | undefined,
): Gap | undefined {
  if (target === undefined) return undefined;
  return gaps?.find(
    (gap) => gap.ordinal > (readOrdinal ?? -Infinity) && gap.ordinal <= target.ordinal,
  );
}

export function readPositionSince(
  position: OrchestrationV2ThreadReadPosition | undefined,
  fallback: string | null | undefined,
) {
  return position?.before === true
    ? new Date(Date.parse(position.at) - 1).toISOString()
    : (position?.at ?? fallback);
}

/** A message can leave the viewport after it has earned a receipt, before it can be sent. */
export function createMessageReadReporter(
  write: (target: MessageReadTarget, resetId?: CommandId) => Promise<boolean>,
) {
  let pending: MessageReadTarget | undefined;
  let earned: MessageReadTarget | undefined;
  let sent: MessageReadTarget | undefined;
  let reset: CommandId | undefined;
  let sentAt = -Infinity;
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  const sameReceipt = (left: MessageReadTarget | undefined, right: MessageReadTarget | undefined) =>
    left?.itemId === right?.itemId && left?.completedAt === right?.completedAt;
  const pause = () => {
    if (dwellTimer !== undefined) clearTimeout(dwellTimer);
    dwellTimer = undefined;
    pending = undefined;
  };
  const resetReporter = () => {
    pause();
    if (sendTimer !== undefined) clearTimeout(sendTimer);
    sendTimer = undefined;
    earned = undefined;
    sent = undefined;
    sentAt = -Infinity;
  };
  const flush = () => {
    if (sendTimer !== undefined) clearTimeout(sendTimer);
    sendTimer = undefined;
    if (earned === undefined || sameReceipt(sent, earned)) return;
    const target = earned;
    sent = target;
    sentAt = Date.now();
    const clearFailed = () => {
      if (sent === target) sent = undefined;
    };
    void write(target, reset).then((accepted) => {
      if (!accepted) clearFailed();
    }, clearFailed);
  };
  const queueReceipt = () => {
    if (sendTimer !== undefined || earned === undefined || sameReceipt(sent, earned)) return;
    sendTimer = setTimeout(flush, Math.max(0, sentAt + MESSAGE_READ_INTERVAL_MS - Date.now()));
  };
  return {
    pause,
    flush,
    finish() {
      flush();
      resetReporter();
    },
    reset: resetReporter,
    earnedOrdinal: (resetId: CommandId | undefined) =>
      reset === resetId ? earned?.ordinal : undefined,
    observe(target: MessageReadTarget | undefined, resetId?: CommandId) {
      if (reset !== resetId) {
        resetReporter();
        reset = resetId;
      }
      queueReceipt();
      if (sameReceipt(target, pending)) return;
      pause();
      if (
        target === undefined ||
        (earned !== undefined &&
          (target.ordinal < earned.ordinal ||
            (target.ordinal === earned.ordinal &&
              (target.completedAt === undefined || sameReceipt(target, earned)))))
      )
        return;
      pending = target;
      dwellTimer = setTimeout(() => {
        pause();
        earned = target;
        queueReceipt();
      }, MESSAGE_READ_DWELL_MS);
    },
  };
}
