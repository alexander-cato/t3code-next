import { describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { draftFromRevision } from "@t3tools/client-runtime/state/sent-message-edit";
import { referencedComposerContext, uploadedComposerContext } from "../lib/composerContext";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import {
  beginQueuedRunEdit,
  restoreSavedQueueEdit,
  getQueuedRunEdit,
  queuedEditDraftKey,
  resolveQueuedEditPayload,
  type QueuedRunEdit,
} from "./queued-run-edit";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../lib/composerContextClipboard", () => ({
  restoreHostFiles: async (
    environmentId: string,
    attachments: readonly ChatAttachment[],
    install: (files: unknown[]) => boolean,
  ) =>
    install(
      attachments.map((file) => ({
        ...file,
        fileUri: "file:///restored/" + file.name,
        uploadedAttachmentId: file.id,
        uploadEnvironmentId: environmentId,
      })),
    ),
}));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  threadEnvironment: { setModelSelection: {} },
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

const image = (id: string): ChatAttachment => ({
  type: "image",
  id: ChatAttachmentId.make(id),
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
});

function edit(attachments: ReadonlyArray<ChatAttachment>): QueuedRunEdit {
  return {
    runId: RunId.make("run-1"),
    messageId: MessageId.make("message-1"),
    originalText: "original",
    existingAttachments: attachments,
  };
}

function record(attachment: ChatAttachment, index: number): ComposerContextRecord {
  const binding = {
    version: 1,
    contextId: ComposerContextId.make(`ctx-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  } as const;
  return attachment.type === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" };
}

function context(attachmentIds: ReadonlyArray<string>): OrchestrationMessageContext {
  return { version: 1, records: attachmentIds.map((id, index) => record(image(id), index)) };
}

describe("resolveQueuedEditPayload", () => {
  it("resends the kept server attachments ahead of the newly uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: undefined,
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept", "uploaded"]);
  });

  it("rebinds context records from the draft's ids to the uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([]),
      draftContext: context(["draft-1"]),
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.context?.records).toEqual([
      expect.objectContaining({ attachmentId: "uploaded" }),
    ]);
  });

  it("drops the record of an attachment the user removed", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: context(["kept", "gone"]),
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept"]);
    expect(payload.context?.records).toEqual([expect.objectContaining({ attachmentId: "kept" })]);
  });

  it("sends an empty context when the user removed the message's only record", () => {
    const notes: ChatAttachment = { ...image("notes"), type: "file", mimeType: "text/plain" };
    const chip = record(notes, 0);
    const originalText = `Summarize ${formatComposerContextReference(chip)}`;
    const payload = resolveQueuedEditPayload({
      edit: { ...edit([notes]), originalText, context: { version: 1, records: [chip] } },
      draftContext: undefined,
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments).toEqual([]);
    expect(payload.context).toEqual({ version: 1, records: [] });
  });
});

describe("beginQueuedRunEdit", () => {
  it("silently drops an untouched edit when its run starts", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-untouched";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
  });

  it("recovers changed text into an empty thread draft", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-changed-recover";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "revised");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("revised");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message left the queue. Your edit is back in the composer.",
    );
  });

  it("keeps an edit whose only change is an image still importing, and the image follows", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-importing";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    const paste = startComposerDraftOperation(queuedEditDraftKey(threadKey, runId));
    paste.startAttachmentImport();

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getComposerDraftSnapshot(threadKey).text).toBe("original");
    expect(paste.signal.aborted).toBe(false);
    expect(paste.draftKey()).toBe(threadKey);
    paste.finish();
  });

  it.each(["cancelled", "missing", "revised", "started"])(
    "keeps file bindings until the open version starts (%s)",
    async (outcome) => {
      await waitForComposerDraftsLoaded();
      const key = `env-exit:thread-file-${outcome}`;
      const host = {
        ...image("same-name"),
        type: "file" as const,
        mimeType: "text/plain",
        name: "notes.txt",
      };
      const chip = record(host, 0);
      const originalText = formatComposerContextReference(chip);
      const row = {
        ...edit([host]),
        originalText,
        context: { version: 1 as const, records: [chip] },
      };
      const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>(
        [{ id: row.runId, status: "queued" }],
      );
      beginQueuedRunEdit(key, row, runs, () => outcome === "started");
      const saved = queuedEditDraftKey(key, row.runId);
      appAtomRegistry.set(runs, [{ id: row.runId, status: "starting" }]);
      expect(getQueuedRunEdit(key)?.messageId).toBe(row.messageId);
      appAtomRegistry.set(
        runs,
        outcome === "missing"
          ? []
          : [{ id: row.runId, status: outcome === "cancelled" ? "cancelled" : "running" }],
      );
      await flushComposerDrafts();
      expect(getQueuedRunEdit(key)).toBeNull();
      expect(getComposerDraftSnapshot(key).text).toBe("");
      if (outcome === "started") {
        expect(getComposerDraftSnapshot(saved).queuedAttachments).toBeUndefined();
        return;
      }
      expect(getComposerDraftSnapshot(saved).queuedAttachments).toEqual([host]);
      expect(await restoreSavedQueueEdit(key, saved)).toBe(true);
      const draft = getComposerDraftSnapshot(key);
      expect(draft.text.trim()).toBe(originalText);
      expect(draft.context?.records).toEqual([chip]);
      expect(draft.attachments).toMatchObject([{ id: host.id, uploadedAttachmentId: host.id }]);
    },
  );

  it("recovers the exact screenshot link on a cold send and omits only the missing file", async () => {
    await waitForComposerDraftsLoaded();
    const key = "env-exit:thread-cold-annotation";
    const shot = {
      type: "image" as const,
      id: ChatAttachmentId.make("server-shot"),
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const image = {
      version: 1,
      kind: "image",
      contextId: ComposerContextId.make("image_card"),
      label: shot.name,
      attachmentId: shot.id,
      name: shot.name,
      mimeType: shot.mimeType,
      sizeBytes: shot.sizeBytes,
    } as const;
    const annotation = {
      version: 1,
      kind: "preview-annotation",
      contextId: ComposerContextId.make("preview-annotation_card"),
      label: "Move the filter",
      annotationId: "card",
      pageUrl: "http://localhost/board",
      pageTitle: "Board",
      comment: "Move the filter",
      targetSummary: "1 selected element",
      styleChanges: [],
      screenshotContextId: image.contextId,
    } as const;
    const text = formatComposerContextReference(annotation);
    const row = {
      ...edit([shot]),
      originalText: text,
      context: { version: 1 as const, records: [image, annotation] },
    };
    const saved = queuedEditDraftKey(key, row.runId);
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: row.runId, status: "queued" },
    ]);
    beginQueuedRunEdit(key, row, runs);
    appAtomRegistry.set(runs, [{ id: row.runId, status: "cancelled" }]);
    const raw = JSON.stringify({
      schemaVersion: 1,
      drafts: { [saved]: getComposerDraftSnapshot(saved) },
    });
    vi.resetModules();
    const fresh = await import("./use-composer-drafts");
    const { appAtomRegistry: registry } = await import("./atom-registry");
    const queue = await import("./queued-run-edit");
    await fresh.waitForComposerDraftsLoaded();
    registry.set(
      fresh.composerDraftsAtom,
      fresh.decodePersistedComposerState(JSON.parse(raw)).drafts,
    );
    expect(await queue.restoreSavedQueueEdit(key, saved)).toBe(true);
    const draft = fresh.getComposerDraftSnapshot(key);
    const bound = referencedComposerContext(draft.text, draft.context);
    expect(draft.attachments.map((file) => file.id)).toEqual([shot.id]);
    expect(uploadedComposerContext(bound, draft.attachments, [shot])?.records).toEqual([
      image,
      annotation,
    ]);
    const { screenshotContextId: _removed, ...withoutShot } = annotation;
    const omitted = draftFromRevision({ text, context: row.context, attachments: [shot] }, [shot]);
    expect(uploadedComposerContext(omitted.context, [], [])?.records).toEqual([withoutShot]);
  });

  it("reopens a queued host file with its binding and leaves an occupied composer alone", async () => {
    const key = "env-exit:thread-cold";
    const host = {
      ...image("host-file"),
      type: "file" as const,
      mimeType: "text/plain",
      name: "notes.txt",
    };
    const chip = record(host, 1);
    const row = {
      ...edit([host]),
      originalText: formatComposerContextReference(chip),
      context: { version: 1 as const, records: [chip] },
    };
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: row.runId, status: "queued" },
    ]);
    await waitForComposerDraftsLoaded();
    setComposerDraftText(key, "*");
    beginQueuedRunEdit(key, row, runs);
    const saved = queuedEditDraftKey(key, row.runId);
    const raw = JSON.stringify({
      schemaVersion: 1,
      drafts: { [key]: getComposerDraftSnapshot(key), [saved]: getComposerDraftSnapshot(saved) },
    });
    vi.resetModules();
    const fresh = await import("./use-composer-drafts");
    const { appAtomRegistry: registry } = await import("./atom-registry");
    const queue = await import("./queued-run-edit");
    const latest = {
      ...edit([]),
      originalText: "New revision",
      expectedUpdatedAt: "2026-01-03T00:00:00.000Z",
    };
    queue.beginQueuedRunEdit(key, latest, runs);
    expect(queue.getQueuedRunEdit(key)).toBeNull();
    await fresh.waitForComposerDraftsLoaded();
    registry.set(
      fresh.composerDraftsAtom,
      fresh.decodePersistedComposerState(JSON.parse(raw)).drafts,
    );
    queue.beginQueuedRunEdit(key, latest, runs);
    expect(queue.getQueuedRunEdit(key)).toBeNull();
    expect(fresh.getComposerDraftSnapshot(saved).queuedAttachments).toEqual([host]);
    expect(await queue.restoreSavedQueueEdit(key, saved)).toBe(false);
    expect(fresh.getComposerDraftSnapshot(key).text).toBe("*");
    expect(fresh.getComposerDraftSnapshot(saved).queuedAttachments).toEqual([host]);
    fresh.setComposerDraftText(key, "");
    expect(await queue.restoreSavedQueueEdit(key, saved)).toBe(true);
    const draft = fresh.getComposerDraftSnapshot(key);
    expect(draft.attachments).toMatchObject([
      {
        id: host.id,
        uploadedAttachmentId: host.id,
        uploadEnvironmentId: "env-exit",
        name: "notes.txt",
      },
    ]);
    expect(draft.context?.records).toEqual([chip]);
    expect(draft.text.trim()).toBe(row.originalText);
    expect(fresh.getComposerDraftSnapshot(saved).text).toBe("");
  });

  it("ends a changed edit when its run starts, without the thread's composer mounted", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-exit";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work");
    const saved = queuedEditDraftKey(threadKey, runId);
    await restoreSavedQueueEdit(threadKey, saved);
    expect(getComposerDraftSnapshot(saved).text).toBe("changed");
    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work");
    setComposerDraftText(threadKey, "");
    await restoreSavedQueueEdit(threadKey, saved);
    expect(getComposerDraftSnapshot(threadKey).text).toBe("changed");
    expect(getComposerDraftSnapshot(saved).text).toBe("");
  });
});
