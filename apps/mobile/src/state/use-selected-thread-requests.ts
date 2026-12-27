import { prepareMobileAnswer, questionInbox, useQuestionDrafts } from "./questionInbox";
import * as Dialog from "../components/ui/Dialog";
import { useMessages, msg } from "gt-react-native";

import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import {
  appendUnsentQuestionAttachments,
  moveQuestionAttachmentsToThread,
  resolveQuestionImagePreparations,
} from "./question-attachment-preparation";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  clearComposerDraft,
  getComposerDraftSnapshot,
  questionAttachmentDraftsAtom,
  setComposerDraftText,
} from "./use-composer-drafts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  type PendingThreadRequests,
  type ThreadUserInputQuestion,
  appendUnsentAnswers,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  resolvedQuestionDraftKeys,
  seedUserInputDraftAnswers,
  unsentCustomAnswers,
  userInputDraftKey,
  userInputBlocksRun,
} from "@t3tools/client-runtime/state/thread-requests";

import { environmentThreadDetails, threadEnvironment } from "./threads";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { appAtomRegistry } from "./atom-registry";
import { useSelectedThreadPendingRequests } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { useAtomCommand } from "./use-atom-command";
import { readEnvironmentScope } from "./session";

const EMPTY_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

const userInputDraftsByRequestKeyAtom = questionInbox.draftsAtom;

// Writes start from the suggested answer the user was looking at.
function seededDraft(
  drafts: Record<string, PendingUserInputDraftAnswer> | undefined,
  question: ThreadUserInputQuestion,
): PendingUserInputDraftAnswer | undefined {
  return seedUserInputDraftAnswers([question], drafts ?? {})[question.id];
}

/** Returns the typed answer text the option replaced, "" when none. */
function setUserInputDraftOption(
  requestKey: string,
  question: ThreadUserInputQuestion,
  value: string,
): string {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const draft = seededDraft(current[requestKey], question);
  const next = togglePendingUserInputOptionSelection(question, draft, value);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: { ...current[requestKey], [question.id]: next },
  });
  return displacedCustomAnswer(draft, next);
}

function setUserInputDraftCustomAnswer(
  requestKey: string,
  question: ThreadUserInputQuestion,
  customAnswer: string,
): void {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: {
      ...current[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        question,
        seededDraft(current[requestKey], question),
        customAnswer,
      ),
    },
  });
}

/** Drops a thread's answer and attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<RuntimeRequestId>,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId> = [],
): void {
  const drafts = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const prunedDrafts = pruneResolvedUserInputDrafts(
    drafts,
    environmentId,
    threadId,
    pendingRequestIds,
  );
  if (prunedDrafts !== drafts) appAtomRegistry.set(userInputDraftsByRequestKeyAtom, prunedDrafts);

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const attachmentDrafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const counts = { ...appAtomRegistry.get(questionAttachmentPreparationAtom) };
  let changed = false;
  const resolved = resolvedQuestionDraftKeys(
    new Set([...Object.keys(attachmentDrafts), ...Object.keys(counts)]),
    prefix,
    pendingRequestIds,
  );
  const discard = new Set(resolvedQuestionDraftKeys(resolved, prefix, unansweredRequestIds));
  const threadKey = scopedThreadKey(environmentId, threadId);
  for (const key of resolved) {
    resolveQuestionImagePreparations(key, discard.has(key) ? null : threadKey);
    if (attachmentDrafts[key]) clearComposerDraft(key);
    if (key in counts) {
      delete counts[key];
      changed = true;
    }
  }
  if (changed) appAtomRegistry.set(questionAttachmentPreparationAtom, counts);
}

/**
 * A question closed by Stop, a provider timeout or a dismissal never sent
 * its typed answers or attachments, so they move to the thread's own draft before pruning.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  if (unansweredRequestIds.length === 0) return;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const unsentAnswers = unsentCustomAnswers(
    appAtomRegistry.get(userInputDraftsByRequestKeyAtom),
    environmentId,
    threadId,
    unansweredRequestIds,
  );
  if (unsentAnswers.length > 0) {
    setComposerDraftText(
      threadKey,
      appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, unsentAnswers),
    );
  }

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const drafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(Object.keys(drafts), prefix, unansweredRequestIds),
  );
  const attachments = Object.entries(drafts).flatMap(([key, draft]) =>
    otherRequestKeys.has(key) ? [] : draft.attachments,
  );
  // Whatever the caps rejected here would be deleted.
  appendUnsentQuestionAttachments(threadKey, attachments, { uncapped: true });
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests that resolved meanwhile.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
  pruneResolvedRequestDrafts(environmentId, threadId, pendingRequestIds, unansweredRequestIds);
});

/**
 * Drops `answeredRequestId`'s drafts as soon as the server accepts the
 * response, before the projection push that resolves it lands.
 */
function collectAnsweredRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  answeredRequestId: RuntimeRequestId,
) {
  const current = appAtomRegistry.get(
    environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
  );
  // Missing detail is not resolution.
  if (current === null) return;
  pruneResolvedRequestDrafts(
    environmentId,
    threadId,
    [...current.approvals, ...current.userInputs]
      .map((request) => request.requestId)
      .filter((requestId) => requestId !== answeredRequestId),
  );
}

export function useSelectedThreadRequests() {
  const m = useMessages();
  const respondToApproval = useAtomCommand(
    threadEnvironment.respondToApproval,
    "thread approval response",
  );
  const { selectedThread: selectedThreadShell } = useThreadSelection();
  const pendingRequests = useSelectedThreadPendingRequests();
  const userInputDraftsByRequestKey = useAtomValue(userInputDraftsByRequestKeyAtom);
  const userInputResponsesInFlight = useRef(new Set<string>());
  const [respondingApprovalId, setRespondingApprovalId] = useState<RuntimeRequestId | null>(null);
  const [respondingUserInputId, setRespondingUserInputId] = useState<RuntimeRequestId | null>(null);

  const activePendingApprovals = pendingRequests?.approvals ?? EMPTY_PENDING_REQUESTS.approvals;
  const activePendingApproval = activePendingApprovals[0] ?? null;
  const activePendingUserInputs =
    pendingRequests?.userInputs.filter((request) => !request.decisionCard) ??
    EMPTY_PENDING_REQUESTS.userInputs;
  const activePendingUserInput = activePendingUserInputs[0] ?? null;
  const activePendingUserInputDrafts = useQuestionDrafts(
    selectedThreadShell
      ? { environmentId: selectedThreadShell.environmentId, threadId: selectedThreadShell.id }
      : null,
    activePendingUserInput,
    activePendingUserInput && selectedThreadShell
      ? userInputDraftsByRequestKey[
          userInputDraftKey(
            selectedThreadShell.environmentId,
            selectedThreadShell.id,
            activePendingUserInput.requestId,
          )
        ]
      : undefined,
  );
  const activePendingUserInputAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingUserInputDrafts)
    : null;

  const onSelectUserInputOption = (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => {
    if (!selectedThreadShell) {
      return;
    }

    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    // The option replaces the custom answer, which can be attachments alone. Left on the
    // question they would be sent with the option, so they move to the thread's own draft,
    // and the option is not taken while they cannot: still being prepared, or no room.
    if (question.allowCustomAnswer !== false) {
      const key = questionAttachmentDraftKey(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) {
        Dialog.alert(m(msg("Attachments are not ready")));
        return;
      }
      if (
        !moveQuestionAttachmentsToThread(
          key,
          scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id),
        )
      ) {
        Dialog.alert(m(msg("Too many attachments")));
        return;
      }
    }
    // The typed text is the user's own words: keep it in the thread's draft, not nowhere.
    const displaced = setUserInputDraftOption(requestKey, question, value);
    if (displaced) {
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      setComposerDraftText(
        threadKey,
        appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, [displaced]),
      );
    }
  };

  const onChangeUserInputCustomAnswer = (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => {
    const question = activePendingUserInputs
      .find((request) => request.requestId === requestId)
      ?.questions.find((entry) => entry.id === questionId);
    if (!selectedThreadShell || !question) {
      return;
    }

    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    setUserInputDraftCustomAnswer(requestKey, question, customAnswer);
  };

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (
      !selectedThreadShell ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (
      activePendingApprovals.find((approval) => approval.requestId === requestId)
        ?.responseCapability !== "live"
    ) {
      return;
    }

    setRespondingApprovalId(requestId);
    const result = await respondToApproval({
      environmentId: selectedThreadShell.environmentId,
      input: {
        threadId: selectedThreadShell.id,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    });
    setRespondingApprovalId((current) => (current === requestId ? null : current));
    return result;
  };

  const onSubmitUserInput = async () => {
    if (
      !selectedThreadShell ||
      !activePendingUserInput ||
      activePendingUserInput.responseCapability === "not_resumable" ||
      !activePendingUserInputAnswers ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    const responseKey = questionAttachmentDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      activePendingUserInput.requestId,
      "",
    );
    if (userInputResponsesInFlight.current.has(responseKey)) return;
    const ready = prepareMobileAnswer(
      { environmentId: selectedThreadShell.environmentId, threadId: selectedThreadShell.id },
      activePendingUserInput,
      activePendingUserInputAnswers,
      m,
    );
    if (!ready) return;
    userInputResponsesInFlight.current.add(responseKey);
    setRespondingUserInputId(activePendingUserInput.requestId);
    const result = await questionInbox
      .actions(
        { environmentId: selectedThreadShell.environmentId, threadId: selectedThreadShell.id },
        activePendingUserInput,
      )
      .sendPrepared(ready.answers, ready.attachments);
    userInputResponsesInFlight.current.delete(responseKey);
    setRespondingUserInputId((current) =>
      current === activePendingUserInput.requestId ? null : current,
    );
    if (result?._tag === "Success") {
      collectAnsweredRequestDrafts(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        activePendingUserInput.requestId,
      );
    }
    return result;
  };

  const onDismissUserInput = async () => {
    if (
      !selectedThreadShell ||
      !activePendingUserInput ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    setRespondingUserInputId(activePendingUserInput.requestId);
    const result = await questionInbox
      .actions(
        { environmentId: selectedThreadShell.environmentId, threadId: selectedThreadShell.id },
        activePendingUserInput,
      )
      .dismiss();
    setRespondingUserInputId((current) =>
      current === activePendingUserInput.requestId ? null : current,
    );
    return result;
  };

  return {
    activePendingApproval,
    activePendingApprovals,
    activePendingUserInput,
    /** Any open question the run waits on, not only the one the composer shows. */
    blockingUserInputPending: activePendingUserInputs.some(userInputBlocksRun),
    activePendingUserInputDrafts,
    activePendingUserInputAnswers,
    respondingApprovalId,
    respondingUserInputId,
    onRespondToApproval,
    onSelectUserInputOption,
    onChangeUserInputCustomAnswer,
    onSubmitUserInput,
    onDismissUserInput,
  };
}
