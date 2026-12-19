import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";

export interface AssetFileLease {
  readonly uri: string;
  readonly dispose: () => void;
}

function assetFileName(url: URL) {
  const encoded = url.pathname.split("/").at(-1);
  if (!encoded) return "asset";
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

interface PreviewDownload {
  readonly url: string;
  readonly attachment: { readonly name: string; readonly mimeType: string };
  readonly signal: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly maxDownloadBytes?: number;
}

const downloadOnDevice = async (input: PreviewDownload): Promise<AssetFileLease | null> => {
  const { downloadAttachmentForPreview } = await import("./attachmentDownload");
  return downloadAttachmentForPreview(input);
};

export async function downloadPinnedAssetFile(
  url: URL,
  signal: AbortSignal,
  headers?: Record<string, string>,
  maxDownloadBytes?: number,
  download = downloadOnDevice,
) {
  if (
    !isPinnedTlsAddress(url.href) ||
    url.protocol !== "https:" ||
    !url.pathname.startsWith("/api/assets/")
  ) {
    throw new Error("Expected an enrolled HTTPS asset.");
  }
  return download({
    url: url.href,
    attachment: { name: assetFileName(url), mimeType: "application/octet-stream" },
    signal,
    ...(headers ? { headers } : {}),
    ...(maxDownloadBytes === undefined ? {} : { maxDownloadBytes }),
  });
}

interface SharedAssetFile {
  readonly promise: Promise<AssetFileLease | null>;
  readonly controller: AbortController;
  readers: number;
}

const files = new Map<string, SharedAssetFile>();

/** Reuse a copy while readers retain the exact signed URL. The last reader removes it. */
export async function acquireAssetFile(
  uri: string,
  signal: AbortSignal,
  download = downloadOnDevice,
): Promise<AssetFileLease | null> {
  if (signal.aborted) return null;
  if (!isPinnedTlsAddress(uri)) return { uri, dispose() {} };

  const url = new URL(uri);
  const fragment = url.hash;
  url.hash = "";
  const key = url.href;
  let entry = files.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = {
      controller,
      readers: 0,
      promise: downloadPinnedAssetFile(url, controller.signal, undefined, undefined, download),
    };
    files.set(key, entry);
  }
  entry.readers += 1;
  const shared = entry;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    if (--shared.readers > 0) return;
    files.delete(key);
    shared.controller.abort();
    void shared.promise.then(
      (file) => file?.dispose(),
      () => undefined,
    );
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    const file = await shared.promise;
    if (!disposed && file !== null) {
      signal.removeEventListener("abort", dispose);
      return { uri: file.uri + fragment, dispose };
    }
    dispose();
    return null;
  } catch (error) {
    dispose();
    if (signal.aborted) return null;
    throw error;
  }
}
