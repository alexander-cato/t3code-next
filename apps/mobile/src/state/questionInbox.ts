import { Atom } from "effect/reactivity";
import type { QuestionDrafts } from "@t3tools/client-runtime/state/question-inbox";
import { questionAnswerModel } from "@t3tools/client-runtime/state/thread-requests";
import type { ScopedThreadRef, ProviderUserInputAnswers } from "@t3tools/contracts";
import { useEnvironmentServerConfig } from "./entities";
import {
  composerAttachmentUploadsAtom,
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "./composer-attachment-uploads";
import { useAtomValue } from "@effect/atom-react";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { useMessages, msg } from "gt-react-native";
import * as Dialog from "../components/ui/Dialog";
import type { MessageResolver } from "../i18n/messages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { moveQuestionAttachmentsToThread } from "./question-attachment-preparation";
import {
  appendComposerDraftText,
  composerDraftsAtom,
  getComposerDraftSnapshot,
  questionAttachmentDraftsAtom,
} from "./use-composer-drafts";
import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import { createQuestionInbox } from "@t3tools/client-runtime/state/question-inbox";
import { appAtomRegistry } from "./atom-registry";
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
      const saved = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection.thread
        .modelSelection;
      const pick =
        appAtomRegistry.get(composerDraftsAtom)[scopedThreadKey(ref.environmentId, ref.threadId)]
          ?.modelSelection;
      return questionAnswerModel(request, saved, pick).modelSelection;
    },
    drafts: Atom.make<QuestionDrafts>({}).pipe(Atom.keepAlive),

    prepare: prepareMobileAnswer,
    recoverText(ref, text) {
      const key = scopedThreadKey(ref.environmentId, ref.threadId);
      appendComposerDraftText(key, (getComposerDraftSnapshot(key).text ? "\n\n" : "") + text);
    },
    setAside(ref, request, question) {
      const key = questionAttachmentDraftKey(
        ref.environmentId,
        ref.threadId,
        request.requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) {
        return false;
      }
      if (!moveQuestionAttachmentsToThread(key, scopedThreadKey(ref.environmentId, ref.threadId))) {
        return false;
      }
      return true;
    },
  },
);
export function prepareMobileAnswer(
  ref: ScopedThreadRef,
  request: ThreadPendingUserInput,
  answers: ProviderUserInputAnswers,
  m?: MessageResolver,
) {
  const attachmentsByQuestionId = new Map<
    string,
    import("@t3tools/contracts").UserInputAttachments[string]
  >();
  for (const question of request.questions) {
    const key = questionAttachmentDraftKey(
      ref.environmentId,
      ref.threadId,
      request.requestId,
      question.id,
    );
    if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) return null;
    const attachments = appAtomRegistry.get(composerDraftsAtom)[key]?.attachments ?? [];
    if (attachments.length === 0) continue;
    if (
      attachments.some(
        (attachment) =>
          !attachment.uploadedAttachmentId || attachment.uploadEnvironmentId !== ref.environmentId,
      )
    ) {
      if (m)
        Dialog.alert(
          m(msg("Attachments are not ready")),
          m(msg("Wait for uploads to finish, or retry failed uploads.")),
        );
      return null;
    }
    attachmentsByQuestionId.set(
      question.id,
      attachments.map((attachment) => ({
        type: attachment.type,
        id: attachment.uploadedAttachmentId!,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      })),
    );
  }

  return {
    answers,
    attachments: attachmentsByQuestionId.size
      ? Object.fromEntries(attachmentsByQuestionId)
      : undefined,
  };
}

export function useQuestionDrafts(
  ref: ScopedThreadRef | null,
  request: ThreadPendingUserInput | null,
  stored: Record<string, PendingUserInputDraftAnswer> | undefined,
): Record<string, PendingUserInputDraftAnswer> {
  const m = useMessages();
  const questionServerConfig = useEnvironmentServerConfig(
    request ? (ref?.environmentId ?? null) : null,
  );
  const attachmentDrafts = useAtomValue(
    questionAttachmentDraftsAtom(
      ref ? questionAttachmentDraftPrefix(ref.environmentId, ref.threadId) : "",
    ),
  );
  const preparationCounts = useAtomValue(questionAttachmentPreparationAtom);
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  if (!request || !ref) return {};
  const seeded = seedUserInputDraftAnswers(request.questions, stored ?? {});
  return Object.fromEntries(
    request.questions.map((question) => {
      const key = questionAttachmentDraftKey(
        ref.environmentId,
        ref.threadId,
        request.requestId,
        question.id,
      );
      const attachments = attachmentDrafts[key]?.attachments ?? [];
      const uploadInput = {
        environmentId: ref.environmentId,
        attachments,
        serverConfig: questionServerConfig,
        states: uploadStates,
      };
      return [
        question.id,
        {
          ...seeded[question.id],
          attachmentCount: attachments.length,
          attachmentsBlocked:
            (attachments.length > 0 && questionServerConfig === null) ||
            (preparationCounts[key] ?? 0) > 0 ||
            composerAttachmentsStillUploading(uploadInput) ||
            composerAttachmentUploadBlockReason(
              {
                ...uploadInput,
                connected: true,
              },
              m,
            ) !== null,
        },
      ];
    }),
  );
}
