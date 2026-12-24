import { Atom } from "effect/reactivity";
import type { QuestionDrafts } from "@t3tools/client-runtime/state/question-inbox";
import { questionAnswerModel } from "@t3tools/client-runtime/state/thread-requests";
import { createQuestionInbox } from "@t3tools/client-runtime/state/question-inbox";
import { recoverComposerText } from "../features/thread/Composer.tsx";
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

    recoverText: recoverComposerText,
  },
);
