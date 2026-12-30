import { useAtomValue } from "@effect/atom-react";
import {
  withReferencedScreenshots,
  withoutRemovedScreenshots,
} from "@t3tools/client-runtime/queued-run-edit";
import { draftHoldsText } from "@t3tools/client-runtime/state/thread-rewind";
import {
  ForwardCompatibleArray,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  mergeSavedDraftAttachments,
  readSavedDrafts,
  UnreadableSavedDraft,
  decodeSavedFile,
} from "@t3tools/client-runtime/state/saved-drafts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import type { RefObject } from "react";

import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import type { DraftAttachment } from "./composerAttachments.ts";
import {
  discardAttachmentFiles,
  recoveredHostFile,
  SavedDraftAttachment,
} from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a documents file so a draft survives leaving the thread, relaunching and the
 * OS purging the cache. Attachments stay in `composerAttachments.ts`, except those of a new chat and
 * of a detached edit, which are saved with the draft so it reopens whole after a relaunch.
 */
const DRAFTS_FILE = "composer-drafts.json";
const UNREADABLE_DRAFTS_FILE = `${DRAFTS_FILE}.unreadable`;
const SAVE_DELAY_MS = 300;

const NewChat = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(ThreadGroup),
});

// What a new chat's composer holds only in memory: its model and permission picks and its files,
// whose copies live in the cache directory.
const NewChatPicks = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  attachments: Schema.Array(SavedDraftAttachment),
});

export interface ComposerDraft {
  readonly newChat?: typeof NewChat.Type;
  readonly newChatFromCache?: true;
  readonly queueSnapshot?:
    | ((text: string) => {
        readonly files: LiveFiles;
        readonly records: readonly ComposerContextRecord[];
      })
    | undefined;
  readonly newChatPicks?: typeof NewChatPicks.Type;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly seenMentions?: ReadonlySet<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

export type ComposerDraftSelection = { readonly start: number; readonly end: number };
export type ComposerDraftLoader = {
  /** The draft in the editor: the thread's, or that of a queued message being edited. */
  readonly draftKey: string;
  readonly replace: (text: string, start?: number, end?: number) => void;
  readonly selection: RefObject<ComposerDraftSelection | null>;
  readonly editor: RefObject<{
    readonly readDocument: () => {
      readonly text: string;
      readonly selectionStart: number;
      readonly selectionEnd: number;
    };
  } | null>;
};

/**
 * The mounted composer showing a draft keyed here. State updates use it so external recovery does
 * not leave the native editor showing the pre-recovery text.
 */
export const draftLoaders = new Map<string, ComposerDraftLoader>();

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

/** Records only back mention chips inside `text`, so whitespace-only text has no live draft. */
export function isEmptyComposerDraft(draft: ComposerDraft | undefined): boolean {
  return draft === undefined || draft.text.trim() === "";
}

const isEmptyDraft = (draft: ComposerDraft | undefined) =>
  draft === undefined || (draft.text.trim() === "" && draft.records.length === 0);

const EditFiles = Schema.Struct({
  environmentId: EnvironmentId,
  attachments: Schema.Array(SavedDraftAttachment),
});

type LiveFiles = {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  readonly fromEdit?: true;
};

export const draftFilesAtom = Atom.make<Readonly<Record<string, LiveFiles>>>({}).pipe(
  Atom.keepAlive,
);

export function setLiveDraftFiles(key: string, input: LiveFiles) {
  const { [key]: previous, ...rest } = appAtomRegistry.get(draftFilesAtom);
  const fromEdit = input.fromEdit || previous?.fromEdit || key.includes(QUEUED_EDIT_MARKER);
  const files = fromEdit ? { ...input, fromEdit: true as const } : input;
  appAtomRegistry.set(draftFilesAtom, files.attachments.length ? { ...rest, [key]: files } : rest);
  if (
    fromEdit ||
    files.attachments.some((file) => file.hostFile) ||
    previous?.attachments.some((file) => file.hostFile)
  ) {
    void load();
    scheduleSave();
  }
}

const SavedDraft = Schema.Struct({
  editFiles: Schema.optionalKey(EditFiles),
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  newChat: Schema.optionalKey(NewChat),
  newChatPicks: Schema.optionalKey(NewChatPicks),
});
const draftsDocument = <Draft extends Schema.Top>(draft: Draft) =>
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      failed: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Array(
            Schema.Struct({
              text: Schema.String,
              records: OrchestrationMessageContext.fields.records,
              attachments: Schema.optionalKey(Schema.Array(SavedDraftAttachment)),
            }),
          ),
        ),
      ),
      drafts: Schema.Record(Schema.String, draft),
      unreadableDrafts: Schema.optionalKey(Schema.Array(UnreadableSavedDraft)),
    }),
  );
const decodeDocument = Schema.decodeUnknownSync(draftsDocument(Schema.Unknown));
const decodeDraft = Schema.decodeUnknownOption(SavedDraft);
const encodeDocument = Schema.encodeUnknownSync(draftsDocument(SavedDraft));
const decodeUnreadableFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    newChatPicks: Schema.Struct({ attachments: ForwardCompatibleArray(SavedDraftAttachment) }),
  }),
);

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly failed: Readonly<Record<string, readonly FailedDraft[]>>;
  readonly ready: boolean;
}>({ drafts: {}, failed: {}, ready: false }).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:composer-drafts"),
);

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);

/** Messages that have not left yet. The file keeps them ahead of what was typed since. */
const unsentMessages = new Set<{
  readonly key: string;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<DraftAttachment>;
}>();

function cachedPick(path: string) {
  const [folder, file, extra] = path.split("/");
  return (
    folder === "composer-attachments" &&
    !!file &&
    file !== "." &&
    file !== ".." &&
    !file.includes("\\") &&
    extra === undefined
  );
}

// A host upload can still carry transient picker paths. Retain only its host
// binding alongside any local picks already copied to the composer cache. A thread
// moved to another machine keeps the original binding, so its file stays visible.
function durableDraftFiles(attachments: ReadonlyArray<DraftAttachment>) {
  return attachments.flatMap<DraftAttachment>((file) => {
    const { hostFile } = file;
    if (!hostFile) {
      return cachedPick(file.path)
        ? [{ ...file, thumbnailPath: cachedPick(file.thumbnailPath) ? file.thumbnailPath : "" }]
        : [];
    }
    const { environmentId, attachment } = hostFile;
    return file.id === attachment.id ? [recoveredHostFile(environmentId, attachment)] : [];
  });
}

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let writeFailed = false;

function mergeNewChatPicks(
  existing: ComposerDraft["newChatPicks"],
  recovered: ComposerDraft["newChatPicks"],
): ComposerDraft["newChatPicks"] {
  if (!existing || !recovered) return existing ?? recovered;
  return {
    ...recovered,
    ...existing,
    attachments: mergeSavedDraftAttachments(existing.attachments, recovered.attachments),
  };
}

function load() {
  loading ??= readDocumentFileMovedFromCache(t3Platform(), DRAFTS_FILE)
    .then((raw) =>
      decodeSavedFile(raw, decodeDocument, (contents) => {
        console.warn("[composer-drafts] set aside a drafts file this build cannot read");
        return t3Platform().writeDocumentFile(UNREADABLE_DRAFTS_FILE, contents);
      }),
    )
    .then((document) => {
      const saved: Record<string, ComposerDraft> = {};
      const { drafts: current, failed: pending } = appAtomRegistry.get(state);
      const files = { ...appAtomRegistry.get(draftFilesAtom) };
      const failed = { ...pending };
      if (document) {
        const read = readSavedDrafts(document, decodeDraft);
        unreadableDrafts = read.unreadableDrafts;
        for (const [key, queue] of Object.entries(document.failed ?? {})) {
          failed[key] = [
            ...queue.map(({ attachments, ...draft }) => ({
              ...draft,
              attachments: durableDraftFiles(attachments ?? []),
            })),
            ...(pending[key] ?? []),
          ];
        }
        for (const [key, draft] of read.drafts) {
          const records = draft.context?.records ?? [];
          const edit = draft.editFiles;
          if (edit && key.startsWith(`${edit.environmentId}:`) && edit.attachments.length) {
            // A pending send is one message. Never join its file to typing that
            // arrived before the cache, even if the saved message was file-only.
            if (!key.includes(QUEUED_EDIT_MARKER) && (key in current || files[key])) {
              const attachments = durableDraftFiles(edit.attachments);
              if (attachments.length || !isEmptyDraft({ text: draft.text, records })) {
                failed[key] = [...(failed[key] ?? []), { text: draft.text, records, attachments }];
              }
              continue;
            }
            files[key] = {
              environmentId: edit.environmentId,
              attachments: mergeSavedDraftAttachments(
                files[key]?.attachments ?? [],
                edit.attachments,
              ),
              fromEdit: true,
            };
          }
          const existing = saved[key];
          const newChat = existing?.newChat ?? draft.newChat;
          const newChatPicks = mergeNewChatPicks(existing?.newChatPicks, draft.newChatPicks);
          saved[key] = {
            ...(existing ? putAhead(existing, draft.text, records) : { text: draft.text, records }),
            ...(newChat ? { newChat, newChatFromCache: true } : {}),
            ...(newChatPicks ? { newChatPicks } : {}),
          };
        }
      }
      // Edits made before the file was read win over what it holds.
      const drafts = { ...saved, ...current };
      // After restart, a queue draft has no live version to compare with the host.
      for (const [key, draft] of Object.entries(saved)) {
        const marker = key.indexOf(QUEUED_EDIT_MARKER);
        if (marker === -1 || key in current) continue;
        delete drafts[key];
        const threadKey = key.slice(0, marker);
        // Legacy drafts may still contain a chip whose file was only in the live queue.
        const recordIds = new Set(draft.records.map((record) => record.contextId));
        const text = replaceComposerContextReferences(draft.text, (reference) =>
          (reference.kind === "file" || reference.kind === "image") &&
          !recordIds.has(reference.contextId)
            ? ""
            : reference.source,
        );
        // A detached host file must be authorized again before joining the ordinary draft.
        if (
          isEmptyComposerDraft(drafts[threadKey]) &&
          !files[threadKey] &&
          !files[key]?.attachments.some((file) => file.hostFile)
        ) {
          drafts[threadKey] = { ...draft, text };
          if (files[key]) {
            files[threadKey] = files[key];
            delete files[key];
          }
        } else if (text.trim() || files[key]) drafts[key] = { ...draft, text };
      }
      appAtomRegistry.set(draftFilesAtom, files);
      appAtomRegistry.set(state, { drafts, failed, ready: true });
    })
    .catch((error: unknown) => {
      // A file that failed to read is not an empty composer. A later restore or flush can retry.
      loading = undefined;
      console.warn("[composer-drafts] could not load drafts", error);
    });
  return loading;
}

// Keep undo history in the editor. A reload cannot undo a deleted chip.
function recordsForCache(draft: ComposerDraft) {
  const seen = draft.seenMentions;
  if (!seen?.size) return draft.records;
  const referenced = new Set(
    collectComposerContextReferences(draft.text).map((ref) => ref.contextId),
  );
  const retained = new Set(withReferencedScreenshots(draft.records, referenced));
  return draft.records.filter((record) => !seen.has(record) || retained.has(record));
}

function save() {
  writeFailed = false;
  // After the read, so a save never drops drafts the file holds.
  writes = writes
    .then(load)
    .then(() => {
      const current = appAtomRegistry.get(state);
      if (!current.ready) {
        writeFailed = true;
        return;
      }
      // One draft over the limit would stop the save of all of them.
      const capped = (records: ReadonlyArray<ComposerContextRecord>) =>
        records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS);
      const withUnsent = { ...current.drafts };
      const files = { ...appAtomRegistry.get(draftFilesAtom) };
      const failures = { ...current.failed };
      for (const [key, file] of Object.entries(files)) {
        if (file.fromEdit || file.attachments.some((row) => row.hostFile))
          withUnsent[key] ??= EMPTY_DRAFT;
      }
      // A pending host attachment belongs to its message. If another draft has
      // appeared, preserve the pending message separately through a cold start.
      for (const { key, text, records, attachments } of [...unsentMessages].reverse()) {
        const durable = durableDraftFiles(attachments);
        if (durable.some((file) => file.hostFile)) {
          if (!isEmptyDraft(withUnsent[key]) || files[key]) {
            failures[key] = [{ text, records, attachments }, ...(failures[key] ?? [])];
            continue;
          }
          files[key] = {
            environmentId: EnvironmentId.make(key.slice(0, key.indexOf(":"))),
            attachments: durable,
          };
        }
        withUnsent[key] = putAhead(withUnsent[key] ?? EMPTY_DRAFT, text, records);
      }
      const failed = Object.fromEntries(
        Object.entries(failures).flatMap(([key, queue]) => {
          const saved = queue.flatMap((draft) => {
            const attachments = durableDraftFiles(draft.attachments);
            if (isEmptyDraft(draft) && !attachments.length) return [];
            return [
              {
                text: draft.text,
                records: capped(draft.records),
                ...(attachments.length ? { attachments } : {}),
              },
            ];
          });
          return saved.length ? [[key, saved] as const] : [];
        }),
      );
      const drafts = Object.fromEntries(
        Object.entries(withUnsent).flatMap(([key, draft]) => {
          const snapshot = draft.queueSnapshot?.(draft.text);
          const live = files[key];
          const local =
            live && (live.fromEdit || live.attachments.some((file) => file.hostFile))
              ? {
                  environmentId: live.environmentId,
                  attachments: durableDraftFiles(live.attachments),
                }
              : undefined;
          const records = capped([...recordsForCache(draft), ...(snapshot?.records ?? [])]);
          const editFiles = snapshot?.files.attachments.length
            ? {
                environmentId: snapshot.files.environmentId,
                attachments: [...snapshot.files.attachments, ...(local?.attachments ?? [])],
              }
            : local;
          if (
            draft.text.trim() === "" &&
            records.length === 0 &&
            !editFiles &&
            !draft.newChatPicks?.attachments.length
          )
            return [];
          return [
            [
              key,
              {
                text: draft.text,
                ...(editFiles
                  ? {
                      editFiles: {
                        environmentId: editFiles.environmentId,
                        attachments: editFiles.attachments,
                      },
                    }
                  : {}),
                ...(draft.newChat ? { newChat: draft.newChat } : {}),
                ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
                ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
              },
            ] as const,
          ];
        }),
      );
      return t3Platform().writeDocumentFile(
        DRAFTS_FILE,
        encodeDocument({
          version: 1,
          drafts,
          failed,
          ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
        }),
      );
    })
    // A failed write leaves the drafts in memory; the next edit or flush writes again.
    .catch((error: unknown) => {
      writeFailed = true;
      console.warn("[composer-drafts] could not save drafts", error);
    });
}

function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    save();
  }, SAVE_DELAY_MS);
}

/** Writes a pending save now, before the OS can suspend the app ahead of its timer. */
export function flushComposerDrafts(): Promise<void> {
  if (timer !== undefined || writeFailed) {
    clearTimeout(timer);
    timer = undefined;
    save();
  }
  return writes;
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(state, (value) => value.ready);
}

export function setNewChatTarget(
  target: typeof NewChat.Type,
  picks: typeof NewChatPicks.Type,
): void {
  const key = `${target.environmentId}:${target.threadId}`;
  update(key, (draft) => ({ ...draft, newChat: target, newChatPicks: picks }));
}

export function forgetNewChatTarget(key: string): void {
  const { newChat, newChatPicks } = readComposerDraft(key);
  if (newChat === undefined && newChatPicks === undefined) return;
  update(key, ({ text, records }) => ({ text, records }));
}

export function setComposerDraftText(key: string, text: string): void {
  const draft = readComposerDraft(key);
  if (draft.text === text) return;
  if (!draft.text || draft.records.length === 0) {
    update(key, () => ({ ...draft, text }));
    return;
  }
  const unseen = draft.records.filter((record) => !draft.seenMentions?.has(record));
  if (unseen.length) {
    const references = collectComposerContextReferences(draft.text);
    const seenMentions = new Set(draft.seenMentions);
    for (const record of unseen) {
      if (references.some((ref) => ref.contextId === record.contextId && ref.kind === record.kind))
        seenMentions.add(record);
    }
    update(key, () => ({ ...draft, text, seenMentions }));
    return;
  }
  update(key, () => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    ...(attached && draft.seenMentions
      ? {
          seenMentions: new Set(
            [...draft.seenMentions].filter((seen) => seen.contextId !== record.contextId),
          ),
        }
      : {}),
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  const draft = readComposerDraft(key);
  const records = withReferencedScreenshots(draft.records, named);
  // While editing a queue row, the host records join the text at Save.
  if (draft.queueSnapshot) return records;
  const files = appAtomRegistry.get(draftFilesAtom)[key]?.attachments;
  return withoutRemovedScreenshots(
    records.filter(
      (record) =>
        !("attachmentId" in record) || files?.some((file) => file.id === record.attachmentId),
    ),
  );
}

export function setQueuedFileSnapshot(key: string, queueSnapshot: ComposerDraft["queueSnapshot"]) {
  update(key, (draft) => ({ ...draft, queueSnapshot }));
}

export function clearComposerDraft(key: string): void {
  // Each send needs a distinct snapshot even when a newer send has also emptied the editor.
  update(key, ({ text: _text, records: _records, queueSnapshot: _queueSnapshot, ...newChat }) => ({
    ...EMPTY_DRAFT,
    ...newChat,
  }));
}

export interface FailedDraft extends ComposerDraft {
  readonly attachments: ReadonlyArray<DraftAttachment>;
}

const NO_FAILURES: readonly FailedDraft[] = [];
export const failedDraftsAtom = Atom.family((key: string) =>
  Atom.map(state, ({ failed }) => failed[key] ?? NO_FAILURES),
);

function setFailedDrafts(key: string, queue: readonly FailedDraft[]) {
  const current = appAtomRegistry.get(state);
  const failed = { ...current.failed };
  if (queue.length) failed[key] = queue;
  else delete failed[key];
  appAtomRegistry.set(state, { ...current, failed });
  scheduleSave();
}

export function removeFailedDraft(key: string, restored: FailedDraft) {
  const queue = appAtomRegistry.get(failedDraftsAtom(key));
  if (queue[0] === restored) setFailedDrafts(key, queue.slice(1));
}

export function deferFailedDraft(
  key: string,
  cleared: ComposerDraft | null,
  failed: FailedDraft,
  hasNewInput: boolean,
): boolean {
  if (readComposerDraft(key) === cleared && !hasNewInput) return false;
  setFailedDrafts(key, [...appAtomRegistry.get(failedDraftsAtom(key)), failed]);
  return true;
}

/** Keeps a sent message in the file, though its composer is clear, until the returned call. */
export function keepUnsentMessage(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: ReadonlyArray<DraftAttachment> = [],
): () => void {
  const message = { key, text, records, attachments };
  unsentMessages.add(message);
  scheduleSave();
  return () => {
    if (unsentMessages.delete(message)) scheduleSave();
  };
}

/** Like `keepUnsentMessage`, but resolves once the text is in the file; null when it could not be. */
export async function saveUnsentMessage(key: string, text: string): Promise<(() => void) | null> {
  const release = keepUnsentMessage(key, text, []);
  await flushComposerDrafts();
  if (!writeFailed) return release;
  release();
  return null;
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const draft = readComposerDraft(from);
  update(to, () => draft);
  clearComposerDraft(from);
}

const environmentRemovals = new Map<EnvironmentId, number>();

/**
 * Returns a check for whether the environment was removed since this call. It stays true after the
 * environment is paired again, so a send that fails late cannot restore a draft removal cleared.
 */
export function watchEnvironmentRemoval(environmentId: EnvironmentId): () => boolean {
  const removals = environmentRemovals.get(environmentId);
  return () => environmentRemovals.get(environmentId) !== removals;
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  environmentRemovals.set(environmentId, (environmentRemovals.get(environmentId) ?? 0) + 1);
  await load();
  for (const message of unsentMessages) {
    if (message.key.startsWith(`${environmentId}:`)) unsentMessages.delete(message);
  }
  const current = appAtomRegistry.get(state);
  const removed: DraftAttachment[] = [];
  const retained: DraftAttachment[] = [];
  const prefix = `${environmentId}:`;
  const drafts = { ...current.drafts };
  for (const [key, draft] of Object.entries(drafts)) {
    const removing = key.startsWith(prefix);
    if (draft.newChatPicks) (removing ? removed : retained).push(...draft.newChatPicks.attachments);
    if (removing) delete drafts[key];
  }
  const failed = { ...current.failed };
  for (const [key, queue] of Object.entries(failed)) {
    const removing = key.startsWith(prefix);
    for (const entry of queue) (removing ? removed : retained).push(...entry.attachments);
    if (removing) delete failed[key];
  }
  unreadableDrafts = unreadableDrafts.filter(({ key, draft }) => {
    const removing = key.startsWith(prefix);
    const files = decodeUnreadableFiles(draft);
    if (Option.isSome(files)) {
      (removing ? removed : retained).push(...files.value.newChatPicks.attachments);
    }
    return !removing;
  });
  discardAttachmentFiles(removed, retained);
  appAtomRegistry.set(state, { ...current, drafts, failed });
  scheduleSave();
  await flushComposerDrafts();
});

// Nothing tells whose text the damaged copy holds, so removing any environment erases it.
clearWhenEnvironmentRemoved(async () => {
  await load();
  await t3Platform().writeDocumentFile(UNREADABLE_DRAFTS_FILE, "");
});

function putAhead(
  draft: ComposerDraft,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): ComposerDraft {
  return {
    ...draft,
    text:
      text === "" ||
      draft.text === text ||
      (records.length === 0 && draftHoldsText(draft.text, text))
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  };
}

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => putAhead(draft, text, records));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}

const sentOverSuggestionFamily = Atom.family((_key: string) =>
  Atom.make<RunId | null>(null).pipe(Atom.keepAlive),
);

/**
 * The run whose suggestion showed when the thread's last message went out. The thread looks idle
 * until its new run arrives, so that run's suggestion stays hidden, also in a composer mounted
 * meanwhile.
 */
export function sentOverSuggestionAtom(key: string) {
  return sentOverSuggestionFamily(key);
}

export function setSentOverSuggestion(key: string, runId: RunId | null): void {
  appAtomRegistry.set(sentOverSuggestionFamily(key), runId);
}
