import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { v2MessageRow } from "./state/orchestrationV2TestFixtures.ts";
import {
  buildThreadExportZip,
  runThreadExport,
  threadExportFileName,
  threadExportMarkdown,
  type ThreadExportInput,
} from "./threadExport.ts";

const input = (): ThreadExportInput => {
  const user = v2MessageRow("Ship it?", 0);
  return {
    environmentId: EnvironmentId.make("environment-1"),
    projectName: "Alpha",
    exportedAt: "2026-11-29T18:00:00.000Z",
    notes: {
      threadId: ThreadId.make("thread-v2"),
      body: "Remember [[Release plan]].",
      updatedAt: "2026-11-29T17:00:00.000Z",
      pins: [
        {
          messageId: MessageId.make("message:1"),
          role: "assistant",
          excerpt: "Use the flag.",
          pinnedAt: "2026-11-29T17:00:00.000Z",
        },
      ],
      backlinks: [],
    },
    transcript: {
      threadId: ThreadId.make("thread-v2"),
      title: "Deploy: Friday ✓",
      updatedAt: DateTime.makeUnsafe("2026-11-29T17:30:00.000Z"),
      items: [
        user,
        {
          ...user,
          position: 1,
          item: {
            ...user.item,
            id: "item:command" as never,
            type: "command_execution",
            input: "echo ```",
            exitCode: 0,
          } as never,
        },
      ],
    },
  };
};

describe("thread export", () => {
  it("names the archive after the title and day", () => {
    expect(threadExportFileName("Deploy: Friday ✓", "2026-11-29T18:00:00.000Z")).toBe(
      "deploy-friday-2026-11-29.zip",
    );
    expect(threadExportFileName("  ", "2026-11-29T18:00:00.000Z")).toBe("thread-2026-11-29.zip");
    expect(threadExportFileName("", "2026-11-29T18:00:00.000Z")).toBe("thread-2026-11-29.zip");
    expect(threadExportFileName("--Caféine 東京 ١--", "2026-11-29T18:00:00.000Z")).toBe(
      "cafe-ine-東京-١-2026-11-29.zip",
    );
    expect(threadExportFileName(`--${"A".repeat(59)} / B--`, "2026-11-29T18:00:00.000Z")).toBe(
      `${"a".repeat(59)}--2026-11-29.zip`,
    );
  });

  it("writes notes, pins, messages and commands to Markdown and the timeline to JSON", async () => {
    const markdown = threadExportMarkdown(input());
    expect(markdown).toContain("# Deploy: Friday ✓");
    expect(markdown).toContain("## Notes\n\nRemember [[Release plan]].");
    expect(markdown).toContain("- **assistant:** Use the flag.");
    expect(markdown).toMatch(/## User · .*\n\nShip it\?/);
    expect(markdown).toContain("````sh\necho ```\n````");

    const zip = await JSZip.loadAsync(await buildThreadExportZip(input()));
    expect(Object.keys(zip.files).sort()).toEqual(["thread.json", "thread.md"]);
    const json = JSON.parse(await zip.file("thread.json")!.async("string"));
    expect(json).toMatchObject({ exportVersion: 1, project: "Alpha" });
    expect(json.transcript.updatedAt).toBe("2026-11-29T17:30:00.000Z");
    expect(json.transcript.items).toHaveLength(2);
    expect(await zip.file("thread.md")!.async("string")).toBe(markdown);
  });
});

describe("runThreadExport", () => {
  const steps = (overrides: Partial<Parameters<typeof runThreadExport<string>>[0]> = {}) => {
    const { transcript, notes, environmentId } = input();
    return {
      environmentId,
      loadTranscript: async () => AsyncResult.success(transcript),
      readNotes: async () => AsyncResult.success(notes!),
      projectName: () => "Alpha",
      exportedAt: () => "2026-11-29T18:00:00.000Z",
      deliver: async (fileName: string, bytes: Uint8Array<ArrayBuffer>) =>
        `${fileName}:${bytes.byteLength > 0}`,
      ...overrides,
    };
  };

  it("delivers the ZIP with notes, or without them where the environment keeps none", async () => {
    expect(await runThreadExport(steps())).toEqual({
      _tag: "Exported",
      value: "deploy-friday-2026-11-29.zip:true",
    });
    let delivered: Uint8Array<ArrayBuffer> | null = null;
    await runThreadExport(
      steps({
        readNotes: null,
        deliver: async (_fileName, bytes) => {
          delivered = bytes;
          return "";
        },
      }),
    );
    const json = JSON.parse(
      await (await JSZip.loadAsync(delivered!)).file("thread.json")!.async("string"),
    );
    expect(json.notes).toBeNull();
  });

  it("settles with the failed step when a read fails or the archive or delivery throws", async () => {
    const notesError = new Error("notes unavailable");
    const notesFailed = await runThreadExport(
      steps({ readNotes: async () => AsyncResult.failure(Cause.fail(notesError)) }),
    );
    expect(notesFailed).toEqual({ _tag: "Failed", step: "notes", error: notesError });

    const transcriptFailed = await runThreadExport(
      steps({ loadTranscript: async () => AsyncResult.failure(Cause.fail("too large")) }),
    );
    expect(transcriptFailed).toMatchObject({ _tag: "Failed", step: "transcript" });

    const { transcript } = input();
    const archiveFailed = await runThreadExport(
      steps({
        loadTranscript: async () =>
          AsyncResult.success({ ...transcript, updatedAt: "not a time" as never }),
      }),
    );
    expect(archiveFailed).toMatchObject({ _tag: "Failed", step: "archive" });

    const deliverError = new Error("blocked");
    const deliverFailed = await runThreadExport(
      steps({
        deliver: async () => {
          throw deliverError;
        },
      }),
    );
    expect(deliverFailed).toEqual({ _tag: "Failed", step: "deliver", error: deliverError });
  });
});
