import { resolveQueuedEditExit } from "@t3tools/client-runtime/queued-run-edit";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import type {
  WindowContextRecord,
  ComposerContextId,
  ComposerContextRecord,
  EnvironmentContextRecord,
  OrchestrationMessageContext,
  PreviewAnnotationContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  collectInlineContextIds,
  formatInlineContextReference,
  producerIdFromComposerContextId,
  removeInlineContextReference,
  type ComposerContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  replaceComposerContextReferences,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import * as Equal from "effect/Equal";
import {
  composerDraftHasUserContent,
  installIntoEmptyComposer,
  type ComposerThreadDraftState,
  composerTargetKey,
  terminalContextDedupKey,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { getMessages, msg } from "gt-react";

import { serializeComposerImages } from "./composerImagePersistence";
import { movePendingKeys } from "./pendingKeys";
import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./preparingComposerImages";
import { discardComposerDraftContent } from "../../lib/discardComposerDraft";
import {
  asKnownContextRecord,
  attachmentContextRecord,
  buildMessageContext,
  isResponseContextRecord,
  isSameComposerContextPayload,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentContextReference,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";

export function isQueuedImageAttachment(
  attachment: ChatAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export function isQueuedFileAttachment(
  attachment: ChatAttachment,
): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

export function attachmentContextIdsForRecord(
  context: OrchestrationMessageContext | undefined,
  attachment: Pick<ChatAttachment, "id" | "type">,
): ComposerContextId[] {
  return (context?.records ?? []).flatMap((record) =>
    record.kind === attachment.type &&
    "attachmentId" in record &&
    record.attachmentId === attachment.id
      ? [record.contextId]
      : [],
  );
}

export function queuedAttachmentSource(
  attachment: ChatAttachment,
  context: OrchestrationMessageContext | undefined,
  annotations: ReadonlyMap<string, PreviewAnnotationContextRecord>,
  referenced?: ReadonlySet<string>,
) {
  const contextIds = attachmentContextIdsForRecord(context, attachment).filter(
    (id) => attachment.type === "image" || !referenced || referenced.has(id),
  );
  const annotationId =
    attachment.type === "image"
      ? [...annotations].find(
          ([, record]) =>
            record.screenshotContextId && contextIds.includes(record.screenshotContextId),
        )?.[0]
      : undefined;
  return { attachment, contextIds, ...(annotationId ? { annotationId } : {}) };
}

export function matchRestorableQueuedAttachment(input: {
  readonly environmentId: EnvironmentId;
  readonly sourceEnvironmentId: EnvironmentId | null;
  readonly record: Extract<ComposerContextRecord, { kind: "image" | "file" }>;
  readonly removedQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds: ReadonlyArray<ComposerContextId>;
  }>;
}): { readonly attachment: ChatAttachment; readonly contextId: ComposerContextId } | null {
  if (input.sourceEnvironmentId !== input.environmentId) return null;
  const match = input.removedQueuedAttachments.find(
    ({ attachment, contextIds }) =>
      (isQueuedImageAttachment(attachment) || isQueuedFileAttachment(attachment)) &&
      attachment.type === input.record.kind &&
      contextIds.some((contextId) =>
        isSameComposerContextPayload(
          attachmentContextRecord({
            attachment,
            attachmentId: attachment.id,
            contextId,
          }),
          input.record,
        ),
      ),
  );
  if (!match || match.contextIds.length === 0) return null;
  const contextId =
    match.contextIds.find((candidate) => candidate === input.record.contextId) ??
    match.contextIds[0]!;
  return { attachment: match.attachment, contextId };
}

export interface HydratedQueuedEditContext {
  readonly text: string;
  readonly reply: ResponseContextRecord | null;
  readonly threadContexts: ThreadContextRecord[];
  readonly environmentContexts: EnvironmentContextRecord[];
  readonly windowContexts: WindowContextRecord[];
  readonly terminalContexts: TerminalContextDraft[];
  readonly reviewComments: ReviewCommentContext[];
  readonly previewAnnotations: PreviewAnnotationPayload[];
  /** By annotation id. The composer cannot change an annotation, so a save sends these as they were. */
  readonly originalPreviewAnnotations: ReadonlyMap<string, PreviewAnnotationContextRecord>;
  /** Older annotations count elements they hold no details for, which a draft cannot represent. */
  readonly lossyAnnotationIds: ReadonlySet<string>;
  readonly rewrittenChips: ReadonlyMap<string, string>;
}

export function draftContextRecords(
  draft: Pick<
    HydratedQueuedEditContext,
    | "terminalContexts"
    | "reviewComments"
    | "previewAnnotations"
    | "threadContexts"
    | "environmentContexts"
    | "windowContexts"
  >,
): ReadonlyArray<ComposerContextRecord> {
  return (
    buildMessageContext({
      terminalContexts: draft.terminalContexts,
      reviewComments: draft.reviewComments,
      previewAnnotations: draft.previewAnnotations,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
      windowContexts: draft.windowContexts,
    })?.records ?? []
  );
}

/** Two context ids can fold to one draft id; the later record then takes an id of its own. */
function withUniqueId<T extends { readonly id: string }>(
  entry: T,
  existing: ReadonlyArray<{ readonly id: string }>,
  index: number,
): T {
  return existing.some(({ id }) => id === entry.id)
    ? { ...entry, id: `${entry.id}-${index}` }
    : entry;
}

export function applyQueuedEditContext(
  target: ComposerThreadTarget,
  hydrated: HydratedQueuedEditContext,
) {
  const store = useComposerDraftStore.getState();
  store.setThreadContexts(target, hydrated.threadContexts);
  store.setEnvironmentContexts(target, hydrated.environmentContexts);
  store.setWindowContexts(target, hydrated.windowContexts);
  store.setTerminalContexts(target, hydrated.terminalContexts);
  store.setReviewComments(target, hydrated.reviewComments);
  store.setPreviewAnnotations(target, hydrated.previewAnnotations);
  if (hydrated.reply) store.setReplyTo(target, hydrated.reply);
}

export function rewriteChips(text: string, chips: ReadonlyMap<string, string>): string {
  return chips.size === 0
    ? text
    : replaceComposerContextReferences(
        text,
        (occurrence) => chips.get(occurrence.contextId) ?? occurrence.source,
      );
}

export function hydrateQueuedEditContext(input: {
  readonly threadId: ThreadId;
  readonly sentText: string;
  readonly context: OrchestrationMessageContext | undefined;
}): HydratedQueuedEditContext {
  const referenced = new Set(collectInlineContextIds(input.sentText));
  const records = (input.context?.records ?? []).filter((record) =>
    referenced.has(record.contextId),
  );
  // A reply shows above the composer while its message is edited, not as a chip in the text.
  // Only the reply the text still points at: a removed or replaced one stays behind as a record.
  const reply = records.find(isResponseContextRecord) ?? null;
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  const windowContexts: WindowContextRecord[] = [];
  const terminalContexts: TerminalContextDraft[] = [];
  const reviewComments: ReviewCommentContext[] = [];
  const previewAnnotations: PreviewAnnotationPayload[] = [];
  const originalPreviewAnnotations = new Map<string, PreviewAnnotationContextRecord>();
  const lossyAnnotationIds = new Set<string>();
  const rewrittenChips = new Map<string, string>();
  const pointChipAt = (record: ComposerContextRecord, reference: ComposerContextReference) => {
    if (reference.contextId !== record.contextId) {
      rewrittenChips.set(record.contextId, formatInlineContextReference(reference));
    }
  };

  for (const [index, candidate] of records.entries()) {
    const record = asKnownContextRecord(candidate);
    switch (record?.kind) {
      case "thread":
        threadContexts.push(record);
        break;
      case "environment":
        environmentContexts.push(record);
        break;
      case "window":
        windowContexts.push(record);
        break;
      case "terminal": {
        const imported = terminalContextDraftFromRecord(record, input.threadId);
        const dedupKey = terminalContextDedupKey(imported);
        let context = terminalContexts.find((entry) => terminalContextDedupKey(entry) === dedupKey);
        if (!context) {
          context = withUniqueId(
            { ...imported, id: toComposerContextId(imported.id) },
            terminalContexts,
            index,
          );
          terminalContexts.push(context);
        }
        pointChipAt(record, terminalContextReference(context));
        break;
      }
      case "review-comment": {
        const comment = withUniqueId(reviewCommentFromRecord(record), reviewComments, index);
        reviewComments.push(comment);
        pointChipAt(record, reviewCommentContextReference(comment));
        break;
      }
      case "preview-annotation": {
        const annotation = withUniqueId(
          previewAnnotationFromRecord(record),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        originalPreviewAnnotations.set(annotation.id, {
          ...record,
          contextId: previewAnnotationContextId(annotation.id),
        });
        if (previewAnnotationContextRecord(annotation).targetSummary !== record.targetSummary) {
          lossyAnnotationIds.add(annotation.id);
        }
        break;
      }
      case "element": {
        const id = producerIdFromComposerContextId("element", record.contextId);
        const annotation = withUniqueId(
          elementContextToPreviewAnnotation(record, id, new Date().toISOString()),
          previewAnnotations,
          index,
        );
        previewAnnotations.push(annotation);
        pointChipAt(record, previewAnnotationContextReference(annotation));
        break;
      }
    }
  }

  const withoutReply = reply
    ? removeInlineContextReference(input.sentText, reply.contextId).prompt
    : input.sentText;
  return {
    text: restoreTrailingTokenSpace(
      rewriteChips(withoutReply, rewrittenChips),
      collectComposerPromptInlineTokens,
    ),
    reply,
    threadContexts,
    environmentContexts,
    windowContexts,
    terminalContexts,
    reviewComments,
    previewAnnotations,
    originalPreviewAnnotations,
    lossyAnnotationIds,
    rewrittenChips,
  };
}

/**
 * An edit saved by an app version that did not load these records holds only their chips. A save
 * drops what the draft does not hold, so the records come back first, except those whose chip the
 * user deleted.
 */
export function backfillResumedQueuedEditDraft(
  target: ComposerThreadTarget,
  hydrated: HydratedQueuedEditContext,
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (!draft) return;
  const prompt = rewriteChips(draft.prompt, hydrated.rewrittenChips);
  if (prompt !== draft.prompt) store.setPrompt(target, prompt);
  const chipIds = new Set<string>(collectInlineContextIds(prompt));
  const missing = <T extends { readonly id: string }>(
    loaded: ReadonlyArray<T>,
    saved: ReadonlyArray<T>,
    contextId: (entry: T) => string,
  ) =>
    loaded.filter(
      (entry) => chipIds.has(contextId(entry)) && !saved.some(({ id }) => id === entry.id),
    );

  store.addWindowContexts(
    target,
    hydrated.windowContexts.filter((record) => chipIds.has(record.contextId)),
    { appendReference: false },
  );
  const terminals = missing(
    hydrated.terminalContexts,
    draft.terminalContexts,
    (context) => terminalContextReference(context).contextId,
  );
  if (terminals.length > 0) {
    store.setTerminalContexts(target, [...draft.terminalContexts, ...terminals]);
  }
  const comments = missing(hydrated.reviewComments, draft.reviewComments, (comment) =>
    reviewCommentContextId(comment.id),
  );
  if (comments.length > 0) {
    store.setReviewComments(target, [...draft.reviewComments, ...comments]);
  }
  const annotations = missing(hydrated.previewAnnotations, draft.previewAnnotations, (annotation) =>
    previewAnnotationContextId(annotation.id),
  );
  if (annotations.length > 0) {
    store.setPreviewAnnotations(target, [...draft.previewAnnotations, ...annotations]);
  }
}

export function discardQueuedEditDraft(target: ComposerThreadTarget): void {
  discardComposerDraftContent(target);
  useComposerDraftStore.getState().clearDraftThread(target);
}

export function retainedQueuedOriginals(draft: ComposerThreadDraftState | null | undefined) {
  const source = draft?.queuedEditSource;
  if (!source?.originals?.length) return [];
  const references = new Set<string>(collectInlineContextIds(draft?.prompt ?? ""));
  return source.originals.filter(
    ({ attachment, contextIds }) =>
      !source.removedAttachmentIds.includes(attachment.id) &&
      (attachment.type !== "file" ||
        !contextIds.length ||
        contextIds.some((id) => references.has(id))),
  );
}

const savingImages = new WeakMap<
  ComposerThreadDraftState,
  Promise<ComposerThreadDraftState | null>
>();

// Detaching unmounts the composer and cancels its image write. Retain the source
// until the same images are durable, even when Restore is pressed immediately.
export function prepareQueuedEditImages(target: ComposerThreadTarget) {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  if (!draft) return Promise.resolve(null);
  const key = composerTargetKey(target);
  if (countPreparingComposerImages(key) > 0) {
    // A detached editor no longer owns an image effect. Finish compression
    // directly into its draft while saving the images already in it below.
    movePreparingComposerImagesToThread(key, target);
  }
  if (draft.images.every(({ id }) => draft.persistedAttachments.some((item) => item.id === id)))
    return Promise.resolve(countPreparingComposerImages(key) ? null : draft);
  const saving = savingImages.get(draft);
  if (saving) return saving;
  const pending = serializeComposerImages(draft.images, draft.persistedAttachments)
    .then(async (records) => {
      if (store.getComposerDraft(target)?.queuedEditSource !== draft.queuedEditSource) return null;
      await store.appendPersistedAttachments(target, draft.images, records);
      const current = store.getComposerDraft(target);
      return current &&
        current.queuedEditSource === draft.queuedEditSource &&
        !countPreparingComposerImages(key) &&
        current.images.every(({ id }) =>
          current.persistedAttachments.some((item) => item.id === id),
        )
        ? current
        : null;
    })
    .catch(() => null)
    .finally(() => savingImages.delete(draft));
  savingImages.set(draft, pending);
  return pending;
}

export function restoreQueuedEditDraft(
  editTarget: ComposerThreadTarget,
  threadTarget: ComposerThreadTarget,
  restoreOriginals?: () => boolean,
) {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(editTarget);
  if (
    !draft ||
    countPreparingComposerImages(composerTargetKey(editTarget)) > 0 ||
    (!restoreOriginals && retainedQueuedOriginals(draft).length)
  )
    return false;
  const model = draft.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const installed = installIntoEmptyComposer(
    threadTarget,
    () => {
      store.moveComposerContent(editTarget, threadTarget);
      if (composerDraftHasUserContent(store.getComposerDraft(editTarget))) return false;
      if (restoreOriginals && !restoreOriginals()) return false;
      if (model && draft.modelSelectionExplicit)
        store.setModelSelection(threadTarget, model, { explicit: true, replaceOptions: true });
      return true;
    },
    editTarget,
  );
  if (!installed) return false;
  movePreparingComposerImagesToThread(composerTargetKey(editTarget), threadTarget);
  movePendingKeys(composerTargetKey(editTarget), composerTargetKey(threadTarget));
  store.clearDraftThread(editTarget);
  return true;
}

export function recoverQueuedMessageEdit(input: {
  readonly originalStarted?: boolean;
  readonly editTarget: ComposerThreadTarget;
  readonly threadTarget: ComposerThreadTarget;
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection;
  readonly originalReplyTo: ResponseContextRecord | null;
  readonly originalContextRecords?: ReadonlyArray<ComposerContextRecord> | undefined;
  readonly removedExistingAttachment?: boolean;
  readonly existingAttachmentContextIds?: ReadonlyArray<string>;
}): "kept" | "saved" | "clean" {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(input.editTarget);
  if (!input.originalStarted && draft?.queuedEditSource && retainedQueuedOriginals(draft).length) {
    store.setQueuedEditSource(input.editTarget, { ...draft.queuedEditSource, detached: true });
    void prepareQueuedEditImages(input.editTarget);
    return "saved";
  }
  const strippedPrompt =
    draft && (input.existingAttachmentContextIds?.length ?? 0) > 0
      ? input.existingAttachmentContextIds!.reduce(
          (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
          draft.prompt,
        )
      : draft?.prompt;
  const recoveredDraft =
    draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt
      ? { ...draft, prompt: strippedPrompt }
      : draft;
  const modelSelection = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const modelChanged =
    modelSelection !== undefined && !Equal.equals(modelSelection, input.originalModelSelection);
  const editPreparingImages = countPreparingComposerImages(composerTargetKey(input.editTarget));
  const contextChanged =
    input.originalContextRecords !== undefined &&
    !Equal.equals(draft ? draftContextRecords(draft) : [], input.originalContextRecords);
  const recovery = resolveQueuedEditExit({
    editChanged:
      modelChanged ||
      contextChanged ||
      input.removedExistingAttachment === true ||
      !Equal.equals(draft?.replyTo ?? null, input.originalReplyTo) ||
      editPreparingImages > 0 ||
      (draft !== null &&
        (draft.prompt !== input.originalText || draft.images.length > 0 || draft.files.length > 0)),
    threadDraftEmpty:
      (composerDraftHasUserContent(recoveredDraft) || editPreparingImages > 0) &&
      !composerDraftHasUserContent(store.getComposerDraft(input.threadTarget)) &&
      countPreparingComposerImages(composerTargetKey(input.threadTarget)) === 0,
  });
  if (
    recovery === "kept" ||
    (recovery === "saved" &&
      (composerDraftHasUserContent(recoveredDraft) || editPreparingImages > 0))
  ) {
    if (draft && strippedPrompt !== undefined && strippedPrompt !== draft.prompt)
      store.setPrompt(input.editTarget, strippedPrompt);
    // The started message retains its files. Only the local additions follow a detached draft.
    store.setQueuedEditSource(input.editTarget, {
      openedAt: draft?.queuedEditSource?.openedAt ?? "",
      removedAttachmentIds: [],
      detached: true,
    });
    void prepareQueuedEditImages(input.editTarget);
    if (
      recovery === "kept" &&
      installIntoEmptyComposer(
        input.threadTarget,
        () => {
          store.moveComposerContent(input.editTarget, input.threadTarget);
          if (modelChanged)
            store.setModelSelection(input.threadTarget, modelSelection, {
              explicit: true,
              replaceOptions: true,
            });
          return true;
        },
        input.editTarget,
      )
    ) {
      movePendingKeys(composerTargetKey(input.editTarget), composerTargetKey(input.threadTarget));
      movePreparingComposerImagesToThread(composerTargetKey(input.editTarget), input.threadTarget);
      store.clearDraftThread(input.editTarget);
      return "kept";
    }
    return "saved";
  }
  // Keys can join an occupied draft without copying the original queued message back into it.
  const movedKeys = movePendingKeys(
    composerTargetKey(input.editTarget),
    composerTargetKey(input.threadTarget),
  );
  discardQueuedEditDraft(input.editTarget);
  return movedKeys ? "kept" : "clean";
}

export async function prepareQueuedEditAttachments(input: {
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadFiles: (
    files: ReadonlyArray<ComposerFileAttachment>,
  ) => Promise<ReadonlyArray<ChatAttachment>>;
  readonly readImage: (file: File) => Promise<string>;
}) {
  const files = input.files.length === 0 ? [] : await input.uploadFiles(input.files);
  if (files.length !== input.files.length)
    throw new Error((await getMessages())(msg("Retry or remove failed uploads before saving.")));
  const images = await Promise.all(
    input.images.map(async (image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: await input.readImage(image.file),
      ...(image.source ? { source: image.source } : {}),
    })),
  );
  return [...input.existingAttachments, ...images, ...files];
}
