import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  findProviderHandoffAtRewindBoundary,
  REWIND_BUSY_MESSAGE,
  REWIND_THREAD_CHANGED_MESSAGE,
  threadChangedSinceRun,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";

import type { CommandId, MessageId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getLocale, msg, mSource, part, plural, type M } from "gt-i18n";

import { translatableError } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";
import type { ThreadOutline, ThreadStructure, ThreadStructureVisibleTurnItem } from "./models.ts";
import { runAtomCommand, squashAtomCommandFailure, type AtomCommandResult } from "./runtime.ts";
import { findRevertCheckpoint } from "./threadCheckpoints.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import type { ThreadHistoryGapSeam, ThreadHistoryMeta } from "./threadHistoryMerge.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";

type ThreadStateAtom = Atom.Atom<{ readonly data: Option.Option<ThreadStructure> }>;
type ThreadCommands = ReturnType<typeof createThreadEnvironmentAtoms>;

export function hasThreadStartCheckpoint(
  projection: ThreadStructure | null,
  hasMoreHistory: boolean,
) {
  if (!projection || !findRevertCheckpoint(projection, 0)) return false;
  // The current fork's marker separates the paged parent prefix from all local runs.
  return (
    !hasMoreHistory ||
    projection.visibleTurnItems.some(
      (row) =>
        row.visibility === "synthetic" &&
        row.item.type === "fork" &&
        row.item.targetThreadId === projection.thread.id,
    )
  );
}

/** A visible predecessor pins a rewind through its provider turn or the first destination handoff. */
export function deriveAvailableRevertTurnCounts(projection: ThreadOutline | null) {
  const available = new Map<RunId | null, number>();
  const providerThread = projection?.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (
    !providerThread?.providerSessionId ||
    providerThread.providerInstanceId !== projection?.thread.modelSelection.instanceId
  )
    return available;
  available.set(null, 0);
  const captured = new Set(
    projection.checkpoints.flatMap((checkpoint) =>
      checkpoint.runId !== null &&
      checkpoint.appRunOrdinal !== null &&
      checkpoint.status !== "stale"
        ? [checkpoint.runId]
        : [],
    ),
  );
  const attemptsById = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const providerTurnsById = new Map<
    OrchestrationV2ProviderTurn["id"],
    OrchestrationV2ProviderTurn
  >();
  const latestTurnByAttempt = new Map<RunAttemptId, OrchestrationV2ProviderTurn>();
  for (const turn of projection.providerTurns) {
    providerTurnsById.set(turn.id, turn);
    if (turn.runAttemptId === null) continue;
    const latest = latestTurnByAttempt.get(turn.runAttemptId);
    if (latest === undefined || turn.ordinal > latest.ordinal) {
      latestTurnByAttempt.set(turn.runAttemptId, turn);
    }
  }
  for (const run of projection.runs) {
    if (
      providerThread.firstRunOrdinal === run.ordinal + 1 &&
      findProviderHandoffAtRewindBoundary(providerThread, run, projection.contextHandoffs)?.delivery
        ?.status === "inline" &&
      findRevertCheckpoint(projection, run.ordinal)?.conversationOnly
    ) {
      available.set(run.id, run.ordinal);
    }
    if (run.activeAttemptId === null || !captured.has(run.id)) continue;
    const attempt = attemptsById.get(run.activeAttemptId);
    const providerTurn =
      latestTurnByAttempt.get(run.activeAttemptId) ??
      (attempt?.providerTurnId == null ? undefined : providerTurnsById.get(attempt.providerTurnId));
    // A ready file checkpoint alone cannot restore the provider conversation.
    if (providerTurn?.providerThreadId === providerThread.id) available.set(run.id, run.ordinal);
  }
  return available;
}

/** A timeline row that can place a run: a message, or the notification that woke the agent. */
export interface RewindTimelineRow {
  readonly runId: RunId | null | undefined;
  readonly ordinal?: number | undefined;
  /** Set for a user message that opened its run; steers cannot be rewound to. */
  readonly openingMessageId?: MessageId | undefined;
}

/**
 * The turn count to rewind to before each message that opened a run. Rows exclude inherited
 * history, which belongs to the source thread. Run ordinals keep increasing after a rewind, so
 * only visible local runs define predecessors.
 */
export function deriveRewindTargets(input: {
  readonly rows: Iterable<RewindTimelineRow>;
  readonly turnCountByRunId: ReadonlyMap<RunId | null, number>;
  readonly historyGaps?: ReadonlyArray<ThreadHistoryGapSeam> | undefined;
  readonly threadStartAvailable: boolean;
  readonly unsettledRunId?: RunId | null | undefined;
}): Map<MessageId, number> {
  const targetByRunId = new Map<RunId, number | undefined>();
  const byMessageId = new Map<MessageId, number>();
  const historyGaps = input.historyGaps ?? [];
  let nextGap = 0;
  let previousRunId: RunId | null = null;
  for (const { ordinal, runId, openingMessageId } of input.rows) {
    if (
      ordinal !== undefined &&
      nextGap < historyGaps.length &&
      ordinal >= historyGaps[nextGap]!.ordinal
    ) {
      while (nextGap < historyGaps.length && ordinal >= historyGaps[nextGap]!.ordinal) nextGap += 1;
      previousRunId = null;
      targetByRunId.clear();
    }
    if (runId == null) continue;
    if (!targetByRunId.has(runId)) {
      targetByRunId.set(
        runId,
        previousRunId === null
          ? nextGap === 0 && input.threadStartAvailable
            ? 0
            : undefined
          : input.turnCountByRunId.get(previousRunId),
      );
      previousRunId = runId;
    }
    if (openingMessageId === undefined || runId === input.unsettledRunId) continue;
    const target = targetByRunId.get(runId);
    if (target !== undefined) byMessageId.set(openingMessageId, target);
  }
  return byMessageId;
}

export function isRunOpeningIntent(intent: string | null | undefined): boolean {
  return intent === "turn_start" || intent === "queued_turn";
}

/** Whether a sent message is the person's own plain text, so an edit can replace all of it. */
export function isEditableUserMessage(
  message: Parameters<typeof resolveUserMessagePresentation>[0] & {
    readonly context?: { readonly records: ReadonlyArray<unknown> } | undefined;
  },
): boolean {
  return (
    message.role === "user" &&
    !message.attachments?.length &&
    !message.context?.records.length &&
    message.text.trim().length > 0 &&
    resolveUserMessagePresentation(message).attribution === null
  );
}

function* rewindRows(
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
): Generator<RewindTimelineRow> {
  for (const { item, visibility } of rows) {
    if (visibility === "inherited") continue;
    const placesRun =
      item.type === "user_message" ||
      item.type === "assistant_message" ||
      item.type === "notification";
    yield {
      ordinal: item.ordinal,
      runId: placesRun ? item.runId : null,
      openingMessageId:
        item.type === "user_message" && isRunOpeningIntent(item.inputIntent)
          ? item.messageId
          : undefined,
    };
  }
}

/** The turn count each editable message rewinds to, by message id. Empty while the thread is busy. */
export type EditableMessages = Readonly<Record<string, number>>;

export const NO_EDITABLE_MESSAGES: EditableMessages = Object.freeze({});

export function deriveEditableMessages(
  projection: ThreadStructure | null,
  visibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  history: Pick<ThreadHistoryMeta, "gaps" | "hasMoreHistory">,
): EditableMessages {
  if (
    projection === null ||
    resolveActiveThreadRun(projection) !== null ||
    projection.runs.some((run) => run.status === "queued")
  )
    return NO_EDITABLE_MESSAGES;
  const turnCountByRunId = deriveAvailableRevertTurnCounts(projection);
  const targets = deriveRewindTargets({
    rows: rewindRows(visibleTurnItems),
    turnCountByRunId,
    historyGaps: history.gaps,
    threadStartAvailable:
      turnCountByRunId.has(null) && hasThreadStartCheckpoint(projection, history.hasMoreHistory),
  });
  const editable: Record<string, number> = {};
  for (const { item } of visibleTurnItems) {
    if (item.type !== "user_message") continue;
    const target = targets.get(item.messageId);
    if (
      target !== undefined &&
      isEditableUserMessage({ ...item, id: item.messageId, role: "user" })
    )
      editable[item.messageId] = target;
  }
  return editable;
}

export function promptLengthError(
  prompt: string,
  resolve: M = mSource,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

/** Why an edited message cannot be sent, or null when it can. */
export function editedMessageError(text: string, resolve: M = mSource): string | null {
  if (isClearComposerCommand(text) || isForkComposerCommand(text) || parseSideChatCommand(text))
    return resolve(msg("Command unavailable in this request."));
  return promptLengthError(text, resolve);
}

const isRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Rewinds that may still finish on the server, so the messages they remove may be gone. */
const unconfirmedRewinds = new WeakSet<object>();

const unconfirmedRewind = () => {
  const error = translatableError(
    msg("The rewind was not confirmed. Check the thread before trying again."),
  );
  unconfirmedRewinds.add(error);
  return error;
};

const threadChanged = () =>
  translatableError(msg("The thread has changed. Select a message to rewind again."));

/** A refusal the host wrote in English, as an error that can be shown in the person's language. */
function translatedRefusal(error: unknown): unknown {
  const text = error instanceof Error ? error.message : undefined;
  if (text === REWIND_THREAD_CHANGED_MESSAGE) return threadChanged();
  if (text === REWIND_BUSY_MESSAGE)
    return translatableError(msg("The thread is already rewinding. Wait for it to finish."));
  return error;
}

/**
 * The newest finished run the thread shows now. Read it when someone starts choosing a rewind and
 * pass it on with their choice: by the time they confirm, another device may have added turns.
 */
export function readLastFinishedRunId(
  registry: AtomRegistry.AtomRegistry,
  threadAtom: ThreadStateAtom,
): RunId | null {
  const runs = Option.getOrNull(registry.get(threadAtom).data)?.runs ?? [];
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

/**
 * Resolves once this request's rewind committed. The host runs one rewind at a time, so the
 * thread's `rollbackRequestId` names the request a rewind belongs to; hosts from before that
 * replace it, and the request it no longer names must not count the other's rewind as its own.
 */
export async function waitForRevertedMessage(
  registry: AtomRegistry.AtomRegistry,
  threadAtom: ThreadStateAtom,
  turnCount: number,
  requestId: CommandId,
  lastFinishedRunId: RunId | null,
  /** Resolves "unanswered" when the reply was lost and only the projection can tell. */
  revert: () => Promise<void | "unanswered">,
  timeoutMs = 120_000,
): Promise<ReadonlyArray<string>> {
  const readProjection = () => Option.getOrNull(registry.get(threadAtom).data);
  const initial = readProjection();
  const providerThreadId = initial?.thread.activeProviderThreadId;
  const initialProviderThread = initial?.providerThreads.find(
    (providerThread) => providerThread.id === providerThreadId,
  );
  const initialProviderThreadIds = new Set(initial?.providerThreads.map((thread) => thread.id));
  // Paging can omit the source run. Rollback commits the entire settled suffix atomically.
  const witness = initial?.runs.find((run) => run.id === lastFinishedRunId);
  if (
    initial == null ||
    witness === undefined ||
    witness.ordinal <= turnCount ||
    threadChangedSinceRun(initial.runs, witness.id)
  )
    throw threadChanged();
  return new Promise<ReadonlyArray<string>>((resolve, reject) => {
    let settled = false;
    let reply: "waiting" | "accepted" | "unanswered" = "waiting";
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      unsubscribe();
      if (error !== undefined) return reject(error);
      const unrestored = readProjection()?.thread.rollbackUnrestored;
      resolve(unrestored?.requestId === requestId ? unrestored.repositories : []);
    };
    const inspect = () => {
      const thread = readProjection();
      if (!thread) return;
      const failure = thread.thread.rollbackFailure;
      if (failure?.requestId === requestId) {
        finish(new Error(failure.message));
        return;
      }
      if (
        thread.providerThreads.some(
          (providerThread) =>
            (providerThread.id === providerThreadId ||
              // Claude resets to a fresh root session when rewinding to thread start.
              ((turnCount === 0 || initialProviderThread?.firstRunOrdinal === turnCount + 1) &&
                providerThread.ownerNodeId === null &&
                providerThread.appThreadId === initial?.thread.id &&
                providerThread.providerInstanceId === initialProviderThread?.providerInstanceId &&
                !initialProviderThreadIds.has(providerThread.id))) &&
            providerThread.lastRunOrdinal === (turnCount === 0 ? null : turnCount),
        ) &&
        thread.runs.some((run) => run.id === witness.id && run.status === "rolled_back")
      ) {
        const committed = thread.thread.rollbackRequestId;
        if (committed === requestId || (committed === undefined && reply === "accepted")) finish();
        else if (reply !== "waiting") finish(unconfirmedRewind());
      }
    };
    unsubscribe = registry.subscribe(threadAtom, inspect);
    // oxlint-disable-next-line effecttsgo/global-timers -- Clients await this promise outside an Effect runtime.
    timeout = globalThis.setTimeout(() => {
      finish(unconfirmedRewind());
    }, timeoutMs);
    Promise.resolve()
      .then(revert)
      .then((outcome) => {
        reply = outcome ?? "accepted";
        inspect();
      }, finish);
  });
}

/**
 * Rewinds the conversation, then sends `resend` when given. With `resend`, throws only while the
 * thread is unchanged: once it is rewound, or may be, the failure comes back as `resendError` so
 * the caller keeps the text.
 */
export async function rewindThread(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadAtom: ThreadStateAtom;
  readonly threadRef: ScopedThreadRef;
  readonly commandId: CommandId;
  readonly turnCount: number;
  /** From `readLastFinishedRunId` when the person started choosing this rewind. */
  readonly lastFinishedRunId: RunId | null;
  readonly restoreFiles: boolean;
  readonly checkpoint: ReturnType<typeof findRevertCheckpoint>;
  readonly revert: (
    value: Parameters<ThreadCommands["revertCheckpoint"]["run"]>[1],
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly resend?: (() => Promise<void>) | undefined;
}): Promise<{ readonly unrestored: ReadonlyArray<string>; readonly resendError?: unknown }> {
  const { checkpoint, commandId, lastFinishedRunId, threadRef, turnCount } = input;
  const rewound = waitForRevertedMessage(
    input.registry,
    input.threadAtom,
    turnCount,
    commandId,
    lastFinishedRunId,
    async () => {
      const result = await input.revert({
        environmentId: threadRef.environmentId,
        input: {
          commandId,
          threadId: threadRef.threadId,
          turnCount,
          restoreFiles: input.restoreFiles,
          ...(lastFinishedRunId === null ? {} : { lastFinishedRunId }),
          ...(checkpoint === undefined
            ? {}
            : { checkpointId: checkpoint.id, scopeId: checkpoint.scopeId }),
        },
      });
      if (result._tag !== "Failure") return;
      if (isLostTransportCause(result.cause)) return "unanswered";
      const error = squashAtomCommandFailure(result);
      if (isRpcUnavailable(error) && error.outcomeUnknown) return "unanswered";
      throw translatedRefusal(error);
    },
  );
  let unrestored: ReadonlyArray<string>;
  try {
    unrestored = await rewound;
  } catch (error) {
    if (input.resend === undefined || !unconfirmedRewinds.has(error as object)) throw error;
    return { unrestored: [], resendError: error };
  }
  try {
    await input.resend?.();
    return { unrestored };
  } catch (error) {
    return { unrestored, resendError: error };
  }
}

const editsInFlight = new Set<string>();

/**
 * Replaces a sent message: rewinds to before it, leaving files alone, and sends the new text.
 * `save` stores the text first, since the rewind removes the message. A thread takes one edit at a
 * time, even after the editor that started it closed.
 */
export async function editAndResendMessage(
  input: Parameters<typeof resendEditedMessage>[0] & { readonly save: () => Promise<void> },
): ReturnType<typeof resendEditedMessage> {
  const key = JSON.stringify([input.threadRef.environmentId, input.threadRef.threadId]);
  if (editsInFlight.has(key))
    throw translatableError(msg("Another edit is still being sent. Wait for it to finish."));
  editsInFlight.add(key);
  try {
    await input.save();
    return await resendEditedMessage(input);
  } finally {
    editsInFlight.delete(key);
  }
}

async function resendEditedMessage(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly details: {
    readonly stateAtom: (ref: ScopedThreadRef) => ThreadStateAtom;
    readonly editableMessagesAtom: (ref: ScopedThreadRef) => Atom.Atom<EditableMessages>;
  };
  readonly commands: Pick<ThreadCommands, "revertCheckpoint" | "startTurn">;
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  /** From `readLastFinishedRunId` when the editor opened. */
  readonly lastFinishedRunId: RunId | null;
  readonly text: string;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly newCommandId: CommandId;
  readonly newMessageId: MessageId;
}): Promise<{ readonly resendError?: unknown }> {
  const { commands, registry, threadRef } = input;
  const threadAtom = input.details.stateAtom(threadRef);
  const projection = Option.getOrNull(registry.get(threadAtom).data);
  const turnCount = registry.get(input.details.editableMessagesAtom(threadRef))[input.messageId];
  if (projection === null || turnCount === undefined) throw threadChanged();
  return rewindThread({
    registry,
    threadAtom,
    threadRef,
    commandId: input.newCommandId,
    turnCount,
    lastFinishedRunId: input.lastFinishedRunId,
    restoreFiles: false,
    checkpoint: findRevertCheckpoint(projection, turnCount),
    revert: (value) =>
      runAtomCommand(registry, commands.revertCheckpoint, value, { reportFailure: false }),
    resend: async () => {
      const result = await runAtomCommand(
        registry,
        commands.startTurn,
        {
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            message: {
              messageId: input.newMessageId,
              role: "user",
              text: input.text,
              attachments: [],
            },
            runtimeMode: input.runtimeMode ?? projection.thread.runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            dispatchMode: "queue",
          },
        },
        { reportFailure: false },
      );
      if (result._tag !== "Failure") return;
      // The reply can be lost after the message arrived.
      const runs = Option.getOrNull(registry.get(threadAtom).data)?.runs;
      if (runs?.some((run) => run.userMessageId === input.newMessageId)) return;
      throw squashAtomCommandFailure(result);
    },
  });
}

/** Whether a draft already holds this text as its own paragraphs, so recovery adds it only once. */
export function draftHoldsText(draft: string, text: string): boolean {
  return `\n\n${draft}\n\n`.includes(`\n\n${text}\n\n`);
}
