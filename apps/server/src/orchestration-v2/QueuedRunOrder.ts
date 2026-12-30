import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import { openingPromptHoldsQueue } from "./RestartBackgroundNote.ts";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";

export function checkpointSelection(runs: ReadonlyArray<OrchestrationV2Run>) {
  return runs.find(
    (run) =>
      run.status === "queued" &&
      !run.queueHeld &&
      run.queuePosition === 1 &&
      run.queueStartAfter !== undefined,
  );
}

/** A delayed Start cannot decide an earlier prompt's uncertain delivery for the user. */
export function queueSelectionMayResume(
  records: Pick<OrchestrationV2ThreadProjection, "attempts" | "providerTurns" | "turnItems">,
  selection: Pick<NonNullable<OrchestrationV2Run["queueStartAfter"]>, "attemptId" | "runId">,
) {
  const attempt = records.attempts.find((row) => row.id === selection.attemptId);
  return (
    attempt?.runId === selection.runId &&
    // The shared check below decides an unconfirmed prompt, because old Claude CLIs never confirm one.
    (attempt.localPromptTurnId === undefined ||
      attempt.promptDelivery === "confirmed" ||
      attempt.promptDelivery === "unconfirmed") &&
    !openingPromptHoldsQueue(attempt, records.providerTurns, records.turnItems, selection.attemptId)
  );
}

export function selectedQueueRevisions(
  selected: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  const after = selected.queueStartAfter;
  if (!after) return;
  const versions = new Map(after.messages.map(({ id, updatedAt }) => [id, updatedAt]));
  const unchanged = new Set(
    messages
      .filter(
        (message) =>
          !message.sentMessageEdit &&
          versions.get(message.id) === DateTime.formatIso(message.updatedAt),
      )
      .map((message) => message.id),
  );
  return unchanged.has(selected.userMessageId) ? unchanged : undefined;
}

export function withoutQueueStart(run: OrchestrationV2Run) {
  if (!run.queueStartAfter && !run.queueStartFollower) return run;
  const { queueStartAfter: _, queueStartFollower: _follower, ...rest } = run;
  return rest;
}

export function isClientSend(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId"
  >,
) {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined
  );
}

export function isLeadUpdate(message: OrchestrationV2ConversationMessage) {
  return (
    isOrchestratorThreadId(message.threadId) &&
    !isBufferedProviderNotification(message) &&
    (message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.senderThreadId !== undefined)
  );
}

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

// Positions are sort keys. A promoted run keeps its own in case its steer comes back, so nothing may
// number the queue from 1 again while a steer is out. Each run ordinal has room for a million moves
// and then for every steer of a turn, whose items are numbered from `run ordinal * 1_000_000`.
const QUEUE_GAP = 2_000_000;

/** The place behind everything sent so far. */
export const lastQueuePosition = (runOrdinal: number): number => runOrdinal * QUEUE_GAP;

/** The place of a steer that was never queued: behind the runs queued before it, in send order. */
export const steerQueuePosition = (afterRunOrdinal: number, itemOrdinal: number): number =>
  (afterRunOrdinal + 0.5) * QUEUE_GAP + (itemOrdinal % 1_000_000);

const positionOf = (run: OrchestrationV2Run): number => run.queuePosition ?? run.ordinal;

const byQueuePosition = (left: OrchestrationV2Run, right: OrchestrationV2Run): number =>
  positionOf(left) - positionOf(right) || left.ordinal - right.ordinal;

/** Moves a run in front of `next` (`"first"` for the front, `undefined` for the end). Returns changed runs. */
export function moveQueuedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  moving: OrchestrationV2Run,
  next: OrchestrationV2Run | "first" | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const others = runs
    .filter((run) => run.id !== moving.id && (run.status === "queued" || run.queuePosition != null))
    .toSorted(byQueuePosition);
  const index =
    next === "first"
      ? 0
      : next === undefined
        ? others.length
        : others.findIndex((run) => run.id === next.id);
  // Right before `next`, so a steer that is out between `next` and the run ahead of it stays ahead.
  const target = next === "first" || next === undefined ? 0 : positionOf(next) - 1;
  let previous = 0;
  return others.toSpliced(index, 0, moving).flatMap((run) => {
    previous = Math.max(run === moving ? target : positionOf(run), previous + 1);
    return run.queuePosition === previous ? [] : [{ ...run, queuePosition: previous }];
  });
}

export function reorderQueuedRuns(
  { runs, messages }: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  moving: OrchestrationV2Run,
  next: OrchestrationV2Run | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const moved = moveQueuedRun(runs, moving, next);
  if (!moved.some((run) => run.queueStartAfter)) return moved;

  // Moving the selected row invalidates the delayed Start. A person's messages keep running in
  // the new order. Everything else waits for review, even arrivals the move did not touch.
  const positions = new Map(moved.map((run) => [run.id, run]));
  return runs.flatMap((run) => {
    const changed = positions.get(run.id);
    if (run.status !== "queued" || (!changed && run.queueHoldReason === "manual")) {
      return changed ? [changed] : [];
    }
    const row = withoutQueueStart(changed ?? run);
    if (isClientSentRun(run, messages)) return row === run ? [] : [row];
    return [{ ...row, queueHeld: true, queueHoldReason: "manual" as const }];
  });
}

/** Acting on one message never pauses another that a person sent. Only its own hold does. */
export function isClientSentRun(
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  return message !== undefined && isClientSend(message);
}

/** The queue goes back to its ordinary rules, except that rows the Start never approved wait for a person. */
export function afterDroppedStart(
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): OrchestrationV2Run {
  if (run.queueStartAfter || run.queueStartFollower) return withoutQueueStart(run);
  if (run.queueHoldReason === "manual" || isClientSentRun(run, messages)) return run;
  return { ...run, queueHeld: true, queueHoldReason: "manual" };
}

/** Puts one message first. An earlier delayed Start gives way, and only the messages it approved stay free. */
export function moveQueuedRunFirst(
  { runs, messages }: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  moving: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  const moved = moveQueuedRun(runs, moving, "first");
  const waiting = runs.filter((run) => run.status === "queued" && run.id !== moving.id);
  if (!waiting.some((run) => run.queueStartAfter)) return moved;
  const positions = new Map(moved.map((run) => [run.id, run]));
  return [
    withoutQueueStart(positions.get(moving.id) ?? moving),
    ...moved.filter((run) => run.status !== "queued" && run.id !== moving.id),
    ...waiting.map((run) => afterDroppedStart(positions.get(run.id) ?? run, messages)),
  ];
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(byQueuePosition);
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) break;
    ordered.push(next.run);
    next.lane.index += 1;
  }
  if (ordered.length < 2 || !isOrchestratorThreadId(ordered[0]?.threadId ?? "")) return ordered;
  // Preserve manual order among user messages. Provider output already in flight keeps its slot.
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  const input: OrchestrationV2Run[] = [];
  const updates: OrchestrationV2Run[] = [];
  const slots: number[] = [];
  for (const [index, run] of ordered.entries()) {
    const message = messages.get(run.userMessageId);
    if (message === undefined) continue;
    if (isLeadUpdate(message)) updates.push(run);
    else if (isClientSend(message)) input.push(run);
    else continue;
    slots.push(index);
  }
  if (updates.length && input.length) {
    const prioritized = [...input, ...updates];
    for (const [i, slot] of slots.entries()) ordered[slot] = prioritized[i]!;
  }
  return ordered;
}
