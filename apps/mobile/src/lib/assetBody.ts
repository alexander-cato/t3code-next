import { type AssetFileLease, downloadPinnedAssetFile } from "./pinnedAssetFile";
import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";

interface AssetBody {
  readonly body: Response["body"];
  /** Absent for pinned downloads, which are read from a local copy. */
  readonly headers?: Response["headers"];
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}

interface AssetSources {
  readonly fetch: (
    uri: string,
    init: { readonly signal: AbortSignal; readonly headers?: Record<string, string> },
  ) => Promise<AssetBody>;
  readonly download: (
    ...args: [
      url: URL,
      signal: AbortSignal,
      headers: Record<string, string> | undefined,
      maxBytes: number | undefined,
    ]
  ) => Promise<AssetFileLease | null>;
  readonly openFile: (uri: string) => Promise<{
    readonly readableStream: () => ReadableStream<Uint8Array<ArrayBuffer>>;
    readonly text: () => Promise<string>;
  }>;
}

const deviceSources: AssetSources = {
  fetch: async (uri, init) => (await import("expo/fetch")).fetch(uri, init),
  download: (...args) => downloadPinnedAssetFile(...args),
  openFile: async (uri) => new (await import("expo-file-system")).File(uri),
};

export async function withAssetBody<A>(
  uri: string,
  options: {
    readonly signal: AbortSignal;
    readonly headers?: Record<string, string>;
    /** `Infinity` downloads the whole file. */
    readonly pinnedPrefixBytes: number;
    readonly pinnedRange?: false;
  },
  consume: (response: AssetBody) => Promise<A>,
  sources = deviceSources,
): Promise<A> {
  if (!isPinnedTlsAddress(uri)) {
    return consume(
      await sources.fetch(uri, {
        signal: options.signal,
        ...(options.headers ? { headers: options.headers } : {}),
      }),
    );
  }

  const url = new URL(uri);
  url.hash = "";
  const headers =
    options.pinnedRange === false || options.pinnedPrefixBytes === Infinity
      ? options.headers
      : { ...options.headers, Range: `bytes=0-${options.pinnedPrefixBytes - 1}` };
  const copy = await sources.download(
    url,
    options.signal,
    headers,
    options.pinnedPrefixBytes === Infinity ? undefined : options.pinnedPrefixBytes,
  );
  if (copy === null) throw new Error("Asset read cancelled.");
  const readerState: { stream: Response["body"] } = { stream: null };
  try {
    const local = await sources.openFile(copy.uri);
    if (options.signal.aborted) throw new Error("Asset read cancelled.");
    return await consume({
      get body() {
        return (readerState.stream ??= local.readableStream());
      },
      ok: true,
      status: 200,
      text: () => local.text(),
    });
  } finally {
    const { stream } = readerState;
    if (stream && !stream.locked) await stream.cancel().catch(() => undefined);
    copy.dispose();
  }
}

export async function readBoundedAssetBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
  onProgress?: (bytes: number) => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (body === null) throw new Error("Asset stream unavailable.");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return null;
      chunks.push(value);
      onProgress?.(size);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  signal.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
