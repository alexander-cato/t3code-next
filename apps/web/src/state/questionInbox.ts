import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { questionAnswerModel } from "@t3tools/client-runtime/state/thread-requests";
import * as Atom from "effect/reactivity/Atom";
import {
  createQuestionInbox,
  type QuestionDrafts,
} from "@t3tools/client-runtime/state/question-inbox";
import { notifyIfDraftWorkPending } from "../components/chat/pendingDraftWork";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "../pendingUserInput";
import {
  hasActiveVoiceInputForQuestionRequest,
  prepareQuestionAnswer,
  questionAttachmentDraftId,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "../questionAttachments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { queuedRunEdits } from "./queuedRunEdits";
import { readEnvironmentScope } from "./session";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";

export const questionInbox = createQuestionInbox(
  appAtomRegistry,
  environmentThreadShells,
  environmentThreadDetails,
  threadEnvironment,
  readEnvironmentScope,
  {
    model(ref, request) {
      if (queuedRunEdits.get(scopedThreadKey(ref))) return undefined;
      const saved = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection.thread
        .modelSelection;
      const draft = useComposerDraftStore.getState().getComposerDraft(ref);
      const pick =
        draft?.modelSelectionExplicit && draft.activeProvider
          ? draft.modelSelectionByProvider[draft.activeProvider]
          : undefined;
      return questionAnswerModel(request, saved, pick).modelSelection;
    },

    drafts: Atom.writable<QuestionDrafts, QuestionDrafts>(
      (get) => {
        get.addFinalizer(usePendingUserInputAnswers.subscribe((next) => get.setSelf(next)));
        return usePendingUserInputAnswers.getState();
      },
      (_, next) => usePendingUserInputAnswers.setState(next, true),
    ),
    setAside(ref, request, question, text) {
      const { environmentId, threadId } = ref;
      const target = questionAttachmentDraftId(
        environmentId,
        threadId,
        request.requestId,
        question.id,
      );
      if (
        notifyIfDraftWorkPending(target) ||
        (useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0 ||
        hasActiveVoiceInputForQuestionRequest(
          environmentId,
          threadId,
          request.requestId,
          request.questions,
        ) ||
        setQuestionAttachmentsAside(target, ref, ref) === null
      )
        return false;
      if (text?.trim()) {
        const store = useComposerDraftStore.getState();
        const prompt = store.getComposerDraft(ref)?.prompt ?? "";
        store.setPrompt(ref, carryDisplacedCustomAnswerIntoPrompt(prompt, text));
        store.addThreadContexts(
          ref,
          threadContextsReferencedByAnswer(
            text,
            store.getComposerDraft(target)?.threadContexts ?? [],
          ),
          { appendReference: false },
        );
      }
      return true;
    },
    prepare(ref, request, answers) {
      if (
        hasActiveVoiceInputForQuestionRequest(
          ref.environmentId,
          ref.threadId,
          request.requestId,
          request.questions,
        )
      )
        return null;
      return prepareQuestionAnswer(ref, request, answers);
    },
  },
);

export const decisionInboxOpen = Atom.make(false).pipe(Atom.keepAlive);
export function openDecisionInbox() {
  appAtomRegistry.set(decisionInboxOpen, true);
}
