import type { VideoThumbnail } from "expo-video";

import type { AttachmentPreviewFile } from "./attachmentDownload";
import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";
import { acquireAssetFile } from "./pinnedAssetFile";

const thumbnails = new Map<string, VideoThumbnail>();
const MAX_CACHED_THUMBNAILS = 32;
const MAX_THUMBNAIL_EDGE = 480;
let pending: Promise<unknown> = Promise.resolve();

export function videoThumbnailCacheKey(key: string, uri: string | null) {
  if (!uri || !isPinnedTlsAddress(uri)) return key;
  try {
    return JSON.stringify([new URL(uri).origin, key]);
  } catch {
    return JSON.stringify([uri, key]);
  }
}

export function cachedVideoThumbnail(key: string): VideoThumbnail | null {
  return thumbnails.get(key) ?? null;
}

async function extractFrame(uri: string) {
  const { createVideoPlayer } = await import("expo-video");
  const player = createVideoPlayer(null);
  let disposed = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let attachedSubscription: { remove(): void } | undefined;
  let loadedSubscription: { remove(): void } | undefined;
  try {
    // Never play or change audio settings: thumbnails must leave the shared audio session alone.
    player.bufferOptions = { preferredForwardBufferDuration: 1 };
    const timedOut = new Promise<null>((resolve) => {
      timeout = setTimeout(() => resolve(null), 15_000);
    });
    // iOS resolves replaceAsync before the main thread attaches the item, and until then
    // generateThumbnailsAsync finds no asset and returns no frames.
    const attached = new Promise<void>((resolve) => {
      attachedSubscription = player.addListener("sourceChange", ({ source }) => {
        if (source) resolve();
      });
    });
    // Android enlarges a small frame up to the limits, so there the limit is the video's own size.
    const maxEdge =
      process.env.EXPO_OS === "android"
        ? new Promise<number>((resolve) => {
            loadedSubscription = player.addListener("sourceLoad", ({ availableVideoTracks }) => {
              const size = availableVideoTracks[0]?.size;
              const edge = size ? Math.max(size.width, size.height) : 0;
              resolve(edge > 0 ? Math.min(edge, MAX_THUMBNAIL_EDGE) : MAX_THUMBNAIL_EDGE);
            });
            setTimeout(resolve, 2_000, MAX_THUMBNAIL_EDGE);
          })
        : MAX_THUMBNAIL_EDGE;
    const frame = (async () => {
      await player.replaceAsync({ uri, contentType: "progressive" });
      await attached;
      const edge = await maxEdge;
      if (disposed) return null;
      const [thumbnail] = await player.generateThumbnailsAsync([0], {
        maxWidth: edge,
        maxHeight: edge,
      });
      return thumbnail ?? null;
    })();
    return await Promise.race([frame, timedOut]);
  } finally {
    disposed = true;
    clearTimeout(timeout);
    attachedSubscription?.remove();
    loadedSubscription?.remove();
    player.release();
  }
}

export function loadVideoThumbnail(
  key: string,
  resolveSource: (
    signal: AbortSignal,
  ) => Promise<Pick<AttachmentPreviewFile, "uri" | "dispose"> | null>,
  signal: AbortSignal,
): Promise<VideoThumbnail | null> {
  if (signal.aborted) return Promise.resolve(null);
  const cached = cachedVideoThumbnail(key);
  if (cached) return Promise.resolve(cached);
  const load = pending
    .then(async () => {
      if (signal.aborted) return null;
      const cached = cachedVideoThumbnail(key);
      if (cached) return cached;

      const source = await resolveSource(signal);
      if (!source) return null;
      try {
        if (signal.aborted) return null;
        // A started extraction finishes even if its reader leaves: its requests are already in
        // flight, and a re-signed URL for the same video replaces the reader, not the frame.
        const asset = await acquireAssetFile(source.uri, signal);
        if (asset === null) return null;
        const thumbnail = await extractFrame(asset.uri).finally(asset.dispose);
        if (!thumbnail) return null;
        thumbnails.set(key, thumbnail);
        if (thumbnails.size > MAX_CACHED_THUMBNAILS) {
          thumbnails.delete(thumbnails.keys().next().value!);
        }
        return thumbnail;
      } finally {
        source.dispose();
      }
    })
    .catch(() => null);
  pending = load;
  return load;
}
