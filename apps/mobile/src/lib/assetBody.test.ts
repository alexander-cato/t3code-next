import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AssetFileLease } from "./pinnedAssetFile";
import { readBoundedAssetBytes, withAssetBody } from "./assetBody";

const url = `https://${"a".repeat(48)}.t3-connect.invalid/api/assets/signed/archive.zip`;
const signal = new AbortController().signal;

const sources = {
  fetch: vi.fn<(uri: string, init: object) => Promise<Response>>(),
  download: vi.fn<(...args: unknown[]) => Promise<AssetFileLease | null>>(),
  openFile: async () => ({
    readableStream: () =>
      new ReadableStream({
        start(stream) {
          stream.enqueue(new Uint8Array([1, 2]));
          stream.enqueue(new Uint8Array([3, 4]));
          stream.close();
        },
      }),
    text: async () => "\u0001\u0002\u0003\u0004",
  }),
};

beforeEach(() => vi.resetAllMocks());

describe("asset reader", () => {
  it("streams a bounded pinned prefix through an owned file and disposes it", async () => {
    const dispose = vi.fn();
    sources.download.mockResolvedValue({ uri: "file:///cache/archive.zip", dispose });
    const received = vi.fn();
    const bytes = await withAssetBody(
      url,
      {
        signal,
        pinnedPrefixBytes: 5,
        headers: { "Cache-Control": "no-cache" },
      },
      (response) => readBoundedAssetBytes(response.body, 4, signal, received),
      sources,
    );
    expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(received.mock.calls.flat()).toEqual([2, 4]);
    expect(sources.download).toHaveBeenCalledExactlyOnceWith(
      new URL(url),
      signal,
      { Range: "bytes=0-4", "Cache-Control": "no-cache" },
      5,
    );
    expect(sources.fetch).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("refuses an oversized stream and disposes its file", async () => {
    const dispose = vi.fn();
    sources.download.mockResolvedValue({ uri: "file:///cache/archive.zip", dispose });
    const result = await withAssetBody(
      url,
      { signal, pinnedPrefixBytes: 4 },
      (response) => readBoundedAssetBytes(response.body, 3, signal),
      sources,
    );
    expect(result).toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("enforces the native limit for empty files that do not send a range", async () => {
    const dispose = vi.fn();
    sources.download.mockResolvedValue({ uri: "file:///cache/empty.txt", dispose });
    await withAssetBody(
      url,
      { signal, pinnedPrefixBytes: 5, pinnedRange: false },
      async () => undefined,
      sources,
    );
    expect(sources.download).toHaveBeenCalledExactlyOnceWith(new URL(url), signal, undefined, 5);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("keeps normal streaming requests on Expo fetch", async () => {
    sources.fetch.mockResolvedValue(new Response("normal"));
    const address = "https://ordinary.example/archive.zip";
    expect(
      await withAssetBody(
        address,
        { signal, pinnedPrefixBytes: 5 },
        (response) => response.text(),
        sources,
      ),
    ).toBe("normal");
    expect(sources.fetch).toHaveBeenCalledExactlyOnceWith(address, { signal });
    expect(sources.download).not.toHaveBeenCalled();
  });
});
