import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export type NotificationSoundCategory = ClientSettings["disabledNotificationSounds"][number];
export const NOTIFICATION_MODE_LABELS = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string | Msg>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

const customBuffers = new Map<NotificationSoundCategory, Promise<AudioBuffer | undefined>>();
const MAX_SOUND_BYTES = 5 * 1024 * 1024;
let soundChanges: BroadcastChannel | undefined;

function notificationSoundChanges() {
  if (!soundChanges && typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
    soundChanges = new BroadcastChannel("t3-notification-sounds");
    soundChanges.onmessage = ({ data }) => {
      if (data === "completion" || data === "input") customBuffers.delete(data);
    };
  }
  return soundChanges;
}

function soundStore<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("t3-notification-sounds", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("sounds");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction("sounds", mode);
      const request = operation(transaction.objectStore("sounds"));
      transaction.oncomplete = () => {
        database.close();
        resolve(request.result);
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

export async function setCustomNotificationSound(
  kind: NotificationSoundCategory,
  file: File | null,
) {
  if (file === null) {
    await soundStore("readwrite", (store) => store.delete(kind));
    customBuffers.delete(kind);
    notificationSoundChanges()?.postMessage(kind);
    return;
  }
  if (file.size > MAX_SOUND_BYTES) throw new Error("Notification sound exceeds 5 MiB.");
  unlockNotificationAudio();
  const decoded = await audioContext!.decodeAudioData(await file.arrayBuffer());
  await soundStore("readwrite", (store) => store.put(file, kind));
  customBuffers.set(kind, Promise.resolve(decoded));
  notificationSoundChanges()?.postMessage(kind);
}

function customNotificationBuffer(context: AudioContext, kind: NotificationSoundCategory) {
  if (typeof indexedDB === "undefined") return undefined;
  notificationSoundChanges();
  const cached = customBuffers.get(kind);
  if (cached) return cached;
  const pending = soundStore<Blob | undefined>("readonly", (store) => store.get(kind))
    .then(async (file) => (file ? context.decodeAudioData(await file.arrayBuffer()) : undefined))
    .catch(() => undefined);
  customBuffers.set(kind, pending);
  return pending;
}

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  // Firefox's dom.webaudio.enabled=false removes AudioContext.
  if (typeof AudioContext === "undefined") return;
  const firstUnlock = audioContext === undefined;
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
  if (!firstUnlock) return;
  // Fetch and decode during interaction so the first alert is ready when the thread finishes.
  for (const url of [completionUrl, inputUrl]) {
    void loadNotificationBuffer(audioContext, url).catch(() => undefined);
  }
}

export async function playNotificationSound(
  kind: NotificationSoundCategory,
  shouldPlay: () => boolean,
  volume = 100,
) {
  if (!audioContext || audioContext.state !== "running" || volume <= 0) return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    const custom = customNotificationBuffer(context, kind);
    const decoded = (custom && (await custom)) ?? (await loadNotificationBuffer(context, url));
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    if (volume === 100) {
      source.connect(context.destination);
    } else {
      const gain = context.createGain();
      gain.gain.value = volume / 100;
      source.connect(gain).connect(context.destination);
    }
    source.start();
    playingUntil.set(url, context.currentTime + decoded.duration);
  } catch {
    // A failed load is retried on the next alert.
  }
}
