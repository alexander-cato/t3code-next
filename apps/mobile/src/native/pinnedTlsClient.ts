import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { ConnectionBlockedError, type ConnectionTarget } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react-native";

import {
  CONNECTION_CATALOG_RECOVERY_KEY,
  type DurableConnectionTargets,
} from "../connection/catalog-store";
import { isPinnedTlsAddress, pinnedTlsAddress, pinnedTlsId } from "./pinnedTlsAddress";

interface Enrollment {
  readonly origin: string;
  readonly environmentCertificatePem: string;
  readonly clientIdentityBase64: string;
  readonly clientIdentityPassword: string;
}

export interface PinnedTlsTransport {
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
  addListener(
    event: "uploadProgress",
    listener: (event: { id: number; bytesSent: number; totalBytes: number }) => void,
  ): { remove(): void };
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

type SecureStore = Pick<
  typeof import("expo-secure-store"),
  "getItemAsync" | "setItemAsync" | "deleteItemAsync" | "AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY"
>;

const enrollmentIndexKey = "t3code.pinned-tls-index";
type EnrollmentIndexEntry = ClientCapabilities.PinnedTlsEnrollment & {
  readonly pending?: true;
  readonly catalogRecoveryId?: string;
};
type EnrollmentIndex = ReadonlyArray<EnrollmentIndexEntry>;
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

function checkAbort(signal: AbortSignal | null | undefined) {
  if (signal?.aborted) throw signal.reason ?? new Error("Pinned TLS request aborted.");
}

class PinnedTlsPreviewUnavailable extends Schema.TaggedError<
  PinnedTlsPreviewUnavailable,
  { readonly brand: unique symbol }
>()("PinnedTlsPreviewUnavailable", { message: Schema.String }) {}

export const isPinnedTlsPreviewUnavailable = Schema.is(PinnedTlsPreviewUnavailable);

/** Owns one app launch's enrollments. The device modules are passed in because they only load on a device. */
export function makePinnedTlsClient({
  native,
  secureStore,
  sha256,
}: {
  readonly native: PinnedTlsTransport | null;
  readonly secureStore: SecureStore;
  readonly sha256: (value: string) => Promise<string>;
}) {
  const pinnedTlsAvailable =
    native != null &&
    typeof native.reserveRequest === "function" &&
    (native.isSupported?.() ?? true);
  const storageOptions = { keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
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
  let enrollmentIndex: Promise<EnrollmentIndex> | undefined;
  let indexWrites = Promise.resolve();

  function readEnrollmentIndex(): Promise<EnrollmentIndex> {
    return (enrollmentIndex ??= secureStore
      .getItemAsync(enrollmentIndexKey, storageOptions)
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
      await secureStore.setItemAsync(enrollmentIndexKey, JSON.stringify(next), storageOptions);
      enrollmentIndex = Promise.resolve(next);
    });
    indexWrites = writing.catch(() => undefined);
    return writing;
  }

  const pinnedTlsEnrollmentsLayer = Layer.succeed(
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

  async function pinnedTlsEnrollmentId(environmentId: string): Promise<string> {
    return (await sha256(environmentId)).slice(0, 48);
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
      const stored = await secureStore.getItemAsync(storageKey(id), storageOptions);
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

  function promoteEnrollment(environmentId: string) {
    return updateEnrollmentIndex((entries) =>
      entries.map((entry) => {
        if (entry.environmentId !== environmentId || !entry.pending) return entry;
        const { pending: _pending, catalogRecoveryId: _recoveryId, ...saved } = entry;
        return saved;
      }),
    );
  }

  async function reconcilePendingPinnedTlsEnrollments(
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
    const stored = await secureStore.getItemAsync(storageKey(id), storageOptions);
    const encoded = JSON.stringify(enrollment);
    if (stored !== null) {
      if (stored !== encoded) {
        throw new Error("Remove the current enrollment before importing another identity.");
      }
      await load(id);
      return false;
    }

    const catalogRecoveryId = await secureStore.getItemAsync(CONNECTION_CATALOG_RECOVERY_KEY);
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
      await secureStore.setItemAsync(storageKey(id), encoded, storageOptions);
    } catch (error) {
      await removeEnrollment(environmentId, id);
      throw error;
    }
    return true;
  }

  function savePinnedTlsEnrollment(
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
        (await secureStore.getItemAsync(storageKey(id), storageOptions)) !== null &&
        !(await hasSavedRoute()) &&
        (await secureStore.getItemAsync(CONNECTION_CATALOG_RECOVERY_KEY)) ===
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

  async function forgetPinnedTlsEnvironment(environmentId: string) {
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

  async function forgetPinnedTlsEnrollment(id: string) {
    await active.get(id)?.catch(() => undefined);
    native?.forget(id);
    active.delete(id);
    await secureStore.deleteItemAsync(storageKey(id), storageOptions);
  }

  const pinnedTlsFetch: typeof globalThis.fetch = async (input, init) => {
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
        message: (await getMessages())(
          msg("Update the app to preview files from this environment."),
        ),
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

  async function probePinnedTlsAsset(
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

  async function transferPinnedTlsFile(input: {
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

  return {
    forgetPinnedTlsEnrollment,
    forgetPinnedTlsEnvironment,
    isEnrollmentActive: (id: string) => active.has(id),
    pinnedTlsAvailable,
    pinnedTlsEnrollmentId,
    pinnedTlsEnrollmentsLayer,
    pinnedTlsFetch,
    probePinnedTlsAsset,
    reconcilePendingPinnedTlsEnrollments,
    requireTransport,
    savePinnedTlsEnrollment,
    transferPinnedTlsFile,
  };
}
