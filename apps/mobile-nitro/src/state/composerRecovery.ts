import { insertInAddedOrder } from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";

import { mergeSharedText } from "../features/sharing/incomingShareModel.ts";
import {
  copySharedAttachmentFiles,
  readDraftAttachments,
  restoreDraftAttachments,
  trackDraftImport,
} from "./composerAttachments.ts";
import { discardAttachmentFiles } from "./attachmentCache.ts";
import {
  deferFailedDraft,
  draftLoaders,
  type FailedDraft,
  readComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { currentQueuedRunEdit, isQueuedRunEditSaving } from "./threadRun.ts";

function deferDraft(key: string, draft: FailedDraft) {
  deferFailedDraft(key, null, draft, true);
}

/**
 * Receives one share into the thread's own draft. Queued-message edits use separate keys, so a share
 * never edits the queued message implicitly; an open or changing edit defers the complete share.
 * Resolves warnings when consumed, or null when the native handoff must remain pending for retry.
 */
export async function receiveComposerShare(
  ref: ScopedThreadRef,
  share: { readonly text: string; readonly fileURLs: readonly string[] },
  destinationCurrent: () => boolean = () => true,
): Promise<readonly string[] | null> {
  const key = `${ref.environmentId}:${ref.threadId}`;
  const owner = currentQueuedRunEdit(ref);
  const saving = isQueuedRunEditSaving(ref);
  return trackDraftImport(key, async (isCurrent, addition) => {
    const { environmentId } = ref;
    await waitForComposerDraftsLoaded();
    if (!destinationCurrent()) return null;
    const remaining = Math.max(
      0,
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(key).length,
    );
    const copy = await copySharedAttachmentFiles({
      environmentId,
      fileURLs: share.fileURLs,
      remaining,
    });
    const { attachments, warnings } = copy;
    const edit = currentQueuedRunEdit(ref);
    const displaced = !isCurrent() || saving || edit !== owner || isQueuedRunEditSaving(ref);
    const current = readDraftAttachments(key);
    const mustDefer =
      displaced ||
      owner !== null ||
      edit !== null ||
      current.length + attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
    if (!destinationCurrent() || (mustDefer && copy.copyFailed)) {
      discardAttachmentFiles(attachments);
      return null;
    }
    if (!share.text && attachments.length === 0) return mustDefer ? null : warnings;
    if (mustDefer) {
      deferDraft(key, { text: share.text, records: [], attachments });
      return warnings;
    }
    if (share.text) {
      const draft = readComposerDraft(key);
      const text = mergeSharedText(draft.text, share.text);
      setComposerDraftText(key, text);
      draftLoaders.get(key)?.replace(text);
    }
    if (attachments.length > 0) {
      restoreDraftAttachments(
        key,
        environmentId,
        insertInAddedOrder(current, attachments, addition),
      );
    }
    return warnings;
  });
}
