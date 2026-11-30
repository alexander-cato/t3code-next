import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), file: vi.fn(), download: vi.fn() }));
vi.mock("./pinnedAssetFile", () => ({ downloadPinnedAssetFile: mocks.download }));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => ({
  File: class {
    constructor(uri: string) {
      mocks.file(uri);
    }
    readableStream() {
      return new ReadableStream({
        start(stream) {
          stream.enqueue(new Uint8Array([1, 2]));
          stream.enqueue(new Uint8Array([3, 4]));
          stream.close();
        },
      });
    }
  },
}));

import { readBoundedAssetBytes, withAssetBody } from "./assetBody";

const url = `https://${"a".repeat(48)}.t3-connect.invalid/api/assets/signed/archive.zip`;
const signal = new AbortController().signal;

beforeEach(() => vi.resetAllMocks());

describe("asset reader", () => {
  it("streams a bounded pinned prefix through an owned file and disposes it", async () => {
    const dispose = vi.fn();
    mocks.download.mockResolvedValue({ uri: "file:///cache/archive.zip", dispose });
    const received = vi.fn();
    const bytes = await withAssetBody(
      url,
      {
        signal,
        pinnedPrefixBytes: 5,
        headers: { "Cache-Control": "no-cache" },
      },
      (response) => readBoundedAssetBytes(response.body, 4, signal, received),
    );
    expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(received.mock.calls.flat()).toEqual([2, 4]);
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(
      new URL(url),
      signal,
      { Range: "bytes=0-4", "Cache-Control": "no-cache" },
      5,
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("refuses an oversized stream and disposes its file", async () => {
    const dispose = vi.fn();
    mocks.download.mockResolvedValue({ uri: "file:///cache/archive.zip", dispose });
    const result = await withAssetBody(url, { signal, pinnedPrefixBytes: 4 }, (response) =>
      readBoundedAssetBytes(response.body, 3, signal),
    );
    expect(result).toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("enforces the native limit for empty files that do not send a range", async () => {
    const dispose = vi.fn();
    mocks.download.mockResolvedValue({ uri: "file:///cache/empty.txt", dispose });
    await withAssetBody(
      url,
      { signal, pinnedPrefixBytes: 5, pinnedRange: false },
      async () => undefined,
    );
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(new URL(url), signal, undefined, 5);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("keeps normal streaming requests on Expo fetch", async () => {
    mocks.fetch.mockResolvedValue(new Response("normal"));
    const address = "https://ordinary.example/archive.zip";
    expect(
      await withAssetBody(address, { signal, pinnedPrefixBytes: 5 }, (response) => response.text()),
    ).toBe("normal");
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(address, { signal });
    expect(mocks.download).not.toHaveBeenCalled();
  });
});
