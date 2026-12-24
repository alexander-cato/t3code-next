import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadNotesError } from "@t3tools/contracts/threadNotes";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-react-native";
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
  const alert = vi.fn();
  const share = vi.fn(async () => true);
  const exportThread = createThreadExport({
    alert,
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
    share,
    now: () => "2026-11-29T18:00:00.000Z",
    ...overrides,
  });
  return { alert, share, exportThread };
}

describe("mobile thread export", () => {
  it("shares the ZIP without an alert", async () => {
    const { alert, share, exportThread } = setup();
    expect(await exportThread(threadRef)).toBe(true);
    expect(share).toHaveBeenCalledWith("release-plan-2026-11-29.zip", expect.any(Uint8Array));
    expect(alert).not.toHaveBeenCalled();
  });

  it("alerts when notes cannot be read, sharing throws, or the device cannot share", async () => {
    const notes = setup({
      readNotes: async () =>
        AsyncResult.failure(Cause.fail(new ThreadNotesError({ message: "Thread not found." }))),
    });
    expect(await notes.exportThread(threadRef)).toBe(false);
    expect(notes.share).not.toHaveBeenCalled();
    expect(notes.alert).toHaveBeenCalledWith(
      "Could not export the thread",
      "The thread's notes could not be read. Try exporting again.",
    );

    const thrown = setup({
      share: async () => {
        throw new Error("Share sheet failed");
      },
    });
    expect(await thrown.exportThread(threadRef)).toBe(false);
    expect(thrown.alert).toHaveBeenCalledWith(
      "Could not export the thread",
      "The ZIP could not be shared. Try exporting again.",
    );

    const unavailable = setup({ share: async () => false });
    expect(await unavailable.exportThread(threadRef)).toBe(false);
    expect(unavailable.alert).toHaveBeenCalledWith(
      "Could not export the thread",
      "Sharing is not available on this device.",
    );
  });
});
