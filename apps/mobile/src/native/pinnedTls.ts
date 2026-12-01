import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { ConnectionBlockedError, type ConnectionTarget } from "@t3tools/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";
import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { msg } from "gt-react-native";

import {
  CONNECTION_CATALOG_RECOVERY_KEY,
  type DurableConnectionTargets,
} from "../connection/catalog-store";
import { m } from "../i18n/messages";
import { Connection, Sockets, type NativeModule } from "./nativeWebSocketConnection";
import { isPinnedTlsAddress, pinnedTlsAddress, pinnedTlsId } from "./pinnedTlsAddress";

export { pinnedTlsAddress };

interface Enrollment {
  readonly origin: string;
  readonly environmentCertificatePem: string;
  readonly clientIdentityBase64: string;
  readonly clientIdentityPassword: string;
}

interface NativeTransport extends NativeModule {
  isSupported?(): boolean;
  activate(
    id: string,
    origin: string,
    certificate: string,
    identity: string,
    password: string,
  ): Promise<void>;
  forget(id: string): void;
  reserveRequest(id: string): number;
  reserveBoundedRequest?(id: string, maxBytes: number): number;
  cancelRequest(requestId: number): void;
  addListener: NativeModule["addListener"] &
    ((
      event: "uploadProgress",
      listener: (event: { id: number; bytesSent: number; totalBytes: number }) => void,
    ) => { remove(): void });
  request(
    requestId: number,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: Uint8Array | null,
    fileUri: string | null,
    maxUploadBytes: number,
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
}

const native = requireOptionalNativeModule<NativeTransport>("T3PinnedTls");
export const pinnedTlsAvailable =
  native != null && typeof native.reserveRequest === "function" && (native.isSupported?.() ?? true);
const storageOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const storageKey = (id: string) => `t3code.pinned-tls.${id}`;
const active = new Map<string, Promise<void>>();
const enrollmentWrites = new Map<string, Promise<unknown>>();
const transientEnrollments = new Map<string, symbol>();

function serializeEnrollment<A>(id: string, run: () => Promise<A>): Promise<A> {
  const task = (enrollmentWrites.get(id) ?? Promise.resolve()).catch(() => undefined).then(run);
  enrollmentWrites.set(id, task);
  return task.finally(() => {
    if (enrollmentWrites.get(id) === task) enrollmentWrites.delete(id);
  });
}
const enrollmentIndexKey = "t3code.pinned-tls-index";
type EnrollmentIndexEntry = ClientCapabilities.PinnedTlsEnrollment & {
  readonly pending?: true;
  readonly catalogRecoveryId?: string;
};
type EnrollmentIndex = ReadonlyArray<EnrollmentIndexEntry>;
let enrollmentIndex: Promise<EnrollmentIndex> | undefined;
let indexWrites = Promise.resolve();

function readEnrollmentIndex(): Promise<EnrollmentIndex> {
  return (enrollmentIndex ??= SecureStore.getItemAsync(enrollmentIndexKey, storageOptions)
    .then((stored): EnrollmentIndex => (stored === null ? [] : JSON.parse(stored)))
    .catch((cause) => {
      enrollmentIndex = undefined;
      throw cause;
    }));
}

function updateEnrollmentIndex(update: (entries: EnrollmentIndex) => EnrollmentIndex) {
  const writing = indexWrites.then(async () => {
    const previous = await readEnrollmentIndex();
    const next = update(previous);
    if (next === previous) return;
    await SecureStore.setItemAsync(enrollmentIndexKey, JSON.stringify(next), storageOptions);
    enrollmentIndex = Promise.resolve(next);
  });
  indexWrites = writing.catch(() => undefined);
  return writing;
}

export const pinnedTlsEnrollmentsLayer = Layer.succeed(
  ClientCapabilities.PinnedTlsEnrollments,
  Effect.tryPromise({
    try: readEnrollmentIndex,
    catch: () =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: msg("Could not read this device’s pinned TLS enrollments."),
      }),
  }),
);

export async function pinnedTlsEnrollmentId(environmentId: string): Promise<string> {
  return (await digestStringAsync(CryptoDigestAlgorithm.SHA256, environmentId)).slice(0, 48);
}

function requireTransport() {
  if (!pinnedTlsAvailable || native == null)
    throw new Error("This build does not support pinned TLS environments.");
  return native;
}

function load(id: string): Promise<void> {
  const loaded = active.get(id);
  if (loaded) return loaded;
  const transport = requireTransport();
  const opening = (async () => {
    const stored = await SecureStore.getItemAsync(storageKey(id), storageOptions);
    if (stored === null) throw new Error("Enroll this device before connecting.");
    const enrollment: Enrollment = JSON.parse(stored);
    await transport.activate(
      id,
      enrollment.origin,
      enrollment.environmentCertificatePem,
      enrollment.clientIdentityBase64,
      enrollment.clientIdentityPassword,
    );
  })();
  active.set(id, opening);
  void opening.catch(() => {
    if (active.get(id) === opening) active.delete(id);
  });
  return opening;
}

export function hasPinnedTlsRoute(
  targets: ReadonlyArray<ConnectionTarget>,
  environmentId: string,
  origin: string,
): boolean {
  return targets.some(
    (target) =>
      target._tag === "BearerConnectionTarget" &&
      target.environmentId === environmentId &&
      target.connectionId === `bearer:${environmentId}:${origin}`,
  );
}

function promoteEnrollment(environmentId: string) {
  return updateEnrollmentIndex((entries) =>
    entries.map((entry) => {
      if (entry.environmentId !== environmentId || !entry.pending) return entry;
      const { pending: _pending, catalogRecoveryId: _recoveryId, ...saved } = entry;
      return saved;
    }),
  );
}

export async function reconcilePendingPinnedTlsEnrollments(
  readTargets: () => Promise<DurableConnectionTargets>,
) {
  const pending = (await readEnrollmentIndex()).filter((entry) => entry.pending);
  if (pending.length === 0) return;
  const { targets, recoveryId } = await readTargets();
  let failed = false;
  for (const { environmentId, origin, catalogRecoveryId } of pending) {
    try {
      const id = pinnedTlsId(new URL(origin));
      if (!id) throw new Error("Malformed pending pinned TLS enrollment.");
      await serializeEnrollment(id, async () => {
        if (active.has(id)) return;
        if (hasPinnedTlsRoute(targets, environmentId, origin))
          await promoteEnrollment(environmentId);
        else if ((catalogRecoveryId ?? null) === recoveryId)
          await removeEnrollment(environmentId, id);
      });
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("Could not reconcile all pending pinned TLS enrollments.");
}

async function saveEnrollment(environmentId: string, id: string, enrollment: Enrollment) {
  const stored = await SecureStore.getItemAsync(storageKey(id), storageOptions);
  const encoded = JSON.stringify(enrollment);
  if (stored !== null) {
    if (stored !== encoded) {
      throw new Error("Remove the current enrollment before importing another identity.");
    }
    await load(id);
    return false;
  }

  const catalogRecoveryId = await SecureStore.getItemAsync(CONNECTION_CATALOG_RECOVERY_KEY);
  const transport = requireTransport();
  await transport.activate(
    id,
    enrollment.origin,
    enrollment.environmentCertificatePem,
    enrollment.clientIdentityBase64,
    enrollment.clientIdentityPassword,
  );
  active.set(id, Promise.resolve());
  try {
    // Record the pending identity before any private material is written to disk.
    await updateEnrollmentIndex((entries) => [
      ...entries.filter((entry) => entry.environmentId !== environmentId),
      {
        environmentId,
        origin: new URL(pinnedTlsAddress(id)).origin,
        carrierOrigin: enrollment.origin,
        pending: true,
        ...(catalogRecoveryId === null ? {} : { catalogRecoveryId }),
      },
    ]);
    await SecureStore.setItemAsync(storageKey(id), encoded, storageOptions);
  } catch (error) {
    await removeEnrollment(environmentId, id);
    throw error;
  }
  return true;
}

export function savePinnedTlsEnrollment(
  environmentId: string,
  id: string,
  enrollment: Enrollment,
  hasSavedRoute?: () => Promise<boolean>,
): Promise<{ commit(): Promise<void>; rollback(): Promise<void> } | undefined> {
  return serializeEnrollment(id, async () => {
    // A crash can leave the identity written before its route reaches the catalog.
    if (
      !active.has(id) &&
      hasSavedRoute !== undefined &&
      (await SecureStore.getItemAsync(storageKey(id), storageOptions)) !== null &&
      !(await hasSavedRoute()) &&
      (await SecureStore.getItemAsync(CONNECTION_CATALOG_RECOVERY_KEY)) ===
        ((await readEnrollmentIndex()).find((entry) => entry.environmentId === environmentId)
          ?.catalogRecoveryId ?? null)
    ) {
      await removeEnrollment(environmentId, id);
    }
    if (!(await saveEnrollment(environmentId, id, enrollment))) {
      transientEnrollments.delete(id);
      return undefined;
    }
    const owner = Symbol();
    transientEnrollments.set(id, owner);
    return {
      commit: () =>
        serializeEnrollment(id, async () => {
          if (transientEnrollments.get(id) === owner) transientEnrollments.delete(id);
          await promoteEnrollment(environmentId);
        }),
      rollback: () =>
        serializeEnrollment(id, async () => {
          if (transientEnrollments.get(id) === owner) await removeEnrollment(environmentId, id);
        }),
    };
  });
}

export async function forgetPinnedTlsEnvironment(environmentId: string) {
  const id = await pinnedTlsEnrollmentId(environmentId);
  return serializeEnrollment(id, () => removeEnrollment(environmentId, id));
}

async function removeEnrollment(environmentId: string, id: string) {
  await forgetPinnedTlsEnrollment(id);
  transientEnrollments.delete(id);
  await updateEnrollmentIndex((entries) =>
    entries.some((entry) => entry.environmentId === environmentId)
      ? entries.filter((entry) => entry.environmentId !== environmentId)
      : entries,
  );
}

export async function forgetPinnedTlsEnrollment(id: string) {
  await active.get(id)?.catch(() => undefined);
  native?.forget(id);
  active.delete(id);
  await SecureStore.deleteItemAsync(storageKey(id), storageOptions);
}

function checkAbort(signal: AbortSignal | null | undefined) {
  if (signal?.aborted) throw signal.reason ?? new Error("Pinned TLS request aborted.");
}

export const pinnedTlsFetch: typeof globalThis.fetch = async (input, init) => {
  const address = typeof input === "string" || input instanceof URL ? input : input.url;
  let url: URL;
  try {
    url = new URL(address);
  } catch (error) {
    if (isPinnedTlsAddress(String(address))) throw error;
    return fetch(input, init);
  }
  const id = pinnedTlsId(url);
  if (id === undefined) return fetch(input, init);
  const request = new Request(input, init);
  const signal = init?.signal ?? request.signal;
  checkAbort(signal);
  await load(id);
  checkAbort(signal);
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? null
      : new Uint8Array(await request.arrayBuffer());
  checkAbort(signal);
  const result = await executePinnedRequest(
    id,
    url.pathname + url.search,
    request.method,
    Object.fromEntries(request.headers.entries()),
    body,
    signal,
  );
  checkAbort(signal);
  return new Response(
    request.method === "HEAD" || [204, 205, 304].includes(result.status)
      ? null
      : new Uint8Array(result.body).buffer,
    { status: result.status, headers: result.headers },
  );
};

async function executePinnedRequest(
  id: string,
  path: string,
  method: string,
  headers: Record<string, string>,
  body: Uint8Array | null,
  signal: AbortSignal | null | undefined,
  file?: {
    readonly uri?: string | undefined;
    readonly maxDownloadBytes?: number | undefined;
    readonly maxUploadBytes?: number;
    readonly onProgress?: (fraction: number) => void;
  },
) {
  checkAbort(signal);
  const transport = requireTransport();
  const maxBytes = file?.maxDownloadBytes;
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes >= 2 ** 31)
  ) {
    throw new Error("Invalid pinned TLS download limit.");
  }
  const requestId =
    maxBytes === undefined
      ? transport.reserveRequest(id)
      : transport.reserveBoundedRequest?.(id, maxBytes);
  if (requestId === undefined)
    throw new PinnedTlsPreviewUnavailable({
      message: m(msg("Update the app to preview files from this environment.")),
    });
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    transport.cancelRequest(requestId);
  };
  let subscription: { remove(): void } | undefined;
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    if (file?.onProgress) {
      subscription = transport.addListener("uploadProgress", (event) => {
        if (event.id !== requestId || signal?.aborted) return;
        const total = Number(event.totalBytes);
        if (total > 0) file.onProgress?.(Number(event.bytesSent) / total);
      });
    }
    checkAbort(signal);
    return await transport.request(
      requestId,
      path,
      method,
      headers,
      body,
      file?.uri ?? null,
      file?.maxUploadBytes ?? 0,
    );
  } finally {
    signal?.removeEventListener("abort", cancel);
    subscription?.remove();
    cancel();
  }
}

class PinnedTlsPreviewUnavailable extends Schema.TaggedError<
  PinnedTlsPreviewUnavailable,
  { readonly brand: unique symbol }
>()("PinnedTlsPreviewUnavailable", { message: Schema.String }) {}

export const isPinnedTlsPreviewUnavailable = Schema.is(PinnedTlsPreviewUnavailable);

export async function probePinnedTlsAsset(
  address: string,
  options: { readonly headers: Record<string, string>; readonly signal: AbortSignal },
): Promise<Pick<Response, "ok" | "headers" | "body">> {
  const url = new URL(address);
  const id = pinnedTlsId(url);
  if (id === undefined || !url.pathname.startsWith("/api/assets/"))
    throw new Error("Expected an enrolled HTTPS asset.");
  checkAbort(options.signal);
  await load(id);
  const result = await executePinnedRequest(
    id,
    url.pathname + url.search,
    "GET",
    options.headers,
    null,
    options.signal,
    { maxDownloadBytes: 1 },
  );
  checkAbort(options.signal);
  return {
    ok: result.status >= 200 && result.status < 300,
    headers: new Headers(result.headers),
    body: null,
  };
}

export async function transferPinnedTlsFile(input: {
  readonly url: string;
  readonly uri: string;
  readonly signal: AbortSignal;
  readonly downloadHeaders?: Record<string, string>;
  readonly maxDownloadBytes?: number | undefined;
  readonly upload?: {
    readonly contentType: string;
    readonly maxBytes: number;
    readonly onProgress?: ((fraction: number) => void) | undefined;
  };
}): Promise<number> {
  const url = new URL(input.url);
  const id = pinnedTlsId(url);
  if (id === undefined) throw new Error("Expected a pinned TLS environment address.");
  checkAbort(input.signal);
  await load(id);
  const result = await executePinnedRequest(
    id,
    url.pathname + url.search,
    input.upload ? "POST" : "GET",
    input.upload ? { "content-type": input.upload.contentType } : (input.downloadHeaders ?? {}),
    null,
    input.signal,
    {
      uri: input.uri,
      maxDownloadBytes: input.maxDownloadBytes,
      maxUploadBytes: input.upload?.maxBytes ?? 0,
      ...(input.upload?.onProgress ? { onProgress: input.upload.onProgress } : {}),
    },
  );
  checkAbort(input.signal);
  return result.status;
}

export function withPinnedTlsSockets(fallback: Layer.Layer<Socket.WebSocketConstructor>) {
  if (!pinnedTlsAvailable || native == null)
    return fallback.pipe(
      Layer.flatMap((context) => {
        const connect = Context.get(context, Socket.WebSocketConstructor);
        return Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
          if (pinnedTlsId(new URL(url)) !== undefined) requireTransport();
          return connect(url, options);
        });
      }),
    );
  const transport = native;
  return fallback.pipe(
    Layer.flatMap((context) =>
      Layer.effect(
        Socket.WebSocketConstructor,
        Effect.map(
          Effect.acquireRelease(
            Effect.sync(() => new Sockets(transport)),
            (sockets) => Effect.sync(() => sockets.dispose()),
          ),
          (sockets) => {
            const connect = Context.get(context, Socket.WebSocketConstructor);
            return (url, options) => {
              const parsed = new URL(url);
              const id = pinnedTlsId(parsed);
              if (id === undefined) return connect(url, options);
              if (!active.has(id)) throw new Error("Enroll this device before connecting.");
              if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
                throw new Error("Unsupported pinned TLS WebSocket options.");
              }
              return new Connection(sockets, `${id}${parsed.pathname}${parsed.search}`, options);
            };
          },
        ),
      ),
    ),
  );
}
