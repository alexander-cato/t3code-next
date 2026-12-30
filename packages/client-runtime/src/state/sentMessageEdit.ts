import {
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  type MessageId,
  type RunId,
  type ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isCompactionCommandMessage,
  type SentMessageEditGuard,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  stripAttachmentOnlyBootstrapPrompt,
  collectComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  collectAssistantCitations,
  assistantCitationLabel,
} from "@t3tools/shared/assistantCitations";
import {
  canAmendOpeningPrompt,
  editQueue,
  editRequests,
  editTarget,
  isHeldCorrection,
  isHumanPrompt,
  lastFinishedRunId,
  sameEditTarget,
} from "@t3tools/shared/sentMessageEdit";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";
import { withoutRemovedScreenshots } from "../queuedRunEdit.ts";
import { isEditableQueuedMessage } from "../userMessage.ts";
import { sameData } from "./sameData.ts";
import {
  editReceipt,
  type createSentEditRecovery,
  type SentRevision,
} from "./sentMessageRecovery.ts";
export {
  createSentEditRecovery,
  editReceipt,
  savedEditDescription,
  restoreEditFiles,
  draftFromRevision,
  editRestoreHint,
  editRestoreLabel,
  type EditFileRecovery,
  type RecoverableAttachment,
  type SentRevision,
} from "./sentMessageRecovery.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { translatableError } from "../errors/translatable.ts";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { findRevertCheckpoint } from "./threadCheckpoints.ts";
import type { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import { canEditSentMessages, editedMessageError, rewindThread } from "./threadRewind.ts";
import {
  resolveActiveThreadRun,
  resolveThreadProviderSession,
  runStopRequested,
  threadCanSteer,
} from "./threadWorkflows.ts";

type UserItem = Extract<ThreadStructureTurnItem, { type: "user_message" }>;

export type SentMessageEdit = {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly queuedRunId?: RunId;
  readonly originalText: string;
  readonly recoveredText?: string;
  readonly recoveredCommandId?: CommandId;
  readonly active: SentMessageEditGuard["active"];
  readonly sourceUpdatedAt: string | null;
  readonly attachmentNames: ReadonlyArray<string>;
  readonly lastFinishedRunId: RunId | null;
  readonly turnCount: number | null;
};

type EditView = Omit<SentMessageEditGuard, "delivery">;

type Delivery =
  | {
      readonly kind: "amend";
      readonly runId: RunId;
      readonly queued?: true;
      readonly reviewAsFollowUp?: true;
    }
  | { readonly kind: "replace"; readonly turnCount: number }
  | { readonly kind: "steer"; readonly runId: RunId; readonly providerTurnId: ProviderTurnId }
  | { readonly kind: "queue" }
  | { readonly kind: "followUp"; readonly reason: "history" | "provider" | "finished" | "context" };

export type SentMessageAction =
  | (Delivery & { readonly view: EditView })
  | { readonly kind: "blocked"; readonly reason: string };

export const editActionLabel = (action: SentMessageAction) => {
  switch (action.kind) {
    case "amend":
      if (action.reviewAsFollowUp) return msg("Queue as follow-up");
      return msg("Save edit");
    case "replace":
      return msg("Edit and resend");
    case "steer":
      return msg("Send correction");
    case "queue":
      return msg("Queue correction");
    case "followUp":
      return msg("Send as follow-up");
    case "blocked":
      return msg("Edit message");
  }
};

export function editActionDescription(action: SentMessageAction) {
  switch (action.kind) {
    case "blocked":
      return action.reason;
    case "amend":
      if (action.reviewAsFollowUp)
        return msg(
          "This keeps your revision as a new follow-up instead of targeting the earlier turn. The queue stays paused.",
        );
      if (action.queued) return msg("This updates the queued message. Pending requests stay open.");
      return msg("Only the edited message will reach the provider. The turn will continue.");
    case "replace":
      return msg(
        "This replaces the message and removes later messages from the conversation. Your files stay unchanged.",
      );
    case "steer":
      return msg(
        "The provider may have read the original. Sending a correction keeps both messages and may interrupt a running tool.",
      );
    case "queue":
      return msg(
        "The original message may run first. You can edit or cancel the correction in the queue. Pending requests stay open.",
      );
    case "followUp":
      switch (action.reason) {
        case "provider":
          return msg(
            "This provider or host cannot safely rewind. Your edit will be sent as a new message.",
          );
        case "history":
          return msg(
            "There is no safe rewind point for this message. Your edit will be sent as a new message.",
          );
        case "finished":
          return msg(
            "The turn finished while you were editing. Your edit will be sent as a new message.",
          );
        case "context":
          return msg(
            "This sends a new message with the remaining attachments and references. Earlier messages stay in place.",
          );
      }
  }
}

const changed = {
  kind: "blocked",
  reason: msg("The thread has changed. Select the message again before sending."),
} as const;

function isWritableThread(thread: ThreadStructure["thread"], ref: ScopedThreadRef) {
  return thread.id === ref.threadId && canEditSentMessages(thread);
}

function hasPendingSecret(projection: ThreadStructure) {
  return projection.turnItems.some(
    (item) => item.type === "secret_request" && item.secretStatus === "pending",
  );
}

function sentMessageAction(
  edit: SentMessageEdit,
  projection: ThreadStructure,
  turnCount: number | null | undefined,
  canRewind: boolean,
): SentMessageAction {
  const { thread } = projection;
  if (!isWritableThread(thread, edit.threadRef) || (turnCount === undefined && !edit.queuedRunId))
    return changed;
  const source = sentMessageSource(projection, edit.messageId, edit.queuedRunId);
  if (!source || source.text !== edit.originalText) return changed;
  const sourceUpdatedAt = DateTime.formatIso(source.updatedAt);
  if (edit.sourceUpdatedAt !== null && sourceUpdatedAt !== edit.sourceUpdatedAt) return changed;
  const active = resolveActiveThreadRun(projection);
  const finished = lastFinishedRunId(projection.runs);
  const requestIds = editRequests(projection.runtimeRequests);
  const view: EditView = {
    sourceMessageId: edit.messageId,
    sourceRunId: source.runId,
    sourceUpdatedAt,
    active: editTarget(active),
    lastFinishedRunId: finished,
    queuedRunIds: editQueue(projection.runs),
    requestIds,
    modelSelection: thread.modelSelection,
    interactionMode: thread.interactionMode,
    runtimeMode: thread.runtimeMode,
  };
  // A question can own the composer. An independent queue edit never changes delivery.
  if (edit.queuedRunId) {
    const run = projection.runs.find((row) => row.id === edit.queuedRunId);
    const message = projection.messages.find((row) => row.id === edit.messageId);
    return {
      kind: "amend",
      queued: true,
      runId: edit.queuedRunId,
      view,
      ...(run && isHeldCorrection(run, message) ? { reviewAsFollowUp: true as const } : {}),
    };
  }
  // An optimistic message can get its own run id after the editor opens.
  const started =
    edit.active === null &&
    active !== null &&
    source.runId === active.id &&
    active.userMessageId === edit.messageId;
  const originalRun = active ?? projection.runs.find((run) => run.id === edit.active?.id) ?? null;
  if (
    (!started && !sameEditTarget(originalRun, edit.active)) ||
    (finished !== edit.lastFinishedRunId && finished !== edit.active?.id)
  )
    return changed;
  if (projection.runs.some((run) => run.status === "queued" && run.queueHeld)) {
    return { kind: "blocked", reason: msg("Resume the paused queue before sending this edit.") };
  }
  if (runStopRequested(projection, active?.id) || active?.cancelledStartAttemptId != null) {
    return {
      kind: "blocked",
      reason: msg("Wait for the current turn to stop before sending this edit."),
    };
  }
  if (hasPendingSecret(projection) || (!active && requestIds.length)) {
    return {
      kind: "blocked",
      reason: msg("Resolve the pending request before sending this edit."),
    };
  }
  if (
    active &&
    active.id === source.runId &&
    !requestIds.length &&
    modelSelectionsEqual(thread.modelSelection, active.modelSelection)
  ) {
    const opener = projection.messages.find((message) => message.id === active.userMessageId);
    const attempt = projection.attempts.find((row) => row.id === active.activeAttemptId);
    if (opener && opener.id === edit.messageId && canAmendOpeningPrompt(active, attempt, opener))
      return { kind: "amend", runId: active.id, view };
    const turn = projection.providerTurns.find(
      (row) =>
        row.runAttemptId === active.activeAttemptId &&
        row.nodeId === active.rootNodeId &&
        row.status === "running",
    );
    const turns = resolveThreadProviderSession(projection)?.capabilities.turns;
    if (
      active.status === "running" &&
      turn &&
      turns?.supportsActiveSteering &&
      turns.supportsTargetedSteering &&
      (!source.attachments.length || turns.activeSteeringAcceptsAttachments !== false) &&
      threadCanSteer(projection, {
        activeRunId: active.id,
        compactCommandIsActive: !!opener && isCompactionCommandMessage(opener),
        compactionRunning: projection.turnItems.some(
          (item) =>
            item.type === "compaction" && item.runId === active.id && item.status === "running",
        ),
      })
    )
      return { kind: "steer", runId: active.id, providerTurnId: turn.id, view };
  }
  if (
    active &&
    resolveThreadProviderSession(projection)?.capabilities.turns.supportsQueuedMessages === false
  ) {
    return {
      kind: "blocked",
      reason: msg("This provider cannot queue corrections. Wait for the turn to finish."),
    };
  }
  if (active) return { kind: "queue", view };
  if (view.queuedRunIds.length)
    return {
      kind: "blocked",
      reason: msg("Wait for the next queued message to start before sending this edit."),
    };
  // Finishing a turn or loading more history must never turn a correction into a rewind.
  if (edit.active !== null) return { kind: "followUp", reason: "finished", view };
  if (source.attachments.length || source.context?.records.length)
    return { kind: "followUp", reason: "context", view };
  if (!canRewind) return { kind: "followUp", reason: "provider", view };
  if (turnCount === null || turnCount !== edit.turnCount || edit.lastFinishedRunId === null)
    return { kind: "followUp", reason: "history", view };
  return { kind: "replace", turnCount, view };
}

function sentMessageSource(projection: ThreadStructure, messageId: MessageId, queuedRunId?: RunId) {
  if (queuedRunId) {
    if (
      !projection.runs.some(
        (run) =>
          run.id === queuedRunId && run.userMessageId === messageId && run.status === "queued",
      )
    )
      return undefined;
    return projection.messages.find(
      (row) => row.id === messageId && row.runId === queuedRunId && isEditableQueuedMessage(row),
    );
  }
  const source = projection.visibleTurnItems.findLast(
    ({ item, visibility }) =>
      visibility === "local" && item.type === "user_message" && item.messageId === messageId,
  )?.item;
  if (source?.type !== "user_message") return undefined;
  // A provider receipt changes the timeline item timestamp without changing the prompt.
  const message = projection.messages.find((row) => row.id === messageId);
  if (message && (message.text !== source.text || !isHumanPrompt(message))) return undefined;
  return message ? { ...source, updatedAt: message.updatedAt } : source;
}

export function createSentMessageEditor(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly recovery: ReturnType<typeof createSentEditRecovery>;
  readonly details: Pick<
    ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    "stateAtom" | "statusAtom" | "quietThreadAtom" | "editableMessagesAtom"
  >;
  readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly sessionStateAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly connectionPhaseAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
}) {
  const { registry, details, recovery } = input;
  return {
    watchRecovery(threadRef: ScopedThreadRef) {
      void recovery.load().catch(() => {});
      const unsubscribe = recovery.subscribe();
      const receipt = Atom.make((get) => {
        const revision = recovery.forThread(get(recovery.pending), threadRef);
        if (!revision) return null;
        const projection = get(details.quietThreadAtom(threadRef))?.projection;
        const state = projection && editReceipt(projection, revision);
        return state && state !== revision.state ? ({ revision, state } as const) : null;
      }).pipe(Atom.withEquality(sameData));
      const stop = registry.subscribe(
        receipt,
        (value) => {
          if (!value) return;
          const { revision, state } = value;
          void (
            state === "accepted" ? recovery.dismiss(revision) : recovery.mark(revision, state)
          ).catch(() => {});
        },
        { immediate: true },
      );
      return () => {
        stop();
        unsubscribe?.();
      };
    },
    open(
      threadRef: ScopedThreadRef,
      messageId: MessageId,
      originalText: string,
      queuedRunId?: RunId,
    ): SentMessageEdit {
      const state = details.stateAtom(threadRef);
      const thread = Option.getOrNull(registry.get(state).data);
      const source = thread && sentMessageSource(thread, messageId, queuedRunId);
      const saved = recovery.forThread(registry.get(recovery.pending), threadRef);
      const sourceUpdatedAt = source ? DateTime.formatIso(source.updatedAt) : null;
      return {
        threadRef,
        messageId,
        originalText,
        ...(queuedRunId ? { queuedRunId } : {}),
        active: editTarget(thread ? resolveActiveThreadRun(thread) : null),
        sourceUpdatedAt,
        ...(saved &&
        saved.guard.sourceMessageId === messageId &&
        saved.guard.sourceUpdatedAt === sourceUpdatedAt
          ? {
              recoveredText: saved.text,
              ...(saved.state === "retryable" ? { recoveredCommandId: saved.commandId } : {}),
            }
          : {}),
        attachmentNames: source
          ? retainedMessageContext(source, "").attachments.map((attachment) => attachment.name)
          : [],
        lastFinishedRunId: thread ? lastFinishedRunId(thread.runs) : null,
        turnCount: registry.get(details.editableMessagesAtom(threadRef))[messageId] ?? null,
      };
    },
    actionAtom(edit: SentMessageEdit) {
      const { threadRef, messageId } = edit;
      const { environmentId } = threadRef;
      return Atom.make((get): SentMessageAction => {
        if (
          get(input.connectionPhaseAtom(environmentId)) !== "connected" ||
          get(details.statusAtom(threadRef)) !== "live"
        )
          return {
            kind: "blocked",
            reason: msg("Wait for this thread to reconnect and sync before sending."),
          };
        const session = get(input.sessionStateAtom(environmentId));
        if (
          session._tag !== "Success" ||
          !sessionGrantsScope(session.value, AuthOrchestrationOperateScope)
        )
          return {
            kind: "blocked",
            reason: msg("You do not have permission to send messages in this thread."),
          };
        const projection = get(details.quietThreadAtom(threadRef))?.projection;
        if (!projection) return changed;
        const config = get(input.configValueAtom(environmentId));
        if (!config?.environment.capabilities.guardedMessageEdit)
          return { kind: "blocked", reason: msg("Update CCode on the host to send edits safely.") };
        const provider = config.providers.find(
          (entry) => entry.instanceId === projection.thread.modelSelection.instanceId,
        );
        if (!provider)
          return { kind: "blocked", reason: msg("This thread’s provider is unavailable.") };
        const canRewind =
          config?.environment.capabilities.guardedRewind === true &&
          provider.supportsConversationRollback !== false;
        return sentMessageAction(
          edit,
          projection,
          get(details.editableMessagesAtom(threadRef))[messageId],
          canRewind,
        );
      }).pipe(Atom.withEquality(sameData), Atom.setIdleTTL(0));
    },
  };
}

/** Keep structured links intact without asking someone to edit an encoded URL. */
export function sentMessageDraft(original: string, recovered?: string) {
  const text = stripAttachmentOnlyBootstrapPrompt(original);
  const links = [
    ...collectComposerContextReferences(text),
    ...collectAssistantCitations(text).map((link) => ({
      ...link,
      label: assistantCitationLabel(link.citation),
    })),
  ].sort((left, right) => left.start - right.start);
  if (!links.length) return { text: recovered ?? text, restore: (edited: string) => edited.trim() };
  let cursor = 0;
  let draft = "";
  const labels = new Map<string, string>();
  // A file and a quote can have the same label, and the user may reorder them.
  const plain =
    links.map((link, i) => text.slice(links[i - 1]?.end ?? 0, link.start)).join(" ") +
    text.slice(links.at(-1)?.end ?? 0);
  for (const link of links) {
    const label = link.label.replaceAll("[", "［").replaceAll("]", "］");
    let token = `[${label}]`;
    let index = 1;
    while (labels.has(token) || plain.includes(token)) token = `[${label} ${++index}]`;
    labels.set(token, link.source);
    draft += text.slice(cursor, link.start) + token;
    cursor = link.end;
  }
  return {
    text:
      recovered === undefined
        ? draft + text.slice(cursor)
        : [...labels].reduce(
            (prompt, [token, source]) => prompt.replaceAll(source, () => token),
            recovered,
          ),
    restore(edited: string) {
      return edited
        .replace(/\[[^[\]\n]*\]/gu, (token) => {
          return labels.get(token) ?? token;
        })
        .trim();
    },
  };
}

export function retainedMessageContext(
  source: Pick<UserItem, "text" | "attachments" | "context">,
  text: string,
) {
  const { context, attachments } = source;
  if (!context) return { attachments };
  const removed = new Set(
    collectComposerContextReferences(source.text).map((ref) => ref.contextId),
  );
  for (const ref of collectComposerContextReferences(text)) removed.delete(ref.contextId);
  const records = withoutRemovedScreenshots(
    context.records.filter((record) => !removed.has(record.contextId)),
  );
  const dropped = new Set(
    context.records.flatMap((record) =>
      removed.has(record.contextId) && "attachmentId" in record ? [record.attachmentId] : [],
    ),
  );
  for (const record of records) if ("attachmentId" in record) dropped.delete(record.attachmentId);
  return {
    attachments: attachments.filter((file) => !dropped.has(file.id)),
    context: { ...context, records },
  };
}

export interface ReviewedMessageEdit {
  readonly edit: SentMessageEdit;
  readonly action: SentMessageAction;
  readonly actionAtom: Atom.Atom<SentMessageAction>;
  readonly text: string;
}

const editsInFlight = new Set<string>();
const retryableEdits = new WeakMap<SentMessageEdit, CommandId>();

/** One submission per thread, including the time spent saving and waiting for a rewind. */
export async function editAndResendMessage(
  input: ReviewedMessageEdit & {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly details: Pick<ReturnType<typeof createEnvironmentThreadDetailAtoms>, "stateAtom">;
    readonly commands: Pick<
      ReturnType<typeof createThreadEnvironmentAtoms>,
      "revertCheckpoint" | "startTurn" | "editQueuedRun"
    >;
    readonly newCommandId: CommandId;
    readonly newMessageId: MessageId;
    readonly creationSource: "web" | "mobile";
    readonly save: ReturnType<typeof createSentEditRecovery>["save"];
  },
): Promise<{ readonly resendError?: unknown }> {
  const { registry, commands, edit, action, text } = input;
  const { threadRef, messageId } = edit;
  const key = JSON.stringify([threadRef.environmentId, threadRef.threadId]);
  if (editsInFlight.has(key))
    throw translatableError(msg("Another edit is still being sent. Wait for it to finish."));
  editsInFlight.add(key);
  let settle: Awaited<ReturnType<typeof input.save>> | undefined;
  let state: SentRevision["state"] = "retryable";
  let accepted = false;
  try {
    if (action.kind === "blocked") throw translatableError(action.reason);
    if (!text.trim()) throw translatableError(msg("Enter a message."));
    const invalid = editedMessageError(text);
    if (invalid !== null) throw new Error(invalid);
    const threadAtom = input.details.stateAtom(threadRef);
    const read = () => Option.getOrNull(registry.get(threadAtom).data);
    const projection = read();
    if (!projection || !isWritableThread(projection.thread, threadRef))
      throw translatableError(changed.reason);
    const source = sentMessageSource(projection, messageId, edit.queuedRunId);
    if (
      !source ||
      source.text !== edit.originalText ||
      DateTime.formatIso(source.updatedAt) !== action.view.sourceUpdatedAt
    )
      throw translatableError(changed.reason);
    const payload = retainedMessageContext(source, text);
    const delivery: SentMessageEditGuard["delivery"] =
      action.kind === "replace"
        ? { kind: action.kind, turnCount: action.turnCount, rollbackRequestId: input.newCommandId }
        : action.kind === "steer"
          ? { kind: action.kind, providerTurnId: action.providerTurnId }
          : { kind: action.kind };
    const guard = { ...action.view, delivery };
    const revision: SentRevision = {
      threadRef,
      commandId:
        action.kind === "replace"
          ? CommandId.make(`edit:${input.newMessageId}`)
          : input.newCommandId,
      messageId: action.kind === "amend" ? messageId : input.newMessageId,
      guard,
      text,
      ...payload,
    };
    settle = await input.save(revision, retryableEdits.get(edit) ?? edit.recoveredCommandId);
    const current = registry.get(input.actionAtom);
    if (current.kind === "blocked") throw translatableError(current.reason);
    if (!sameData(current, action)) throw translatableError(changed.reason);
    const send = async () => {
      if (action.kind === "replace") {
        const latest = read();
        if (
          !latest ||
          !isWritableThread(latest.thread, threadRef) ||
          hasPendingSecret(latest) ||
          editRequests(latest.runtimeRequests).length ||
          latest.thread.rollbackRequestId !== input.newCommandId ||
          !modelSelectionsEqual(guard.modelSelection, latest.thread.modelSelection) ||
          latest.runs.some((run) => run.status !== "rolled_back" && run.ordinal > action.turnCount)
        )
          throw translatableError(changed.reason);
      }
      const common = {
        commandId: revision.commandId,
        threadId: threadRef.threadId,
        sentMessageEdit: guard,
      };
      state = "unconfirmed";
      const result =
        action.kind === "amend"
          ? await runAtomCommand(
              registry,
              commands.editQueuedRun,
              {
                environmentId: threadRef.environmentId,
                input: {
                  ...(action.queued
                    ? {
                        commandId: revision.commandId,
                        threadId: threadRef.threadId,
                        expectedUpdatedAt: guard.sourceUpdatedAt,
                        ...(action.reviewAsFollowUp ? { reviewAsFollowUp: true as const } : {}),
                      }
                    : common),
                  runId: action.runId,
                  text,
                  edit: { messageId, ...payload },
                },
              },
              { reportFailure: false },
            )
          : await runAtomCommand(
              registry,
              commands.startTurn,
              {
                environmentId: threadRef.environmentId,
                input: {
                  ...common,
                  creationSource: input.creationSource,
                  message: { messageId: revision.messageId, role: "user", text, ...payload },
                  runtimeMode: guard.runtimeMode,
                  interactionMode: guard.interactionMode,
                  resendAfterSocketLoss: false,
                  dispatchMode:
                    action.kind === "steer"
                      ? { type: "steer_active", targetRunId: action.runId }
                      : "queue",
                },
              },
              { reportFailure: false },
            );
      if (
        result._tag === "Failure" &&
        !isAtomCommandOutcomeUnknown(result) &&
        !isAtomCommandInterrupted(result)
      ) {
        state = "retryable";
        throw squashAtomCommandFailure(result);
      }
      const receipt = editReceipt(read(), revision);
      if (receipt === "accepted" || (result._tag === "Success" && action.kind !== "steer")) {
        accepted = true;
        return;
      }
      if (receipt === "retryable") {
        state = "retryable";
        throw translatableError(
          msg("The provider declined the correction. Review your edit and try again."),
        );
      }
      if (receipt === "awaitingReceipt" || (result._tag === "Success" && !receipt)) {
        state = "awaitingReceipt";
        return;
      }
      return translatableError(
        msg("Delivery is unconfirmed. Check the thread before trying again."),
      );
    };
    if (action.kind !== "replace") {
      const resendError = await send();
      return resendError ? { resendError } : {};
    }
    const rewind = await rewindThread({
      registry,
      threadAtom,
      threadRef,
      commandId: input.newCommandId,
      sentMessageEdit: guard,
      turnCount: action.turnCount,
      lastFinishedRunId: edit.lastFinishedRunId,
      restoreFiles: false,
      checkpoint: findRevertCheckpoint(projection, action.turnCount),
      revert: (value) =>
        runAtomCommand(registry, commands.revertCheckpoint, value, { reportFailure: false }),
      resend: async () => {
        const error = await send();
        if (error) throw error;
      },
    });
    if (rewind.resendError !== undefined) state = "unconfirmed";
    return rewind;
  } finally {
    // A cleanup failure must not turn an acknowledged send into a retry.
    if (settle && !accepted && state === "retryable")
      retryableEdits.set(
        edit,
        action.kind === "replace"
          ? CommandId.make(`edit:${input.newMessageId}`)
          : input.newCommandId,
      );
    await settle?.(accepted, state).catch(() => {});
    editsInFlight.delete(key);
  }
}
