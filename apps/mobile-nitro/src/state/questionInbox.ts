import { Atom } from "effect/reactivity";
import type { QuestionDrafts } from "@t3tools/client-runtime/state/question-inbox";
import { questionAnswerModel } from "@t3tools/client-runtime/state/thread-requests";
import { createQuestionInbox } from "@t3tools/client-runtime/state/question-inbox";
import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { readComposerDraft } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import { readEnvironmentScope } from "./server.ts";
import {
  composerSettingsAtom,
  reconcileAnswerModel,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "./threads.ts";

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
      const pick = appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection;
      return questionAnswerModel(request, saved, pick).modelSelection;
    },
    drafts: Atom.make<QuestionDrafts>({}).pipe(Atom.keepAlive),
    reconcileModel: reconcileAnswerModel,

    recoverText(ref, text) {
      const key = `${ref.environmentId}:${ref.threadId}`;
      const current = readComposerDraft(key).text;
      const next = current ? current + "\n\n" + text : text;
      queueComposerDraft(ref, next, "append");
    },
  },
);
