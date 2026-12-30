import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { SessionPhase } from "../../types";
import { useStableCallback } from "../../hooks/useStableCallback";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { newThreadId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useComposerDraftStore } from "../../composerDraftStore";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import type { ReviewedMessageEdit } from "@t3tools/client-runtime/state/sent-message-edit";
import { isEditableUserMessage } from "@t3tools/client-runtime/user-message";
import { readLastFinishedRunId } from "@t3tools/client-runtime/state/thread-rewind";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { waitForThreadShell } from "../../state/entities";
import { openRevertConfirm, type PendingRevert } from "./ChatOverlayHosts";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { rewindToMessage, sendTimelineEdit } from "./chatViewSend";
import { makeThreadErrorSetter } from "../ChatView.logic";
interface TimelineRewindInput {
  readonly canEditMessages: boolean;
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly serverProjection: Pick<ThreadStructure, "checkpoints" | "checkpointScopes"> | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly supportsConversationRollback: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableLabel: string | null;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Going back in a thread's timeline: reverting to an earlier turn (restoring that message into
 * the composer) and forking a new thread from a run.
 */
export function useTimelineRewind(input: TimelineRewindInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    serverProjection,
    activeThread,
    timelineMessages,
    phase,
    isSendBusy,
    isRevertingCheckpoint,
    supportsConversationRollback,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    promptRef,
    composerRef,
    composerDraftTarget,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const router = useRouter();
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });

  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const forkThreadFromRun = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });

  const setRewinding = (pending: boolean) => {
    useComposerDraftStore.setState((store) => {
      const keys = new Set(store.rewindingThreadKeys);
      if (pending) keys.add(routeThreadKey);
      else keys.delete(routeThreadKey);
      return { rewindingThreadKeys: keys };
    });
  };

  const onRevertToTurnCount = async (
    turnCount: number,
    messageId: MessageId,
    confirmed?: {
      readonly lastFinishedRunId: RunId | null;
      readonly restoreFiles: boolean;
    },
  ) => {
    const localApi = readLocalApi();
    if (
      !localApi ||
      !activeThread ||
      !input.canEditMessages ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const message = timelineMessages.find((message) => message.id === messageId);
    if (!message || !isEditableUserMessage(message)) return;

    if (!supportsConversationRollback) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "This provider does not support reverting conversation history. Start a new thread instead.",
          ),
        ),
      );
      return;
    }
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        m(
          msg`Reconnect ${{ environment: activeEnvironmentUnavailableLabel }} before reverting checkpoints.`,
        ),
      );
      return;
    }
    if (phase === "running" || isSendBusy) {
      setThreadError(
        activeThread.id,
        m(msg("Interrupt the current turn before reverting checkpoints.")),
      );
      return;
    }
    if (confirmed === undefined) {
      openRevertConfirm(routeThreadKey, {
        turnCount,
        messageId,
        lastFinishedRunId: readLastFinishedRunId(
          appAtomRegistry,
          environmentThreadDetails.stateAtom(routeThreadRef),
        ),
      });
      return;
    }

    setRewinding(true);
    setThreadError(activeThread.id, null);
    const rewind = await rewindToMessage({
      message,
      environmentId,
      routeThreadRef,
      threadId: activeThread.id,
      turnCount,
      lastFinishedRunId: confirmed.lastFinishedRunId,
      restoreFiles: confirmed.restoreFiles,
      // Keep the live checkpoint identity when command context refetches a bounded window.
      checkpoint: findRevertCheckpoint(serverProjection, turnCount),
      draftTarget: composerDraftTarget,
      composerHasPendingAttachments: composerRef.current?.hasPendingAttachments() === true,
      createAssetUrl: createAttachmentAssetUrl,
      revertThreadCheckpoint,
    });
    setRewinding(false);
    if (rewind.error !== null) {
      setThreadError(activeThread.id, rewind.error);
      return;
    }
    if (rewind.prompt !== null && currentRouteThreadKeyRef.current === routeThreadKey) {
      const nextPrompt = rewind.prompt;
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({ prompt: nextPrompt, cursor: nextPrompt.length });
      requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const editAndResend = useStableCallback(async (request: ReviewedMessageEdit) => {
    const { threadRef } = request.edit;
    if (
      !input.canEditMessages ||
      threadRef.environmentId !== environmentId ||
      threadRef.threadId !== routeThreadRef.threadId ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      throw new Error(m(msg("The thread has changed. Select the message again before sending.")));
    }
    if (useComposerDraftStore.getState().rewindingThreadKeys.has(routeThreadKey))
      throw new Error(m(msg("The thread is already rewinding. Wait for it to finish.")));
    const replacing = request.action.kind === "replace";
    if (replacing && isSendBusy)
      throw new Error(m(msg("Wait for the current message to finish sending.")));
    if (replacing) setRewinding(true);
    await sendTimelineEdit(request, m).finally(() => {
      if (replacing) setRewinding(false);
    });
  });
  const onRevertToTurnCountStable = useStableCallback(onRevertToTurnCount);
  const onConfirmRevert = (pending: PendingRevert, restoreFiles: boolean) => {
    void onRevertToTurnCount(pending.turnCount, pending.messageId, {
      lastFinishedRunId: pending.lastFinishedRunId,
      restoreFiles,
    });
  };
  const onConfirmRevertStable = useStableCallback(onConfirmRevert);

  const onForkFromRun = async (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => {
    if (!activeThread || activeEnvironmentUnavailable) return;
    const sourcePathname = (router.state.resolvedLocation ?? router.state.location).pathname;
    const targetThreadId = newThreadId();
    const targetThreadRef = scopeThreadRef(environmentId, targetThreadId);
    const result = await forkThreadFromRun({
      environmentId,
      input: {
        sourceThreadId: input.sourceThreadId,
        targetThreadId,
        runId: input.runId,
        title: m(msg`${{ title: activeThread.title }} fork`),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, m) ?? m(msg("Failed to fork this response.")),
        );
      }
      return;
    }
    const targetThreadReady = await waitForThreadShell(targetThreadRef);
    if (!targetThreadReady) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "The fork was created, but its thread data did not reach this client. Reconnect and try opening it from the sidebar.",
          ),
        ),
      );
      return;
    }
    // The source is the chat on screen; latestLocation also holds a pending navigation away from it.
    if (router.latestLocation.pathname !== sourcePathname) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
  };
  const onForkFromRunStable = useStableCallback(onForkFromRun);
  const onRevertTimelineTurn = (targetTurnCount: number, messageId: MessageId) => {
    void onRevertToTurnCountStable(targetTurnCount, messageId);
  };
  const onRevertTimelineTurnStable = useStableCallback(onRevertTimelineTurn);
  return {
    editAndResend: input.canEditMessages ? editAndResend : undefined,
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
  };
}
