import { savedQueueEditDescription } from "@t3tools/client-runtime/queued-run-edit";
import { useAtomValue } from "@effect/atom-react";
import {
  savedEditDescription,
  draftFromRevision,
  editRestoreHint,
  editRestoreLabel,
  type EditFileRecovery,
  restoreEditFiles,
  type SentRevision,
  sentMessageDraft,
} from "@t3tools/client-runtime/state/sent-message-edit";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { desktopConnectTlsResourceUrl } from "../../environments/desktopConnectTls";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../../state/assets";
import { readPreparedConnection } from "../../state/session";
import { randomUUID } from "../../lib/utils";
import { readFileAsDataUrl } from "../../lib/imageCompression";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";

import {
  composerDraftHasUserContent,
  installIntoEmptyComposer,
  anotherWindowHasDraft,
  type ComposerImageAttachment,
  type PersistedComposerImageAttachment,
  type ComposerFileAttachment,
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
} from "../../composerDraftStore";
import {
  discardQueuedEditDraft,
  prepareQueuedEditImages,
  restoreQueuedEditDraft,
  retainedQueuedOriginals,
  hydrateQueuedEditContext,
  applyQueuedEditContext,
  rewriteChips,
  queuedAttachmentSource,
} from "./queuedMessageEdit";
import { sentEditRecovery } from "../../state/sentEditRecovery";
import { sentMessageEditor } from "../../state/threads";
import { Button } from "../ui/button";
import { MessageCopyButton } from "./MessageCopyButton";

export function SavedEditNotice({
  threadRef,
  editTarget,
  draftTarget,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly editTarget: DraftId | null;
  readonly draftTarget: ComposerThreadTarget;
}) {
  return (
    <>
      <SavedRevision threadRef={threadRef} draftTarget={draftTarget} />
      {editTarget ? (
        <SavedQueueEdit
          key={editTarget}
          threadRef={threadRef}
          editTarget={editTarget}
          draftTarget={draftTarget}
        />
      ) : null}
    </>
  );
}

function SavedQueueEdit({
  editTarget,
  draftTarget,
  threadRef,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly editTarget: DraftId;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const m = useMessages();
  const draft = useComposerDraftStore((state) => state.draftsByThreadKey[editTarget]);
  const occupied = useComposerDraftStore((state) =>
    composerDraftHasUserContent(state.getComposerDraft(draftTarget)),
  );
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  if (!draft) return null;
  const originals = retainedQueuedOriginals(draft);
  const names = [
    ...originals.map((entry) => entry.attachment),
    ...draft.images,
    ...draft.files,
  ].map((file) => file.name);
  const restore = async () => {
    setRestoring(true);
    setMissing([]);
    const ready = await prepareQueuedEditImages(editTarget);
    const restored =
      ready !== null &&
      ready.queuedEditSource === draft.queuedEditSource &&
      ready.prompt === draft.prompt &&
      ready.images === draft.images &&
      (await restoreWebFiles(
        threadRef,
        originals,
        { omitUnavailable: missing, onUnavailable: setMissing },
        (imports) => {
          const store = useComposerDraftStore.getState();
          if (store.getComposerDraft(editTarget) !== ready) return false;
          return restoreQueuedEditDraft(editTarget, draftTarget, () => {
            store.setPrompt(draftTarget, rewriteChips(draft.prompt, imports.chips));
            return imports.attach(draftTarget);
          });
        },
      ).catch(() => false));
    setFailed(!restored);
    setConflict(!restored && anotherWindowHasDraft(draftTarget));
    setRestoring(false);
  };
  return (
    <div
      role="status"
      className="mb-1 flex items-center gap-2 rounded-xl border bg-popover px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1">
        {conflict && !occupied ? (
          <T>Another window saved a draft here. Reload to see it before restoring.</T>
        ) : (
          m(failed ? editRestoreHint(occupied, true, missing) : savedQueueEditDescription(occupied))
        )}
        <p className="line-clamp-2 break-words text-muted-foreground">
          {[sentMessageDraft(draft.prompt).text, ...names].join(" · ")}
        </p>
      </div>
      <MessageCopyButton text={draft.prompt} label={gt`Copy edit`} />
      <Button size="xs" variant="outline" disabled={occupied || restoring} onClick={restore}>
        {m(editRestoreLabel(missing))}
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={restoring}
        onClick={() => discardQueuedEditDraft(editTarget)}
      >
        <T>Discard</T>
      </Button>
    </div>
  );
}

function restoreWebFiles(
  { environmentId }: ScopedThreadRef,
  originals: readonly {
    readonly attachment: ChatAttachment;
    readonly contextIds: readonly string[];
    readonly annotationId?: string;
  }[],
  recovery: EditFileRecovery,
  install: (imports: {
    chips: ReadonlyMap<string, string>;
    attach: (target: ComposerThreadTarget) => boolean;
  }) => boolean,
) {
  type ImportedFile = ComposerImageAttachment | ComposerFileAttachment;
  const encoded: PersistedComposerImageAttachment[] = [];
  return restoreEditFiles({
    ...recovery,
    registry: appAtomRegistry,
    environmentId,
    attachments: originals.map((item) => item.attachment),
    createAssetUrl: assetEnvironment.createUrl,
    async prepare(attachment, relativeUrl): Promise<ImportedFile> {
      const linked = originals.find((item) => item.attachment.id === attachment.id)?.annotationId;
      const id = ChatAttachmentId.make(linked ?? randomUUID());
      if (attachment.type === "file")
        return {
          ...attachment,
          id,
          file: null,
          uploadedAttachmentId: attachment.id,
          uploadEnvironmentId: environmentId,
        };
      const connection = readPreparedConnection(environmentId);
      const url = connection && resolveAssetUrl(connection.httpBaseUrl, relativeUrl);
      if (!url) throw new Error("Attachment URL unavailable");
      const response = await fetch(desktopConnectTlsResourceUrl(url));
      if (!response.ok) throw new Error("Attachment unavailable");
      const blob = await response.blob();
      if (blob.size !== attachment.sizeBytes) throw new Error("Incomplete attachment");
      const file = new File([blob], attachment.name, { type: attachment.mimeType });
      // The composer can unmount before its normal image persistence effect runs.
      const dataUrl = await readFileAsDataUrl(file);
      encoded.push({
        id,
        dataUrl,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: file.size,
        ...(attachment.source ? { source: attachment.source } : {}),
      });
      return { ...attachment, id, file, previewUrl: dataUrl };
    },
    release() {},
    install(files, unavailable) {
      const chips = new Map<string, string>();
      const images: ComposerImageAttachment[] = [];
      const documents: ComposerFileAttachment[] = [];
      let index = 0;
      for (const { attachment, contextIds } of originals) {
        if (unavailable.some((file) => file.id === attachment.id)) {
          for (const id of contextIds) chips.set(id, "");
          continue;
        }
        const file = files[index++]!;
        if (file.type === "image") images.push(file);
        else documents.push(file);
        const reference =
          file.type === "image" ? imageContextReference(file) : fileContextReference(file);
        for (const id of contextIds) chips.set(id, formatInlineContextReference(reference));
      }
      return install({
        chips,
        attach(target) {
          const store = useComposerDraftStore.getState();
          const accepted = store.addImages(target, images, {
            allowDuplicates: true,
            persisted: encoded,
          });
          if (accepted.length !== images.length) return false;
          store.addFiles(target, documents, { allowDuplicates: true, appendReference: true });
          const draft = store.getComposerDraft(target);
          if (!draft?.prompt.trim() && !draft?.images.length && !draft?.files.length) return false;
          return files.every((file) =>
            (file.type === "image" ? draft?.images : draft?.files)?.some(
              (saved) => saved.id === file.id,
            ),
          );
        },
      });
    },
  });
}

function restoreSavedRevision(
  revision: SentRevision,
  target: ComposerThreadTarget,
  recovery: EditFileRecovery,
) {
  const draft = draftFromRevision(revision);
  const hydrated = hydrateQueuedEditContext({
    threadId: revision.threadRef.threadId,
    sentText: draft.text,
    context: draft.context,
  });
  const originals = revision.attachments.map((attachment) =>
    queuedAttachmentSource(attachment, revision.context, hydrated.originalPreviewAnnotations),
  );
  return sentEditRecovery.restore(revision, (current) =>
    restoreWebFiles(
      revision.threadRef,
      originals,
      recovery,
      (imports) =>
        current() &&
        installIntoEmptyComposer(target, () => {
          useComposerDraftStore
            .getState()
            .setPrompt(target, rewriteChips(hydrated.text, imports.chips));
          applyQueuedEditContext(target, hydrated);
          return imports.attach(target);
        }),
    ),
  );
}

function SavedRevision({
  threadRef,
  draftTarget,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draftTarget: ComposerThreadTarget;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Watch durable edits and remote delivery receipts while this thread is mounted.
  useEffect(() => sentMessageEditor.watchRecovery(threadRef), [threadRef]);
  const revision = useAtomValue(sentEditRecovery.pending, (rows) =>
    sentEditRecovery.forThread(rows, threadRef),
  );
  return revision ? (
    <RevisionReview key={revision.commandId} revision={revision} target={draftTarget} />
  ) : null;
}

function RevisionReview({
  revision,
  target,
}: {
  readonly revision: SentRevision;
  readonly target: ComposerThreadTarget;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  const occupied = useComposerDraftStore((state) => {
    const draft = state.getComposerDraft(target);
    return Boolean(draft?.prompt || composerDraftHasUserContent(draft));
  });
  const context =
    revision.context &&
    encodeComposerContextFragment({
      version: 1,
      source: { ...revision.threadRef, messageId: revision.guard.sourceMessageId },
      records: revision.context.records,
    });
  return (
    <div
      role="status"
      className="mb-1 flex items-center gap-2 rounded-xl border bg-popover px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1">
        {m(savedEditDescription(revision))}
        <div
          className={
            expanded
              ? "max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-muted-foreground"
              : "line-clamp-2 break-words text-muted-foreground"
          }
        >
          {sentMessageDraft(revision.text).text}
          {revision.attachments.map((file) => (
            <div key={file.id}>{file.name}</div>
          ))}
        </div>
        {expanded && revision.state !== "awaitingReceipt" ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={occupied || restoring}
              onClick={async () => {
                setRestoring(true);
                setMissing([]);
                const restored = await restoreSavedRevision(revision, target, {
                  omitUnavailable: missing,
                  onUnavailable: setMissing,
                });
                setRestoring(false);
                setFailed(!restored);
                setConflict(!restored && anotherWindowHasDraft(target));
                if (restored) setExpanded(false);
              }}
            >
              {m(editRestoreLabel(missing))}
            </Button>
            <span>
              {conflict && !occupied ? (
                <T>Another window saved a draft here. Reload to see it before restoring.</T>
              ) : (
                m(editRestoreHint(occupied, failed, missing))
              )}
            </span>
          </div>
        ) : null}
      </div>
      <Button
        size="xs"
        variant="outline"
        aria-expanded={expanded}
        disabled={restoring}
        onClick={() => {
          setExpanded(!expanded);
          setFailed(false);
          setMissing([]);
          setConflict(false);
        }}
      >
        {expanded ? <T>Close</T> : <T>Review edit</T>}
      </Button>
      <MessageCopyButton
        text={revision.text}
        label={gt`Copy edit`}
        {...(context ? { extraFlavors: { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: context } } : {})}
      />
      <Button
        size="xs"
        variant="ghost"
        onClick={() => void sentEditRecovery.dismiss(revision).catch(() => {})}
      >
        <T>Dismiss</T>
      </Button>
    </div>
  );
}
