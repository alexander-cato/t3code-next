import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  files: new Map<string, Uint8Array>(),
  deleted: vi.fn(),
  write: vi.fn<(uri: string, bytes: Uint8Array) => Promise<void>>(),
  download: vi.fn(),
  pinnedTransfer: vi.fn(),
  isPinnedTlsPreviewUnavailable: vi.fn(),
  copy: vi.fn(),
  share: vi.fn(),
  shareFromSource: vi.fn(),
  available: vi.fn(),
  open: vi.fn(),
  uuid: vi.fn(),
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get name(): string {
      return this.uri.split("/").at(-1)!;
    }

    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }

    create(): void {
      mocks.directories.add(this.uri);
    }

    list(): Directory[] {
      const prefix = `${this.uri}/`;
      return [...mocks.directories]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/"))
        .map((uri) => new Directory(uri));
    }

    delete(): void {
      mocks.deleted(this.uri);
      mocks.directories.delete(this.uri);
      for (const uri of mocks.files.keys()) {
        if (uri.startsWith(`${this.uri}/`)) mocks.files.delete(uri);
      }
    }
  }

  class File {
    static downloadFileAsync = mocks.download;
    readonly uri: string;

    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${encodeURIComponent(name!)}`;
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }

    write(bytes: Uint8Array): Promise<void> {
      return mocks.write(this.uri, bytes);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));

vi.mock("../native/pinnedTls", () => ({
  transferPinnedTlsFile: mocks.pinnedTransfer,
  isPinnedTlsPreviewUnavailable: mocks.isPinnedTlsPreviewUnavailable,
}));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: mocks.available,
  shareAsync: mocks.share,
}));

vi.mock("./uuid", () => ({ uuidv4: mocks.uuid }));
vi.mock("./shareFileFromSource", () => ({ shareFileFromSource: mocks.shareFromSource }));

import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
  shareLocalAttachment,
  shareGeneratedAttachment,
  writeGeneratedAttachmentFile,
} from "./attachmentDownload";
import { isForegroundHandoffActive } from "./foreground-handoff";

const NOW = 1_787_990_400_000;
const input = {
  url: "https://chosen-environment.example/api/assets/signed-token/report.pdf",
  attachment: { name: "report.pdf", mimeType: "application/pdf" },
};

beforeEach(() => {
  mocks.open.mockReset();
  mocks.open.mockResolvedValue(undefined);
  mocks.directories.clear();
  mocks.files.clear();
  mocks.deleted.mockReset();
  mocks.write.mockReset().mockImplementation(async (uri, bytes) => {
    mocks.files.set(uri, bytes.slice());
  });
  mocks.download.mockReset();
  mocks.pinnedTransfer.mockReset().mockResolvedValue(200);
  mocks.isPinnedTlsPreviewUnavailable.mockReset().mockReturnValue(false);
  mocks.copy.mockReset();
  mocks.share.mockReset();
  mocks.shareFromSource.mockReset();
  mocks.available.mockReset();
  mocks.uuid.mockReset();
  mocks.download.mockImplementation(async (_url: string, file: { uri: string }) => file);
  mocks.copy.mockResolvedValue(undefined);
  mocks.share.mockResolvedValue(undefined);
  mocks.shareFromSource.mockResolvedValue(undefined);
  mocks.available.mockResolvedValue(true);
  let sequence = 0;
  mocks.uuid.mockImplementation(
    () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  );
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(isForegroundHandoffActive()).toBe(false);
});

describe("generated attachment files", () => {
  const generated = {
    bytes: Uint8Array.of(0x50, 0x4b, 3, 4),
    attachment: { name: "Thread export.zip", mimeType: "application/zip" },
  };

  it.each([false, true])(
    "waits for native write to create the file before sharing or cleaning up (canceled: %s)",
    async (cancel) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const writing = Promise.withResolvers<string>();
      const written = Promise.withResolvers<void>();
      mocks.write.mockImplementation(async (uri, bytes) => {
        writing.resolve(uri);
        await written.promise;
        mocks.files.set(uri, bytes.slice());
      });
      mocks.share.mockImplementation(async (uri: string) => {
        if (!mocks.files.has(uri)) throw new Error("File does not exist");
        expect(mocks.files.get(uri)).toEqual(generated.bytes);
      });

      const controller = new AbortController();
      const share = shareGeneratedAttachment({ ...generated, signal: controller.signal });
      const result = share.catch((cause: unknown) => cause);
      const uri = await writing.promise;
      try {
        if (cancel) controller.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.files.has(uri)).toBe(false);
        expect(mocks.share).not.toHaveBeenCalled();
        expect(mocks.deleted).not.toHaveBeenCalled();
      } finally {
        written.resolve();
        await result;
      }
      expect(await result).toBe(!cancel);
      expect(mocks.share).toHaveBeenCalledTimes(cancel ? 0 : 1);
      expect(mocks.deleted).toHaveBeenCalledTimes(cancel ? 1 : 0);
      expect(mocks.files.has(uri)).toBe(!cancel);
    },
  );

  it.each(["share", "preview"] as const)(
    "disposes the generated %s after a rejected write",
    async (mode) => {
      const error = new Error("Native file write failed");
      const write = Promise.reject(error);
      void write.catch(() => undefined);
      mocks.write.mockReturnValueOnce(write);
      const result =
        mode === "share"
          ? shareGeneratedAttachment({ ...generated, signal: new AbortController().signal })
          : writeGeneratedAttachmentFile(generated);

      await expect(result).rejects.toBe(error);
      expect(mocks.share).not.toHaveBeenCalled();
      expect(mocks.deleted).toHaveBeenCalledOnce();
    },
  );

  it("writes a new preview file and lets the caller dispose it", async () => {
    const preview = await writeGeneratedAttachmentFile(generated);
    expect(mocks.files.get(preview.uri)).toEqual(generated.bytes);
    preview.dispose();
    expect(mocks.files.has(preview.uri)).toBe(false);
  });
});

describe("downloadAndShareAttachment", () => {
  it("streams a pinned download into the local share file", async () => {
    const url = `https://${"a".repeat(48)}.t3-connect.invalid/api/assets/signed-token/report.pdf`;
    const { signal } = new AbortController();
    await downloadAndShareAttachment({ ...input, url, signal });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.pinnedTransfer).toHaveBeenCalledExactlyOnceWith({
      url,
      signal,
      uri: expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
    });
    expect(mocks.share).toHaveBeenCalledOnce();
  });
  it("downloads the chosen environment's signed URL and shares the local file", async () => {
    const controller = new AbortController();
    await downloadAndShareAttachment({ ...input, signal: controller.signal });

    expect(mocks.download).toHaveBeenCalledWith(
      input.url,
      expect.objectContaining({ uri: expect.stringMatching(/\/report\.pdf$/) }),
      { signal: controller.signal },
    );
    expect(mocks.share).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
      {
        mimeType: "application/pdf",
        dialogTitle: "report.pdf",
      },
    );
    expect(mocks.deleted).not.toHaveBeenCalled();
  });

  it.each([
    ["../../résumé.pdf", "application/pdf", "résumé.pdf"],
    ["Generated clip", "video/mp4", "Generated clip.mp4"],
  ])("uses a safe basename for %j (%s)", async (name, mimeType, expected) => {
    await downloadAndShareAttachment({
      ...input,
      attachment: { name, mimeType },
      signal: new AbortController().signal,
    });
    const file = mocks.download.mock.calls[0]![1] as { uri: string };
    expect(decodeURIComponent(file.uri.split("/").at(-1)!)).toBe(expected);
  });
});

describe("attachment preview files", () => {
  it("passes the byte limit to pinned previews and cleans up when the binary needs an update", async () => {
    const url = `https://${"a".repeat(48)}.t3-connect.invalid/api/assets/signed-token/report.pdf`;
    const signal = new AbortController().signal;
    const upgrade = new Error("Update the app to preview files from this environment.");
    mocks.pinnedTransfer.mockRejectedValueOnce(upgrade);
    mocks.isPinnedTlsPreviewUnavailable.mockReturnValueOnce(true);

    await expect(
      downloadAttachmentForPreview({ ...input, url, signal, maxDownloadBytes: 17 }),
    ).rejects.toBe(upgrade);
    expect(mocks.pinnedTransfer).toHaveBeenCalledExactlyOnceWith({
      url,
      signal,
      uri: expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
      maxDownloadBytes: 17,
    });
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.deleted).toHaveBeenCalledOnce();
  });
  it("downloads for playback without requiring a share sheet and removes the file on close", async () => {
    mocks.available.mockResolvedValue(false);
    const file = await downloadAttachmentForPreview({
      ...input,
      signal: new AbortController().signal,
    });
    expect(file?.uri.endsWith("/report.pdf")).toBe(true);
    expect(mocks.available).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
    file?.dispose();
    file?.dispose();
    expect(mocks.deleted).toHaveBeenCalledTimes(1);
  });

  it("copies a local original before sharing without downloading or deleting the source", async () => {
    const uri = "file:///documents/draft/report.pdf";
    await shareLocalAttachment({
      uri,
      attachment: input.attachment,
      signal: new AbortController().signal,
    });
    expect(mocks.copy).toHaveBeenCalledWith(
      uri,
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
    );
    expect(mocks.share).toHaveBeenCalledWith(mocks.copy.mock.calls[0]![1], expect.any(Object));
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
  });
});
