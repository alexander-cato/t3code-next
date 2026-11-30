import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock("./attachmentDownload", () => ({ downloadAttachmentForPreview: mocks.download }));

import { acquireAssetFile, downloadPinnedAssetFile } from "./pinnedAssetFile";

const origin = `https://${"a".repeat(48)}.t3-connect.invalid`;
const url = `${origin}/api/assets/signed-one/photo%20test.png`;
const otherOrigin = `https://${"b".repeat(48)}.t3-connect.invalid`;

beforeEach(() => {
  mocks.download.mockReset();
});

describe("pinned asset file leases", () => {
  it("keeps ordinary sources on their original URI", async () => {
    const source = "https://normal.example/photo.png";
    const lease = await acquireAssetFile(source, new AbortController().signal);
    expect(lease?.uri).toBe(source);
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("shares only the same signed URL and releases its file after the last reader", async () => {
    const nativeCopy = { uri: "file:///cache/photo.png", dispose: vi.fn() };
    mocks.download.mockResolvedValue(nativeCopy);
    const signal = new AbortController().signal;
    const [first, second] = await Promise.all([
      acquireAssetFile(url + "#detail", signal),
      acquireAssetFile(url, signal),
    ]);
    expect(first?.uri).toBe(nativeCopy.uri + "#detail");
    expect(second?.uri).toBe(nativeCopy.uri);
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith({
      url,
      signal: expect.any(AbortSignal),
      attachment: { name: "photo test.png", mimeType: "application/octet-stream" },
    });
    first?.dispose();
    expect(nativeCopy.dispose).not.toHaveBeenCalled();
    second?.dispose();
    await Promise.resolve();
    expect(nativeCopy.dispose).toHaveBeenCalledOnce();
  });

  it("does not reuse a copy across enrollments or a newly signed address", async () => {
    mocks.download.mockImplementation(async ({ url }: { url: string }) => ({
      uri: new URL(url).hostname,
      dispose: vi.fn(),
    }));
    const signal = new AbortController().signal;
    const urls = [url, url.replace(origin, otherOrigin), url.replace("signed-one", "signed-two")];
    const leases = await Promise.all(urls.map((address) => acquireAssetFile(address, signal)));
    try {
      expect(mocks.download.mock.calls.map(([input]) => input.url)).toEqual(urls);
    } finally {
      for (const lease of leases) lease?.dispose();
    }
  });

  it("cancels the in-flight transport only when the final reader leaves", async () => {
    const one = new AbortController();
    const two = new AbortController();
    const canceled = vi.fn();
    const started = Promise.withResolvers<void>();
    mocks.download.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<null>((resolve) => {
          started.resolve();
          signal.addEventListener(
            "abort",
            () => {
              canceled();
              resolve(null);
            },
            { once: true },
          );
        }),
    );
    const a = acquireAssetFile(url, one.signal);
    const b = acquireAssetFile(url, two.signal);
    await started.promise;
    one.abort();
    expect(canceled).not.toHaveBeenCalled();
    two.abort();
    expect(await Promise.all([a, b])).toEqual([null, null]);
    expect(canceled).toHaveBeenCalledOnce();
  });

  it("refuses to load a pinned origin's non-asset path", async () => {
    await expect(
      downloadPinnedAssetFile(new URL(origin + "/api/auth/session"), new AbortController().signal),
    ).rejects.toThrow("enrolled HTTPS asset");
    expect(mocks.download).not.toHaveBeenCalled();
  });
});
