import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  appendUnsentAnswers,
  declinePendingApprovals,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  sendApprovalFeedback,
  type ThreadPendingApproval,
  unsentCustomAnswers,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Atom from "effect/reactivity/Atom";

import { questionInbox } from "./questionInbox.ts";
import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { readComposerDraft, waitForComposerDraftsLoaded } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentThreadDetails, threadEnvironment } from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Edited answers per request; suggested answers show until the user changes them. */
const userInputDraftsAtom = questionInbox.draftsAtom;

/** The request a response is in flight for, so its buttons disable until the server answers. */
export const respondingRequestsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
  Atom.keepAlive,
);

// Another device, an interrupt or the turn ending can resolve a request; its drafts go with it.
// Stop, expiry or dismissal sent nothing, so typed answers move to the thread's composer first.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  const drafts = appAtomRegistry.get(userInputDraftsAtom);
  const unsentAnswers = unsentCustomAnswers(drafts, environmentId, threadId, unansweredRequestIds);
  if (unsentAnswers.length > 0) {
    void waitForComposerDraftsLoaded().then(() => {
      const text = readComposerDraft(`${environmentId}:${threadId}`).text;
      queueComposerDraft(
        { environmentId, threadId },
        appendUnsentAnswers(text, unsentAnswers),
        "append",
      );
    });
  }
  const pruned = pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds);
  if (pruned !== drafts) appAtomRegistry.set(userInputDraftsAtom, pruned);
});

async function whileResponding<A>(requestId: RuntimeRequestId, run: () => Promise<A>) {
  const current = appAtomRegistry.get(respondingRequestsAtom);
  if (current[requestId]) return undefined;
  appAtomRegistry.set(respondingRequestsAtom, { ...current, [requestId]: true });
  try {
    return await run();
  } finally {
    const { [requestId]: _done, ...rest } = appAtomRegistry.get(respondingRequestsAtom);
    appAtomRegistry.set(respondingRequestsAtom, rest);
  }
}

export function respondToApproval(
  ref: ThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) {
  const approval = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.approvals.find((entry) => entry.requestId === requestId);
  if (approval?.responseCapability !== "live") return Promise.resolve(undefined);
  return whileResponding(requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    }),
  );
}

/**
 * apps/mobile's send while approvals wait: the text is the first approval's decline feedback
 * when it takes feedback (resolves "responded"), else every approval is declined first and the
 * message steers the agent (resolves whether it may send).
 */
export async function declineForSend(
  ref: ThreadRef,
  approvals: ReadonlyArray<ThreadPendingApproval>,
  text: string,
): Promise<"responded" | boolean> {
  const respond = (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => respondToApproval(ref, requestId, decision, feedback);
  const first = approvals[0];
  if (first?.supportsFeedback) {
    return (await sendApprovalFeedback(first, text, respond)) ? "responded" : false;
  }
  return declinePendingApprovals(approvals, respond);
}
