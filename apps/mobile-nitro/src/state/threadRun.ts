import { useAtomValue } from "@effect/atom-react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  makeQueuedRunEditStore,
  queuedEditStarted,
  queuedEditVersion,
  makeQueuedRunsAtom,
  pinnedQueuedEditModel,
  resolveQueuedEditExit,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import {
  draftFromRevision,
  restoreEditFiles,
  type EditFileRecovery,
  type SentRevision,
} from "@t3tools/client-runtime/state/sent-message-edit";
import { resumeThread } from "@t3tools/client-runtime/state/resume-thread";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  runStopRequested,
  type ThreadQueueWorkflowState,
} from "@t3tools/client-runtime/state/thread-workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  type EnvironmentId,
  type RunId,
  type ThreadId,
  MessageId,
  CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  restoreAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { modelSelectionsEqual, trimMessageText } from "@t3tools/shared/model";
import { subscribeMovedThreadDrafts } from "@t3tools/client-runtime/state/peerLinks";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useSyncExternalStore } from "react";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";

import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { inlineReferencedAttachmentIds } from "../features/thread/userMessageText.ts";
import * as Schema from "effect/Schema";
import { sentEditRecovery } from "./sentEditRecovery.ts";
import { assetEnvironment } from "./assets.ts";
import { recoveredHostFile } from "./attachmentCache.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  clearDraftAttachments,
  type DraftAttachment,
  draftAttachmentKeysAtom,
  draftImportsPending,
  draftPastePending,
  moveDraftAttachments,
  moveDraftImports,
  readDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftsAtom,
  composerDraftsReadyAtom,
  draftLoaders,
  setQueuedFileSnapshot,
  setLiveDraftFiles,
  isEmptyComposerDraft,
  moveComposerDraft,
  queuedEditDraftKey,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { readEnvironmentScope } from "./server.ts";
import {
  moveReviewComments,
  readPendingReviewComments,
  reviewCommentsReadyAtom,
  reviewCommentThreadKeysAtom,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  setComposerModelSelection,
  selectThreadModel,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const threadKey = (ref: ThreadRef) => `${ref.environmentId}:${ref.threadId}`;

/** What the composer offers while a thread works or waits: Stop, Steer, Resume and the queue. */
export interface ThreadRunControls {
  readonly busy: boolean;
  readonly interruptibleRunId: RunId | null;
  readonly canSteer: boolean;
  readonly canResume: boolean;
  readonly queuedCount: number;
}

const IDLE: ThreadRunControls = {
  busy: false,
  interruptibleRunId: null,
  canSteer: false,
  canResume: false,
  queuedCount: 0,
};

export function useThreadRunControls(ref: ThreadRef): ThreadRunControls {
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(ref));
  const queuedCount = useAtomValue(environmentThreadDetails.queuedCountAtom(ref));
  const canPromoteToSteer = workflow?.canPromoteToSteer === true;
  const queueHeld = workflow?.isHeld === true;
  // Read as one held value, so a tool call's start and finish does not render the screen.
  const select = useMemo(
    () => (projection: ThreadStructure | null) => {
      if (projection === null) return null;
      const runtime = deriveThreadStructureRuntime(projection);
      const busy = threadRuntimeIsActive(runtime);
      const activeRunId = busy ? (runtime?.activeRunId ?? null) : null;
      return {
        busy,
        interruptibleRunId: threadRuntimeHasInterruptibleRun(runtime)
          ? (runtime?.activeRunId ?? null)
          : null,
        canSteer: canSteerRun(projection, { canPromoteToSteer }, activeRunId),
        canResume: canResumeThread(
          projection,
          deriveResumableRunId(projection, runtime),
          queueHeld,
        ),
      };
    },
    [canPromoteToSteer, queueHeld],
  );
  const controls = useAtomValue(environmentThreadDetails.structureValueAtom(ref, select));
  return { ...(controls ?? IDLE), queuedCount };
}

function canSteerRun(
  projection: Parameters<typeof runStopRequested>[0],
  workflow: { readonly canPromoteToSteer: boolean } | null | undefined,
  activeRunId: RunId | null,
) {
  return workflow?.canPromoteToSteer === true && !runStopRequested(projection, activeRunId);
}

/** `useThreadRunControls().canSteer` outside React, for sends that bypass the composer. */
export function readThreadCanSteer(ref: ThreadRef): boolean {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (thread === null) return false;
  const runtime = deriveThreadRuntime(thread.projection);
  const activeRunId = threadRuntimeIsActive(runtime) ? (runtime?.activeRunId ?? null) : null;
  return canSteerRun(
    thread.projection,
    appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref)),
    activeRunId,
  );
}

/** Arms the iOS Live Activity for work just started on `ref`, titled from its shell and project. */
export function armLiveActivityForThread(ref: ThreadRef, fallbackTitle = "") {
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const project = shell
    ? appAtomRegistry
        .get(environmentProjects.projectsAtom)
        .find((entry) => entry.environmentId === ref.environmentId && entry.id === shell.projectId)
    : undefined;
  armLiveActivityForLocalWork({
    environmentId: ref.environmentId,
    threadTitle: shell?.title || fallbackTitle,
    projectTitle: project?.title ?? "",
  });
}

/** Without `runId`, stops whatever the thread is doing. */
export function stopThread(ref: ThreadRef, runId?: RunId) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, ...(runId === undefined ? {} : { runId }) },
  });
}

/** apps/mobile's Resume: continues a stopped or usage-limited run, else releases the held queue. */
export async function resumeThreadRun(ref: ThreadRef, modelSelection: ModelSelection | null) {
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  if (thread === null) return null;
  const { projection } = thread;
  const runtime = deriveThreadRuntime(projection);
  const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
  const command =
    <W, A, E>(atom: Parameters<typeof runAtomCommand<W, A, E>>[1]) =>
    (request: W) =>
      runAtomCommand(appAtomRegistry, atom, request);
  const result = await resumeThread({
    thread: {
      environmentId: ref.environmentId,
      id: ref.threadId,
      runtimeMode: projection.thread.runtimeMode,
      interactionMode: projection.thread.interactionMode,
    },
    resumableRunId: deriveResumableRunId(projection, runtime),
    queueHeld: workflow?.isHeld === true,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    modelSelection,
    messageId: MessageId.make(randomUUID()),
    createdAt: new Date().toISOString(),
    setRuntimeMode: command(threadEnvironment.setRuntimeMode),
    setInteractionMode: command(threadEnvironment.setInteractionMode),
    startTurn: command(threadEnvironment.startTurn),
    resumeQueue: command(threadEnvironment.resumeThreadQueue),
  });
  if (result._tag === "Success") armLiveActivityForThread(ref);
  return result;
}

export async function resumeQueue(ref: ThreadRef, retry?: ThreadQueueWorkflowState["queueRetry"]) {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.resumeThreadQueue, {
    environmentId: ref.environmentId,
    input: retry ?? { threadId: ref.threadId },
  });
  if (result._tag === "Success") armLiveActivityForThread(ref);
  return result;
}

/** The queue sheet's Send now: starts the run when the thread is idle, else steers it in. */
export function sendQueuedRunNow(ref: ThreadRef, runId: RunId) {
  const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
  if (workflow?.canSendNow) {
    return runAtomCommand(appAtomRegistry, threadEnvironment.resumeThreadQueue, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, runId },
    });
  }
  if (workflow?.activeRun && workflow.canPromoteToSteer) {
    return runAtomCommand(appAtomRegistry, threadEnvironment.promoteQueuedRun, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, queuedRunId: runId, targetRunId: workflow.activeRun.id },
    });
  }
  return Promise.resolve(null);
}

export function removeQueuedRun(ref: ThreadRef, runId: RunId) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.cancelQueuedRun, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, runId },
  });
}

export function reorderQueuedRun(ref: ThreadRef, runId: RunId, beforeRunId: RunId | null) {
  return runAtomCommand(appAtomRegistry, threadEnvironment.reorderQueuedRun, {
    environmentId: ref.environmentId,
    input: { threadId: ref.threadId, runId, beforeRunId },
  });
}

export interface QueuedRunEdit {
  readonly expectedUpdatedAt?: string;
  readonly expectedEditCommandId?: import("@t3tools/contracts/baseSchemas").CommandId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  /** Includes files whose chips the user deleted; read `keptQueuedEditAttachments` instead. */
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
  /** Picked while editing; the thread's own model stays as it is. */
  readonly pickedModel?: ModelSelection;
}

const queuedRunEdits = makeQueuedRunEditStore<QueuedRunEdit>({
  registry: appAtomRegistry,
  label: "nitro-queued-run-edits",
});

/** Edit ownership changes, for share delivery that must retry once a composer edit settles. */
export const queuedRunEditsAtom = queuedRunEdits.atom;

const NO_EDIT = Atom.make<QueuedRunEdit | null>(null);
const editAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(queuedRunEdits.atom)[key] ?? null),
);
const savingAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => key in get(queuedRunEdits.savingAtom)),
);

function voiceBlocksQueuedEdit(key: string) {
  const { ownerKey, pendingSend, state } = globalVoiceSession.getSnapshot();
  return pendingSend?.ownerKey === key || (ownerKey === key && voiceInputBlocksSubmission(state));
}

export function useVoiceBlocksQueuedEdit(ref: ThreadRef) {
  const key = threadKey(ref);
  return useSyncExternalStore(globalVoiceSession.subscribe, () => voiceBlocksQueuedEdit(key));
}

export function useQueuedRunEdit(ref: ThreadRef | null): QueuedRunEdit | null {
  return useAtomValue(ref === null ? NO_EDIT : editAtomFamily(threadKey(ref)));
}

export function currentQueuedRunEdit(ref: ThreadRef): QueuedRunEdit | null {
  return queuedRunEdits.get(threadKey(ref));
}

/** Save-state changes, for share delivery that retries once a composer edit settles. */
export const queuedRunEditSavingAtom = queuedRunEdits.savingAtom;

export function isCurrentQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit | null): boolean {
  return queuedRunEdits.get(threadKey(ref)) === edit;
}

export function isQueuedRunEditSaving(ref: ThreadRef): boolean {
  return threadKey(ref) in appAtomRegistry.get(queuedRunEdits.savingAtom);
}

export function useQueuedRunEditSaving(ref: ThreadRef): boolean {
  return useAtomValue(savingAtomFamily(threadKey(ref)));
}

/** The draft the thread's composer holds now: its open queued edit's own, else the thread's. */
export function composerDraftKey(ref: ThreadRef): string {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  return edit === null ? key : queuedEditDraftKey(key, edit.runId);
}

/** `text` without the chips of the queued message's attachments that `dropped` picks. */
function withoutAttachmentChips(
  text: string,
  edit: QueuedRunEdit,
  dropped: (attachmentId: string) => boolean = () => true,
): string {
  const chipIds = new Set(
    edit.context?.records.flatMap((record) =>
      "attachmentId" in record && dropped(record.attachmentId) ? [record.contextId] : [],
    ),
  );
  return replaceComposerContextReferences(text, (reference) =>
    chipIds.has(reference.contextId) ? "" : reference.source,
  );
}

// The composer reads the kept list on every keystroke; the edit's own text never changes.
const startedChipIds = new WeakMap<QueuedRunEdit, ReadonlySet<string>>();

/**
 * A server file that had a chip in the original text is dropped while the draft holds no chip for
 * it, and kept again once one is back. Images outlive their chips, as on web and in apps/mobile.
 */
export function keptQueuedEditAttachments(
  edit: QueuedRunEdit,
  text: string,
): ReadonlyArray<ChatAttachment> {
  let started = startedChipIds.get(edit);
  if (started === undefined) {
    started = inlineReferencedAttachmentIds({ text: edit.originalText, context: edit.context });
    startedChipIds.set(edit, started);
  }
  if (started.size === 0) return edit.existingAttachments;
  const live = inlineReferencedAttachmentIds({ text, context: edit.context });
  const kept = edit.existingAttachments.filter(
    (attachment) =>
      attachment.type !== "file" || !started.has(attachment.id) || live.has(attachment.id),
  );
  // Keep the array identity while nothing is dropped so the strip sees no change.
  return kept.length === edit.existingAttachments.length ? edit.existingAttachments : kept;
}

export function readQueuedEditAttachmentCount(ref: ThreadRef, draftKey: string): number {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null || queuedEditDraftKey(key, edit.runId) !== draftKey) return 0;
  return keptQueuedEditAttachments(edit, readComposerDraft(draftKey).text).length;
}

function discardEditDraft(ref: ThreadRef, runId: RunId) {
  const editKey = queuedEditDraftKey(threadKey(ref), runId);
  clearComposerDraft(editKey);
  clearDraftAttachments(editKey, ref.environmentId);
}

export function hasSavedQueueEdit(ref: ThreadRef, runId: RunId) {
  const saved = queuedEditDraftKey(threadKey(ref), runId);
  return !isEmptyComposerDraft(readComposerDraft(saved)) || readDraftAttachments(saved).length > 0;
}

export function useSavedQueueEdit(ref: ThreadRef) {
  const key = threadKey(ref);
  const prefix = queuedEditDraftKey(key, "");
  const active = useQueuedRunEdit(ref);
  const text = useAtomValue(composerDraftsAtom, (drafts) =>
    Object.keys(drafts).find((id) => id.startsWith(prefix) && !isEmptyComposerDraft(drafts[id])),
  );
  const files = useAtomValue(draftAttachmentKeysAtom, (keys) =>
    keys.find((id) => id.startsWith(prefix)),
  );
  return active ? undefined : (text ?? files);
}

function canRestoreEdit(key: string) {
  const loader = draftLoaders.get(key);
  return (
    appAtomRegistry.get(composerDraftsReadyAtom) &&
    !queuedRunEdits.get(key) &&
    !voiceBlocksQueuedEdit(key) &&
    isEmptyComposerDraft(readComposerDraft(key)) &&
    !readDraftAttachments(key).length &&
    !draftImportsPending(key) &&
    (!loader || (loader.draftKey === key && !loader.editor.current?.readDocument().text))
  );
}

export function restoreSavedRevision(revision: SentRevision, recovery?: EditFileRecovery) {
  const ref = revision.threadRef;
  const key = threadKey(ref);
  return sentEditRecovery.restore(revision, async (current) => {
    await waitForComposerDraftsLoaded();
    if (!current() || !canRestoreEdit(key)) return false;
    return restoreEditFiles({
      ...recovery,
      registry: appAtomRegistry,
      environmentId: ref.environmentId,
      createAssetUrl: assetEnvironment.createUrl,
      attachments: revision.attachments,
      prepare: async (file) => recoveredHostFile(ref.environmentId, file),
      release: () => {},
      install(files, missing) {
        if (!current() || !canRestoreEdit(key)) return false;
        const draft = draftFromRevision(revision, missing);
        if (!draft.text.trim() && !files.length) return false;
        if (files.length)
          setLiveDraftFiles(key, {
            environmentId: ref.environmentId,
            attachments: files,
            fromEdit: true,
          });
        restoreComposerDraft(key, draft.text, draft.context?.records ?? []);
        draftLoaders.get(key)?.replace(draft.text);
        return true;
      },
    });
  });
}

export async function settleSavedQueueEdit(
  ref: ThreadRef,
  saved: string,
  action: "restore" | "discard",
  recovery?: EditFileRecovery,
) {
  const key = threadKey(ref);
  if (!saved.startsWith(queuedEditDraftKey(key, "")) || queuedRunEdits.get(key)) return false;
  if (action === "discard") {
    clearComposerDraft(saved);
    clearDraftAttachments(saved, ref.environmentId);
    return true;
  }
  await waitForComposerDraftsLoaded();
  if (!canRestoreEdit(key) || draftImportsPending(saved)) return false;
  const source = readComposerDraft(saved);
  const attachments = readDraftAttachments(saved);
  const host = attachments.flatMap((file) => (file.hostFile ? [file.hostFile] : []));
  if (host.some((file) => file.environmentId !== ref.environmentId)) return false;
  const originals = host.map((file) => file.attachment);
  return restoreEditFiles({
    ...recovery,
    registry: appAtomRegistry,
    environmentId: ref.environmentId,
    createAssetUrl: assetEnvironment.createUrl,
    attachments: originals,
    prepare: async (file) => file.id,
    release: () => {},
    install(available, missing) {
      if (
        !canRestoreEdit(key) ||
        draftImportsPending(saved) ||
        readComposerDraft(saved) !== source ||
        readDraftAttachments(saved) !== attachments
      )
        return false;
      if (missing.length) {
        const draft = draftFromRevision(
          {
            text: source.text,
            context: { version: 1, records: source.records },
            attachments: originals,
          },
          missing,
        );
        const kept = attachments.filter(
          (file) => !file.hostFile || available.includes(file.hostFile.attachment.id),
        );
        if (!draft.text.trim() && !kept.length) return false;
        setLiveDraftFiles(saved, { environmentId: ref.environmentId, attachments: kept });
        restoreComposerDraft(key, draft.text, draft.context?.records ?? []);
        clearComposerDraft(saved);
      } else moveComposerDraft(saved, key);
      moveDraftAttachments(saved, key, ref.environmentId);
      draftLoaders.get(key)?.replace(readComposerDraft(key).text);
      return true;
    },
  });
}

const isHostAttachment = Schema.is(Schema.Union([ChatImageAttachment, ChatFileAttachment]));

function queuedFileSnapshot(ref: ThreadRef, edit: QueuedRunEdit, text: string) {
  const attachments = keptQueuedEditAttachments(edit, text);
  const ids = new Set(attachments.map((file) => file.id));
  return {
    records:
      edit.context?.records.filter(
        (record) => "attachmentId" in record && ids.has(record.attachmentId),
      ) ?? [],
    files: {
      environmentId: ref.environmentId,
      attachments: attachments.flatMap((file) =>
        isHostAttachment(file) ? [recoveredHostFile(ref.environmentId, file)] : [],
      ),
    },
  };
}

function exitQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit) {
  const key = threadKey(ref);
  // Dictation begun in the edit would otherwise land in the thread's draft, and send it if queued.
  globalVoiceSession.cancel(key);
  const editKey = queuedEditDraftKey(key, edit.runId);
  const draft = readComposerDraft(editKey);
  const attachments = readDraftAttachments(editKey);
  const threadDraft = readComposerDraft(key);
  if (draft.queueSnapshot) setQueuedFileSnapshot(editKey, undefined);
  const started = queuedEditStarted(
    edit,
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection,
  );
  if (!started) {
    const snapshot = queuedFileSnapshot(ref, edit, draft.text);
    if (snapshot.files.attachments.length) {
      setLiveDraftFiles(editKey, {
        environmentId: ref.environmentId,
        attachments: [...snapshot.files.attachments, ...attachments],
        fromEdit: true,
      });
      restoreComposerDraft(editKey, "", snapshot.records);
      return;
    }
  }
  const recoveredText = withoutAttachmentChips(draft.text, edit);
  const pasting = draftPastePending(editKey);
  const modelChanged =
    edit.pickedModel !== undefined && !modelSelectionsEqual(edit.pickedModel, edit.modelSelection);
  const threadDraftEmpty =
    isEmptyComposerDraft(threadDraft) &&
    readDraftAttachments(key).length === 0 &&
    !draftImportsPending(key);
  const exit = resolveQueuedEditExit({
    editChanged:
      modelChanged || draft.text !== edit.originalText || attachments.length > 0 || pasting,
    // A cleared edit has nothing to put back, so it can only be discarded.
    threadDraftEmpty:
      (recoveredText.trim() !== "" || attachments.length > 0 || pasting) && threadDraftEmpty,
  });
  if (exit === "saved" && (recoveredText.trim() || attachments.length || pasting)) {
    setComposerDraftText(editKey, recoveredText);
    return;
  }
  if (exit !== "kept") {
    // An open picker is no change yet, but what the user picks in it should still arrive.
    if (exit === "clean" && threadDraftEmpty) moveDraftImports(editKey, key, ref.environmentId);
    discardEditDraft(ref, edit.runId);
    return;
  }
  if (edit.pickedModel) setComposerModelSelection(ref, edit.pickedModel);
  setComposerDraftText(editKey, recoveredText);
  moveComposerDraft(editKey, key);
  moveDraftAttachments(editKey, key, ref.environmentId);
}

const unsentDraftKeysAtom = Atom.make((get) => {
  if (!get(composerDraftsReadyAtom) || !get(reviewCommentsReadyAtom)) return [];
  const keys = new Set([...get(draftAttachmentKeysAtom), ...get(reviewCommentThreadKeysAtom)]);
  for (const [key, draft] of Object.entries(get(composerDraftsAtom))) {
    if (!isEmptyComposerDraft(draft)) keys.add(key);
  }
  return [...keys];
});

/** Takes a thread's unsent draft, attachments and review comments along when it moves to another machine. */
export function installMovedThreadDrafts(): () => void {
  void waitForComposerDraftsLoaded();
  void waitForReviewCommentsLoaded();
  return subscribeMovedThreadDrafts({
    registry: appAtomRegistry,
    draftKeysAtom: unsentDraftKeysAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    move: (from, to) => {
      const fromKey = threadKey(from);
      const toKey = threadKey(to);
      const destination = readComposerDraft(toKey);
      if (
        !isEmptyComposerDraft(destination) ||
        readDraftAttachments(toKey).length > 0 ||
        draftImportsPending(toKey) ||
        readPendingReviewComments(to).length > 0
      ) {
        return;
      }
      const source = readComposerDraft(fromKey);
      Atom.batch(() => {
        if (source.text !== "" || source.records.length > 0) {
          moveComposerDraft(fromKey, toKey);
        }
        moveDraftAttachments(fromKey, toKey, to.environmentId);
        moveReviewComments(from, to);
      });
    },
  });
}

/**
 * Opens a queued message in the composer, in a draft of its own; the edit ends by itself if the
 * run starts.
 */
export function beginQueuedRunEdit(ref: ThreadRef, edit: QueuedRunEdit) {
  const key = threadKey(ref);
  if (
    edit.context?.guest ||
    !appAtomRegistry.get(composerDraftsReadyAtom) ||
    isQueuedRunEditSaving(ref)
  )
    return;
  const previous = queuedRunEdits.get(key);
  // The queue's row for the open edit asks again; that edit keeps what was typed and attached.
  if (previous?.runId === edit.runId || voiceBlocksQueuedEdit(key)) return;
  const saved = queuedEditDraftKey(key, edit.runId);
  if (hasSavedQueueEdit(ref, edit.runId) || draftImportsPending(saved)) return;
  if (previous !== null) exitQueuedRunEdit(ref, previous);
  const referenced = new Set(
    collectComposerContextReferences(edit.originalText).map((reference) => reference.contextId),
  );
  // The message keeps its own attachments; its mentions travel with the edit draft.
  restoreComposerDraft(
    queuedEditDraftKey(key, edit.runId),
    edit.originalText,
    (edit.context?.records ?? []).filter(
      (record) => !("attachmentId" in record) && referenced.has(record.contextId),
    ),
  );
  if (edit.existingAttachments.length) {
    setQueuedFileSnapshot(saved, (text) => {
      const open = queuedRunEdits.get(key);
      return queuedFileSnapshot(ref, open?.runId === edit.runId ? open : edit, text);
    });
  }
  queuedRunEdits.begin(key, edit, {
    runs: makeQueuedRunsAtom({
      threadId: ref.threadId,
      snapshot: threadEnvironment.snapshotAtom(ref.environmentId),
      detailStatus: environmentThreadDetails.statusAtom(ref),
      runs: Atom.make(
        (get) => get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ?? null,
      ),
    }),
    onRunLeftQueue: (_key, left) => exitQueuedRunEdit(ref, left),
  });
}

/**
 * Cancels the edit: its draft goes, and the composer is back on the thread's own.
 * `expected`, when passed, must still be the open edit so a stale control cannot end its replacement.
 */
export function endQueuedRunEdit(ref: ThreadRef, expected?: QueuedRunEdit): boolean {
  if (isQueuedRunEditSaving(ref)) return false;
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null) return false;
  if (expected !== undefined && edit !== expected) return false;
  discardEditDraft(ref, edit.runId);
  queuedRunEdits.end(key);
  return true;
}

/** Sets the model the composer's text runs with: the open queued edit's, else the thread's. */
export function selectComposerModel(ref: ThreadRef, modelSelection: ModelSelection) {
  if (isQueuedRunEditSaving(ref)) return;
  const key = threadKey(ref);
  if (queuedRunEdits.get(key) === null) selectThreadModel(ref, modelSelection);
  else queuedRunEdits.update(key, (edit) => ({ ...edit, pickedModel: modelSelection }));
}

/** Drops one of the queued message's attachments from the edit; saving sends the rest. */
export function removeQueuedRunEditAttachment(ref: ThreadRef, attachmentId: string) {
  if (isQueuedRunEditSaving(ref)) return;
  const edit = queuedRunEdits.get(threadKey(ref));
  if (edit === null) return;
  // Its chip goes too, or the saved message keeps a reference to an attachment it no longer has.
  const editKey = queuedEditDraftKey(threadKey(ref), edit.runId);
  const text = readComposerDraft(editKey).text;
  setComposerDraftText(
    editKey,
    withoutAttachmentChips(text, edit, (id) => id === attachmentId),
  );
  queuedRunEdits.update(threadKey(ref), (edit) => ({
    ...edit,
    existingAttachments: edit.existingAttachments.filter(
      (attachment) => attachment.id !== attachmentId,
    ),
  }));
  // A standalone file has no text change to schedule the save.
  if (text === readComposerDraft(editKey).text)
    setQueuedFileSnapshot(editKey, readComposerDraft(editKey).queueSnapshot);
}

/**
 * Saves the composer's text over the queued message, its kept attachments followed by `added`,
 * with the mentions the composer sent, then drops the edit's draft; resolves an error to show, or
 * null.
 */
export async function saveQueuedRunEdit(
  ref: ThreadRef,
  text: string,
  added: ReadonlyArray<DraftAttachment>,
  addedRecords: ReadonlyArray<ComposerContextRecord>,
): Promise<string | null> {
  const key = threadKey(ref);
  const edit = queuedRunEdits.get(key);
  if (edit === null) return null;
  const keptAttachments = keptQueuedEditAttachments(edit, text);
  const count = keptAttachments.length + added.length;
  if (text.trim().length === 0 && count === 0) {
    return mNow(msg("A queued message cannot be left empty."));
  }
  if (count > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return mNow(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return null;
  // Switching edits would discard the draft and its files while the upload is in flight.
  const draftKey = queuedEditDraftKey(key, edit.runId);
  const draft = readComposerDraft(draftKey);
  const files = readDraftAttachments(draftKey);
  const finish = queuedRunEdits.startSave(key);
  if (finish === null) return null;
  const uploaded = await uploadAttachmentsForSend(ref.environmentId, added).catch(
    (error: unknown) => {
      finish(false);
      throw error;
    },
  );
  if (uploaded._tag === "Failed") return finish(false) ? uploaded.message : null;
  const attachments = [...keptAttachments, ...uploaded.references];
  // The composer sends the mentions its text still names, so only attachment records come from here.
  const keptRecords = (edit.context?.records ?? []).filter(
    (record) =>
      "attachmentId" in record &&
      attachments.some((attachment) => attachment.id === record.attachmentId),
  );
  const recordsChanged =
    addedRecords.length > 0 || keptRecords.length !== (edit.context?.records.length ?? 0);
  const modelSelection = pinnedQueuedEditModel(edit);
  const commandId = CommandId.make(randomUUID());
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.editQueuedRun, {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      runId: edit.runId,
      commandId,
      ...queuedEditVersion(edit),
      text: restoreAttachmentOnlyBootstrapPrompt(trimMessageText(text), attachments.length > 0),
      ...(modelSelection ? { modelSelection } : {}),
      edit: {
        messageId: edit.messageId,
        attachments,
        ...(recordsChanged
          ? {
              context: {
                version: 1,
                records: withoutRemovedScreenshots([
                  ...new Map(
                    [...keptRecords, ...addedRecords].map(
                      (record) => [record.contextId, record] as const,
                    ),
                  ).values(),
                ]),
              },
            }
          : {}),
      },
    },
  });
  if (result._tag === "Success") {
    if (
      draft !== readComposerDraft(draftKey) ||
      files !== readDraftAttachments(draftKey) ||
      queuedRunEdits.get(key) !== edit
    ) {
      return finish(false, commandId)
        ? mNow(msg("The earlier edit was saved. Review your newer changes and save again."))
        : null;
    }
    if (finish(true)) discardEditDraft(ref, edit.runId);
    return null;
  }
  return finish(false)
    ? mNow(msg("It may have already started. Your edit is still in the composer."))
    : null;
}
