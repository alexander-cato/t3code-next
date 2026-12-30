import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

const {
  delayRead,
  writeDocumentFile,
  writeUnreadableCopy,
  removeCacheFiles,
  environmentClears,
  unreadableDraft,
  savedEditInput,
  setComposerModelSelection,
  selectThreadModel,
} = vi.hoisted(() => ({
  delayRead: vi.fn(async () => {}),
  unreadableDraft: { text: "Saved by another build", context: { version: 999 } },
  removeCacheFiles: vi.fn(async (_path: string) => {}),
  writeDocumentFile: vi.fn(async (_name: string, _contents: string) => {}),
  writeUnreadableCopy: vi.fn(async (_name: string, _contents: string) => {}),
  environmentClears: [] as Array<(environmentId: string) => Promise<void> | void>,
  savedEditInput: { current: undefined as unknown },
  setComposerModelSelection: vi.fn(),
  selectThreadModel: vi.fn(),
}));

vi.mock("../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (environmentId: string) => Promise<void> | void) =>
    environmentClears.push(clear),
}));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  t3Platform: () => ({
    readDocumentFile: async (name: string) => {
      if (name !== "composer-drafts.json") return undefined;
      await delayRead();
      return (
        writeDocumentFile.mock.lastCall?.[1] ??
        JSON.stringify({
          version: 1,
          unreadableDrafts: [{ key: "recovered:chat", draft: savedNewChat("Recovered", "old") }],
          drafts: {
            "recovered:chat": savedNewChat("Typed since", "new"),
            "env:idle~queued-edit~run-1": {
              text: "Unsaved edit [notes.txt](t3-context://v1/file/att-1)",
            },
            "env:stale": {
              text: "",
              context: { version: 1, records: [threadContextRecord(ref, "Build")] },
            },
            "env:stale~queued-edit~run-3": { text: "Recovered over a deleted mention" },
            "env:typing": { text: "Unsent draft" },
            "unread:thread": unreadableDraft,
            "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
          },
        })
      );
    },
    writeDocumentFile: (name: string, contents: string) =>
      name.endsWith(".unreadable")
        ? writeUnreadableCopy(name, contents)
        : writeDocumentFile(name, contents),
    readCacheFile: async () => undefined,
    removeCacheFiles,
  }),
}));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./server.ts", () => ({ readEnvironmentScope: () => true }));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const savedNewChat = (text: string, id: string) => ({
  text,
  newChatPicks: {
    modelSelection: { instanceId: "codex", model: id },
    attachments: [
      {
        id,
        kind: "file",
        path: `composer-attachments/${id}.txt`,
        name: `${id}.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
  },
});
const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  deferFailedDraft,
  draftFilesAtom,
  failedDraftsAtom,
  flushComposerDrafts,
  keepUnsentMessage,
  readComposerDraft,
  restoreComposerDraft,
  saveUnsentMessage,
  setComposerDraftText,
  setNewChatTarget,
  setLiveDraftFiles,
  waitForComposerDraftsLoaded,
  watchEnvironmentRemoval,
} = await import("./composerDrafts.ts");
// Loading these inside a test would count their whole module graph against its timeout, and a test
// below resets modules, which would give later imports another copy of the drafts.
const { appAtomRegistry } = await import("./registry.ts");
const {
  beginQueuedRunEdit,
  composerDraftKey,
  installMovedThreadDrafts,
  saveQueuedRunEdit,
  selectComposerModel,
} = await import("./threadRun.ts");
const {
  addReviewComment,
  pendingReviewCommentsAtom,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} = await import("./reviewComments.ts");

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps an earlier failure separate even after the newer draft is sent", async () => {
  const key = "two-sends";
  const record = threadContextRecord(ref, "First");
  const first = {
    text: formatComposerContextReference(record),
    records: [record],
    attachments: [
      {
        id: "one",
        kind: "image",
        path: "one.png",
        name: "one.png",
        mimeType: "image/png",
        sizeBytes: 1,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
  } as const;
  clearComposerDraft(key);
  const cleared = readComposerDraft(key);
  setComposerDraftText(key, "Second");
  clearComposerDraft(key);
  const latest = readComposerDraft(key);
  expect(deferFailedDraft(key, cleared, first, false)).toBe(true);
  expect(readComposerDraft(key)).toBe(latest);
  expect(appAtomRegistry.get(failedDraftsAtom(key))).toEqual([first]);
  expect(
    deferFailedDraft(key, latest, { text: "Second", records: [], attachments: [] }, false),
  ).toBe(false);

  setComposerDraftText(key, "Still typing");
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("one.png");
  vi.resetModules();
  const reopened = await import("./composerDrafts.ts");
  await reopened.waitForComposerDraftsLoaded();
  expect(reopened.readComposerDraft(key).text).toBe("Still typing");
  const [failed] = appAtomRegistry.get(reopened.failedDraftsAtom(key));
  expect(failed).toEqual({ ...first, attachments: [] });
  if (!failed) throw new Error("Missing failed draft");
  reopened.clearComposerDraft(key);
  reopened.restoreComposerDraft(key, failed.text, failed.records);
  reopened.removeFailedDraft(key, failed);
  await reopened.flushComposerDrafts();
  expect(reopened.composerDraftContext(key, first.text)).toEqual([record]);
  expect(JSON.parse(writeDocumentFile.mock.lastCall?.[1] ?? "{}").failed?.[key]).toBeUndefined();
});

it("saves an edit before its message is removed, and reports when it cannot", async () => {
  const key = "interrupted-edit";
  const savedText = () =>
    JSON.parse(writeDocumentFile.mock.lastCall?.[1] ?? "{}").drafts[key]?.text;
  setComposerDraftText(key, "Separate draft");
  const release = await saveUnsentMessage(key, "Edited message");
  expect(savedText()).toBe("Edited message\n\nSeparate draft");
  expect(readComposerDraft(key).text).toBe("Separate draft");
  release?.();
  await flushComposerDrafts();
  expect(savedText()).toBe("Separate draft");

  // Another try at an edit already recovered in the composer adds the text only once.
  setComposerDraftText(key, "Separate draft\n\nEdited message");
  (await saveUnsentMessage(key, "Edited message"))?.();
  expect(savedText()).toBe("Separate draft\n\nEdited message");
  setComposerDraftText(key, "Separate draft");

  writeDocumentFile.mockRejectedValueOnce(new Error("disk full"));
  expect(await saveUnsentMessage(key, "Edited message")).toBeNull();
  await flushComposerDrafts();
  expect(savedText()).toBe("Separate draft");
});

it("drops every deleted chip kind from the persistent draft while keeping live undo", async () => {
  for (const [index, kind] of ["thread", "file", "future"].entries()) {
    const key = `deleted-chip-${kind}`;
    const record = {
      version: 1,
      kind,
      contextId: `deleted-${kind}-${index}`,
      label: "Mention",
    } as ComposerContextRecord;
    addComposerDraftRecord(key, record);
    setComposerDraftText(key, formatComposerContextReference(record));
    setComposerDraftText(key, "");

    expect(readComposerDraft(key).records).toEqual([record]);
    await flushComposerDrafts();
    expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain(record.contextId);
  }
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it("returns an edit left open at quit to its thread's composer only when that is empty", async () => {
  await waitForComposerDraftsLoaded();

  // The queued message keeps its attachment, so its chip stays behind.
  expect(readComposerDraft("env:idle").text).toBe("Unsaved edit ");
  expect(readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(readComposerDraft("env:stale").text).toBe("Recovered over a deleted mention");
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("Other unsaved edit");
});

it("keeps a file-only queue edit and an occupied draft distinct across a cold launch", async () => {
  const key = "env:has-files";
  const saved = key + "~queued-edit~q";
  const photo = {
    ...savedNewChat("", "local").newChatPicks.attachments[0]!,
    kind: "file" as const,
  };
  setComposerDraftText(key, "*");
  setLiveDraftFiles(saved, { environmentId: ref.environmentId, attachments: [photo] });
  setLiveDraftFiles("env:empty~queued-edit~q", {
    environmentId: ref.environmentId,
    attachments: [{ ...photo, id: "moved" }],
  });
  await flushComposerDrafts();
  vi.resetModules();
  const reopened = await import("./composerDrafts.ts");
  const { appAtomRegistry: fresh } = await import("./registry.ts");
  await reopened.waitForComposerDraftsLoaded();
  expect(reopened.readComposerDraft(key).text).toBe("*");
  const files = fresh.get(reopened.draftFilesAtom);
  expect(files[key]).toBeUndefined();
  expect(files[saved]?.attachments).toEqual([photo]);
  expect(files["env:empty"]?.attachments).toEqual([{ ...photo, id: "moved" }]);
  expect(files["env:empty~queued-edit~q"]).toBeUndefined();
});

it("waits for a successful cold read of both text and files before permitting an edit restore", async () => {
  const key = "env:thread";
  const saved = key + "~queued-edit~read";
  const photo = { ...savedNewChat("", "kept").newChatPicks.attachments[0]!, kind: "file" as const };
  setComposerDraftText(key, "*");
  const mention = threadContextRecord(ref, "Build");
  addComposerDraftRecord(key, mention);
  setLiveDraftFiles(key, {
    environmentId: ref.environmentId,
    attachments: [photo],
    fromEdit: true,
  });
  setComposerDraftText(saved, "Recovered text");
  await flushComposerDrafts();
  vi.resetModules();
  const reopened = await import("./composerDrafts.ts");
  const { appAtomRegistry: fresh } = await import("./registry.ts");
  const { settleSavedQueueEdit } = await import("./threadRun.ts");
  const read = Promise.withResolvers<void>();
  delayRead.mockImplementationOnce(() => read.promise);
  const restore = settleSavedQueueEdit(ref, saved, "restore");
  expect(fresh.get(reopened.composerDraftsReadyAtom)).toBe(false);
  read.reject(new Error("Read failed"));
  expect(await restore).toBe(false);
  expect(fresh.get(reopened.composerDraftsReadyAtom)).toBe(false);
  expect(await settleSavedQueueEdit(ref, saved, "restore")).toBe(false);
  expect(fresh.get(reopened.composerDraftsReadyAtom)).toBe(true);
  expect(reopened.readComposerDraft(key)).toMatchObject({ text: "*", records: [mention] });
  expect(fresh.get(reopened.draftFilesAtom)[key]?.attachments).toEqual([photo]);
  expect(reopened.readComposerDraft(saved).text).toBe("Recovered text");
});

it("does not open a new revision over an older queue draft during a failed or delayed cold read", async () => {
  const target = { ...ref, threadId: ThreadId.make("queued-hydration") };
  const key = composerDraftKey(target);
  const saved = key + "~queued-edit~queued";
  const { recoveredHostFile } = await import("./attachmentCache.ts");
  const old = recoveredHostFile(ref.environmentId, {
    type: "file",
    id: ChatAttachmentId.make("old"),
    name: "old.txt",
    mimeType: "text/plain",
    sizeBytes: 3,
  });
  setComposerDraftText(key, "*");
  setComposerDraftText(saved, "Older local changes");
  setLiveDraftFiles(saved, { environmentId: ref.environmentId, attachments: [old] });
  await flushComposerDrafts();
  vi.resetModules();
  const cold = await import("./composerDrafts.ts");
  const queue = await import("./threadRun.ts");
  const { appAtomRegistry: fresh } = await import("./registry.ts");
  const open = () =>
    queue.beginQueuedRunEdit(target, {
      runId,
      messageId: MessageId.make("revised"),
      originalText: "Revised elsewhere",
      expectedUpdatedAt: "2026-11-14T14:00:00.000Z",
      existingAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      followsThreadSelection: true,
    });
  const gate = Promise.withResolvers<void>();
  delayRead.mockImplementationOnce(() => gate.promise);
  const load = cold.waitForComposerDraftsLoaded();
  open();
  expect(queue.currentQueuedRunEdit(target)).toBeNull();
  gate.reject(new Error("Read failed"));
  await load;
  open();
  expect(queue.currentQueuedRunEdit(target)).toBeNull();
  await cold.waitForComposerDraftsLoaded();
  open();
  expect(queue.currentQueuedRunEdit(target)).toBeNull();
  expect(cold.readComposerDraft(key).text).toBe("*");
  expect(cold.readComposerDraft(saved).text).toBe("Older local changes");
  expect(fresh.get(cold.draftFilesAtom)[saved]?.attachments).toEqual([old]);
  await cold.flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("Revised elsewhere");
});

it("writes an edit at once when the app leaves the foreground", async () => {
  setComposerDraftText("env:backgrounded", "Pasted just now");
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("Pasted just now");
});

it("merges a draft it can read again into the new chat typed since, files included", async () => {
  await waitForComposerDraftsLoaded();
  expect(readComposerDraft("recovered:chat")).toMatchObject({
    text: "Recovered\n\nTyped since",
    newChatPicks: {
      modelSelection: { model: "new" },
      attachments: [{ id: "new" }, { id: "old" }],
    },
  });
});

it("keeps a draft it cannot read beside the one typed since, until its environment goes", async () => {
  const savedDocument = async () => {
    await flushComposerDrafts();
    return JSON.parse(writeDocumentFile.mock.lastCall![1]);
  };
  setComposerDraftText("unread:thread", "Typed over it");
  expect(await savedDocument()).toMatchObject({
    drafts: { "env:typing": { text: "Unsent draft" }, "unread:thread": { text: "Typed over it" } },
    unreadableDrafts: [{ key: "unread:thread", draft: unreadableDraft }],
  });

  for (const clear of environmentClears) await clear("unread");
  expect((await savedDocument()).unreadableDrafts).toBeUndefined();
  expect(writeUnreadableCopy).toHaveBeenCalledWith("composer-drafts.json.unreadable", "");
});

it("keeps sent messages in the file, ahead of the next text, until they have left", async () => {
  const savedText = async () => {
    await flushComposerDrafts();
    return JSON.parse(writeDocumentFile.mock.lastCall![1]).drafts["env:sending"].text;
  };
  setComposerDraftText("env:sending", "Fix the login");
  const firstSent = keepUnsentMessage("env:sending", "Fix the login", []);
  clearComposerDraft("env:sending");
  expect(await savedText()).toBe("Fix the login");

  const secondSent = keepUnsentMessage("env:sending", "Fix the logout", []);
  setComposerDraftText("env:sending", "Update the docs");
  expect(await savedText()).toBe("Fix the login\n\nFix the logout\n\nUpdate the docs");

  firstSent();
  secondSent();
  expect(await savedText()).toBe("Update the docs");
});

it("removes only the environment's own new chat and failed draft files", async () => {
  const target = {
    environmentId: EnvironmentId.make("removed"),
    threadId: ThreadId.make("unsent"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const photo = {
    id: "photo",
    path: "composer-attachments/photo.png",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 10,
    kind: "image" as const,
    width: 1,
    height: 1,
    thumbnailPath: "composer-attachments/thumbnail.png",
  };
  setNewChatTarget(target, { attachments: [photo] });
  const deferred = {
    ...photo,
    id: "deferred",
    path: "composer-attachments/deferred.png",
    thumbnailPath: "composer-attachments/deferred-thumb.png",
  };
  const shared = {
    ...photo,
    id: "shared",
    path: "composer-attachments/shared.png",
    thumbnailPath: "composer-attachments/shared-thumb.png",
  };
  deferFailedDraft(
    "removed:thread",
    null,
    {
      text: "Remove me",
      records: [],
      attachments: [deferred, shared, photo],
    },
    false,
  );
  const kept = { text: "Keep me", records: [], attachments: [shared] };
  deferFailedDraft("other:thread", null, kept, false);
  keepUnsentMessage("removed:waiting", "Fix the login", []);
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("removed:unsent");
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("removed:waiting");

  const sendStartedBefore = watchEnvironmentRemoval(target.environmentId);
  const otherSend = watchEnvironmentRemoval(EnvironmentId.make("other"));
  expect(sendStartedBefore()).toBe(false);
  // Removal resolves once the cleared drafts are on disk, without waiting for the save delay.
  // The first clear is this module's; the copy reopened by an earlier test registered its own.
  await environmentClears[0]?.("removed");
  expect(sendStartedBefore()).toBe(true);
  expect(otherSend()).toBe(false);
  expect(watchEnvironmentRemoval(target.environmentId)()).toBe(false);
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.thumbnailPath);
  expect(removeCacheFiles).toHaveBeenCalledWith(deferred.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(deferred.thumbnailPath);
  expect(removeCacheFiles).toHaveBeenCalledTimes(4);
  expect(removeCacheFiles).not.toHaveBeenCalledWith(shared.path);
  expect(removeCacheFiles).not.toHaveBeenCalledWith(shared.thumbnailPath);
  expect(appAtomRegistry.get(failedDraftsAtom("removed:thread"))).toEqual([]);
  expect(appAtomRegistry.get(failedDraftsAtom("other:thread"))).toEqual([kept]);
  expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("Remove me");
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("Keep me");
  expect(readComposerDraft("removed:unsent")).toEqual({ text: "", records: [] });
  expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("removed:");
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
const voice = vi.hoisted(() => ({
  cancel: vi.fn(),
  getSnapshot: vi.fn(() => ({
    ownerKey: null as string | null,
    pendingSend: null as { ownerKey: string } | null,
    state: { phase: "idle" },
  })),
}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: voice }));
vi.mock("../i18n/messages.ts", () => ({}));
vi.mock("./environments.ts", () => ({
  environmentCatalog: {
    catalogValueAtom: Atom.make({ entries: new Map([["destination", { enabled: true }]]) }),
  },
}));
vi.mock("./composerAttachments.ts", () => {
  const none: [] = [];
  return {
    draftAttachmentKeysAtom: Atom.make([]),
    clearDraftAttachments: vi.fn(),
    draftImportsPending: () => false,
    draftPastePending: () => false,
    moveDraftAttachments: vi.fn(),
    moveDraftImports: vi.fn(),
    readDraftAttachments: () => none,
    uploadAttachmentsForSend: async () => ({ _tag: "Ready", references: [] }),
  };
});
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadRefsAtom: Atom.make([ref]),
    quietThreadShellAtom: () => shell,
  },
  setComposerModelSelection,
  selectThreadModel,
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
    editQueuedRun: {
      run: (_: unknown, { input }: { input: unknown }) =>
        Effect.sync(() => {
          savedEditInput.current = input;
        }),
    },
  },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("live"),
    quietThreadAtom: () => detail,
  },
}));

const runId = RunId.make("queued");
const detail = Atom.make({ projection: { runs: [{ id: runId, status: "queued" }] } }).pipe(
  Atom.keepAlive,
);

it("does not switch drafts or cancel dictation while a recording or its send is pending", async () => {
  await waitForComposerDraftsLoaded();
  const key = composerDraftKey(ref);
  for (const phase of ["preparing", "recording", "transcribing", "post-processing", "idle"]) {
    voice.getSnapshot.mockReturnValueOnce({
      ownerKey: key,
      state: { phase },
      pendingSend: phase === "idle" ? { ownerKey: key } : null,
    });
    beginQueuedRunEdit(ref, {
      runId,
      messageId: MessageId.make("voice-test"),
      originalText: "queued",
      existingAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      followsThreadSelection: true,
    });
    expect(composerDraftKey(ref)).toBe(key);
    expect(voice.cancel).not.toHaveBeenCalled();
  }
});

function annotatedScreenshot() {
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
  return { shot, image, annotation, text };
}

it.each(["pending", "file-only", "failed", "moved"])(
  "retains only durable host bindings across a %s send",
  async (cut) => {
    const { recoveredHostFile } = await import("./attachmentCache.ts");
    const { shot, image, annotation, text } = annotatedScreenshot();
    const key = "env:send-" + cut;
    const host = recoveredHostFile(
      cut === "moved" ? EnvironmentId.make("previous-host") : ref.environmentId,
      shot,
    );
    const sending = [{ ...host, path: "transient-path", thumbnailPath: "temporary-thumbnail" }];
    const prompt = cut === "file-only" ? "" : text;
    const records = cut === "file-only" ? [] : [image, annotation];
    restoreComposerDraft(key, prompt, records);
    setLiveDraftFiles(key, {
      environmentId: ref.environmentId,
      attachments: sending,
      fromEdit: true,
    });
    setLiveDraftFiles(key, { environmentId: ref.environmentId, attachments: [] });
    const release = keepUnsentMessage(key, prompt, records, sending);
    clearComposerDraft(key);
    if (cut === "failed") {
      release();
      const cleared = readComposerDraft(key);
      setComposerDraftText(key, "New draft");
      expect(
        deferFailedDraft(key, cleared, { text: prompt, records, attachments: sending }, true),
      ).toBe(true);
    }
    await flushComposerDrafts();
    const cache = writeDocumentFile.mock.lastCall?.[1];
    expect(cache).not.toContain("transient-path");
    expect(cache).not.toContain("temporary-thumbnail");
    vi.resetModules();
    const cold = await import("./composerDrafts.ts");
    const { appAtomRegistry: fresh } = await import("./registry.ts");
    await cold.waitForComposerDraftsLoaded();
    if (cut === "failed") {
      expect(cold.readComposerDraft(key).text).toBe("New draft");
      expect(fresh.get(cold.draftFilesAtom)[key]).toBeUndefined();
      expect(fresh.get(cold.failedDraftsAtom(key))).toEqual([
        { text, records, attachments: [host] },
      ]);
    } else {
      expect(cold.readComposerDraft(key).text).toBe(prompt);
      expect(fresh.get(cold.draftFilesAtom)[key]?.attachments).toEqual([host]);
      expect(cold.composerDraftContext(key, prompt)).toEqual(records);
      if (cut === "pending") {
        cold.setLiveDraftFiles(key, { environmentId: ref.environmentId, attachments: [] });
        const { screenshotContextId: _removed, ...withoutShot } = annotation;
        expect(cold.composerDraftContext(key, prompt)).toEqual([withoutShot]);
      }
    }
    release();
    await flushComposerDrafts();
  },
);

it.each(["annotated", "file-only", "with-local-pick"])(
  "separates a pending %s message when typing beats hydration",
  async (mode) => {
    await waitForComposerDraftsLoaded();
    const { recoveredHostFile } = await import("./attachmentCache.ts");
    const { shot, image, annotation, text } = annotatedScreenshot();
    const key = "env:pending-open-" + mode;
    const host = recoveredHostFile(ref.environmentId, shot);
    const prompt = mode === "file-only" ? "" : text;
    const records = mode === "file-only" ? [] : [image, annotation];
    const local = {
      ...savedNewChat("", "pinned").newChatPicks.attachments[0]!,
      kind: "file" as const,
    };
    const picks = mode === "with-local-pick" ? [local] : [];
    const release = keepUnsentMessage(key, prompt, records, [
      { ...host, path: "private-picker-path", thumbnailPath: "temporary-picker-thumb" },
      ...picks,
    ]);
    await flushComposerDrafts();
    const gate = Promise.withResolvers<void>();
    delayRead.mockImplementationOnce(() => gate.promise);
    vi.resetModules();
    const cold = await import("./composerDrafts.ts");
    const { appAtomRegistry: fresh } = await import("./registry.ts");
    const opened = cold.waitForComposerDraftsLoaded();
    cold.setComposerDraftText(key, "*");
    gate.resolve();
    await opened;
    expect(cold.readComposerDraft(key)).toMatchObject({ text: "*", records: [] });
    expect(fresh.get(cold.draftFilesAtom)[key]).toBeUndefined();
    expect(cold.composerDraftContext(key, "*")).toEqual([]);
    const saved = { text: prompt, records, attachments: [host, ...picks] };
    expect(fresh.get(cold.failedDraftsAtom(key))).toEqual([saved]);
    await cold.flushComposerDrafts();
    expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("private-picker-path");
    expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("temporary-picker-thumb");
    vi.resetModules();
    const again = await import("./composerDrafts.ts");
    const { appAtomRegistry: reopened } = await import("./registry.ts");
    await again.waitForComposerDraftsLoaded();
    expect(again.readComposerDraft(key).text).toBe("*");
    expect(reopened.get(again.draftFilesAtom)[key]).toBeUndefined();
    const queue = reopened.get(again.failedDraftsAtom(key));
    expect(queue).toEqual([saved]);
    const earlier = queue[0]!;
    again.clearComposerDraft(key);
    again.restoreComposerDraft(key, earlier.text, earlier.records);
    again.setLiveDraftFiles(key, {
      environmentId: ref.environmentId,
      attachments: earlier.attachments,
    });
    again.removeFailedDraft(key, earlier);
    expect(again.composerDraftContext(key, prompt)).toEqual(records);
    expect(reopened.get(again.draftFilesAtom)[key]?.attachments).toEqual(saved.attachments);
    expect(reopened.get(again.failedDraftsAtom(key))).toEqual([]);
    await again.flushComposerDrafts();
    release();
    await flushComposerDrafts();
  },
);

it("recovers a cancelled queue edit with its screenshot and clears the link if the file goes away", async () => {
  await waitForComposerDraftsLoaded();
  const target = { ...ref, threadId: ThreadId.make("queued-screenshot") };
  const original = composerDraftKey(target);
  const { shot, image, annotation, text } = annotatedScreenshot();
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "queued" }] } });
  setComposerDraftText(original, "Separate draft");
  beginQueuedRunEdit(target, {
    runId,
    messageId: MessageId.make("screenshot"),
    originalText: text,
    existingAttachments: [shot],
    context: { version: 1, records: [image, annotation] },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const saved = composerDraftKey(target);
  expect(saved).not.toBe(original);
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "cancelled" }] } });
  expect(composerDraftKey(target)).toBe(original);
  expect(readComposerDraft(original).text).toBe("Separate draft");
  expect(appAtomRegistry.get(draftFilesAtom)[saved]?.attachments).toMatchObject([
    { id: shot.id, hostFile: { environmentId: ref.environmentId, attachment: shot } },
  ]);
  expect(composerDraftContext(saved, text)).toEqual([image, annotation]);
  setLiveDraftFiles(saved, { environmentId: ref.environmentId, attachments: [] });
  const { screenshotContextId: _removed, ...withoutShot } = annotation;
  expect(composerDraftContext(saved, text)).toEqual([withoutShot]);
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "queued" }] } });
});

it("keeps a queued message's existing mention when the run starts during the edit", async () => {
  await waitForComposerDraftsLoaded();
  const record = threadContextRecord({ ...ref, threadId: ThreadId.make("other") }, "Release");
  const text = `Read ${formatComposerContextReference(record)}`;
  const target = { ...ref, threadId: ThreadId.make("queued-thread") };
  const threadKey = composerDraftKey(target);
  beginQueuedRunEdit(target, {
    runId,
    messageId: MessageId.make("message"),
    originalText: text,
    existingAttachments: [],
    context: { version: 1, records: [record] },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const revised = `${text} and summarize`;
  setComposerDraftText(composerDraftKey(target), revised);
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "running" }] } });

  expect(composerDraftKey(target)).toBe(threadKey);
  expect(readComposerDraft(threadKey).text).toBe(revised);
  expect(composerDraftContext(threadKey, revised)).toEqual([record]);
});

const shell = Atom.make<{ handoff: (typeof ref & { state: "departed" }) | null }>({
  handoff: null,
});

it("moves the unsent review note with the draft to the other machine", async () => {
  await Promise.all([waitForComposerDraftsLoaded(), waitForReviewCommentsLoaded()]);
  const to = { environmentId: EnvironmentId.make("destination"), threadId: ThreadId.make("moved") };
  const stop = installMovedThreadDrafts();
  try {
    setComposerDraftText("env:thread", "Please fix this");
    const target = {
      sectionId: "git:working-tree",
      sectionTitle: "Working tree",
      filePath: "src/main.ts",
      startIndex: 0,
      endIndex: 0,
      lines: [
        {
          change: "add",
          oldLineNumber: null,
          newLineNumber: 7,
          oldPosition: 7,
          newPosition: 7,
          content: "return 4;",
        },
      ],
    } as const;
    expect(addReviewComment(ref, target, "Use the retry limit")).toBe(true);
    const [note] = appAtomRegistry.get(pendingReviewCommentsAtom(ref));
    expect(note?.record.text).toBe("Use the retry limit");
    expect(appAtomRegistry.get(pendingReviewCommentsAtom(to))).toEqual([]);

    appAtomRegistry.set(shell, { handoff: { state: "departed", ...to } });
    const text = readComposerDraft("destination:moved").text;
    expect(text).toBe("Please fix this");
    const message = takeReviewComments(to, text);
    expect(message.context?.records).toEqual([note!.record]);
    expect(message.text).toContain(note!.reference);
    message.commit();
  } finally {
    stop();
  }
});

const threadModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const pickedModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const beginModelEdit = (threadId: string) => {
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "queued" }] } });
  const target = { environmentId: ref.environmentId, threadId: ThreadId.make(threadId) };
  beginQueuedRunEdit(target, {
    runId,
    messageId: MessageId.make("message"),
    originalText: "original",
    existingAttachments: [],
    modelSelection: threadModel,
    followsThreadSelection: true,
  });
  return target;
};

it("saves a model picked in a queued edit on the message, not the thread", async () => {
  const target = beginModelEdit("model-save");
  expect(await saveQueuedRunEdit(target, "changed", [], [])).toBeNull();
  expect(savedEditInput.current).not.toHaveProperty("modelSelection");

  beginModelEdit("model-save");
  selectComposerModel(target, pickedModel);
  expect(await saveQueuedRunEdit(target, "changed", [], [])).toBeNull();
  expect(savedEditInput.current).toMatchObject({ modelSelection: pickedModel });
  expect(selectThreadModel).not.toHaveBeenCalled();
});

it("returns the picked model with the edit's text when the run starts", () => {
  const target = beginModelEdit("model-recovery");
  selectComposerModel(target, pickedModel);
  setComposerDraftText(composerDraftKey(target), "changed");

  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "running" }] } });
  expect(setComposerModelSelection).toHaveBeenCalledWith(target, pickedModel);
});
