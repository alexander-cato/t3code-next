import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadNotesError } from "@t3tools/contracts/threadNotes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import { createThreadExport } from "./useThreadExport.logic";

const threadRef = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make("thread-1"));
const transcript = {
  threadId: threadRef.threadId,
  title: "Release plan",
  updatedAt: DateTime.makeUnsafe("2026-11-29T17:30:00.000Z"),
  items: [],
};

function setup(overrides: Partial<Parameters<typeof createThreadExport>[0]> = {}) {
  const toasts = { add: vi.fn(() => "toast-1"), update: vi.fn() };
  const download = vi.fn();
  const exportThread = createThreadExport({
    toasts,
    resolve: mSource,
    notesSupported: () => true,
    loadTranscript: async () => AsyncResult.success(transcript),
    readNotes: async () =>
      AsyncResult.success({
        threadId: threadRef.threadId,
        body: "",
        updatedAt: null,
        pins: [],
        backlinks: [],
      }),
    projectName: () => null,
    download,
    now: () => "2026-11-29T18:00:00.000Z",
    ...overrides,
  });
  return { toasts, download, exportThread };
}

describe("web thread export", () => {
  it("downloads the ZIP and ends the loading toast in success", async () => {
    const { toasts, download, exportThread } = setup();
    expect(await exportThread(threadRef)).toBe(true);
    expect(download).toHaveBeenCalledWith("release-plan-2026-11-29.zip", expect.any(Uint8Array));
    expect(toasts.add).toHaveBeenCalledWith({ type: "loading", title: "Exporting thread…" });
    expect(toasts.update).toHaveBeenCalledWith("toast-1", {
      type: "success",
      title: "Thread exported",
    });
  });

  it("ends the loading toast in an error when notes cannot be read or the download throws", async () => {
    const notes = setup({
      readNotes: async () =>
        AsyncResult.failure(Cause.fail(new ThreadNotesError({ message: "Thread not found." }))),
    });
    expect(await notes.exportThread(threadRef)).toBe(false);
    expect(notes.download).not.toHaveBeenCalled();
    expect(notes.toasts.update).toHaveBeenCalledWith("toast-1", {
      type: "error",
      title: "Could not export the thread",
      description: "The thread's notes could not be read. Try exporting again.",
    });

    const blocked = setup({
      download: () => {
        throw new Error("Blocked by the browser");
      },
    });
    expect(await blocked.exportThread(threadRef)).toBe(false);
    expect(blocked.toasts.update).toHaveBeenCalledWith("toast-1", {
      type: "error",
      title: "Could not export the thread",
      description: "The ZIP could not be downloaded. Try exporting again.",
    });
  });

  it("says why the timeline could not load, and skips notes where none are kept", async () => {
    const readNotes = vi.fn();
    const { toasts, exportThread } = setup({
      notesSupported: () => false,
      readNotes,
      loadTranscript: async () =>
        AsyncResult.failure(Cause.fail(new Error("This thread is too large to export."))),
    });
    expect(await exportThread(threadRef)).toBe(false);
    expect(readNotes).not.toHaveBeenCalled();
    expect(toasts.update).toHaveBeenCalledWith("toast-1", {
      type: "error",
      title: "Could not export the thread",
      description: "This thread is too large to export.",
    });
  });
});
