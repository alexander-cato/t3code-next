import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import {
  CONNECTION_CATALOG_KEY,
  CONNECTION_CATALOG_RECOVERY_KEY,
  make as makeCatalogStore,
} from "../connection/catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage-service";
import { isPinnedTlsAddress, pinnedTlsAddress } from "./pinnedTlsAddress";
import { makePinnedTlsClient, type PinnedTlsTransport } from "./pinnedTlsClient";

const { reserveBoundedRequest, ...olderNative } = {
  activate: vi.fn(async (..._args: string[]) => {}),
  reserveRequest: vi.fn((_enrollmentId: string) => 17),
  reserveBoundedRequest: vi.fn((_enrollmentId: string, _maxBytes: number) => 18),
  cancelRequest: vi.fn((_requestId: number) => {}),
  request: vi.fn(async (..._args: unknown[]) => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode('{"ok":true}'),
  })),
  forget: vi.fn(),
  addListener: () => ({ remove() {} }),
};
const native = { ...olderNative, reserveBoundedRequest };

const values = new Map<string, string>();
const store = {
  read: vi.fn(async (key: string) => values.get(key) ?? null),
  write: vi.fn(async (key: string, value: string) => {
    values.set(key, value);
  }),
  remove: vi.fn(async (key: string) => {
    values.delete(key);
  }),
};
const secureStore = {
  getItemAsync: store.read,
  setItemAsync: store.write,
  deleteItemAsync: store.remove,
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
};

/** A fresh client has no memory of the last launch, only what the device stored. */
const launch = (transport: PinnedTlsTransport = native) =>
  makePinnedTlsClient({
    native: transport,
    secureStore,
    sha256: async (value) => NodeCrypto.createHash("sha256").update(value).digest("hex"),
  });
const {
  forgetPinnedTlsEnrollment,
  pinnedTlsFetch,
  probePinnedTlsAsset,
  savePinnedTlsEnrollment,
  transferPinnedTlsFile,
} = launch();

const id = "a".repeat(48);
const indexKey = "t3code.pinned-tls-index";
const identity = {
  origin: "https://carrier.example",
  environmentCertificatePem: "pin",
  clientIdentityBase64: "identity",
  clientIdentityPassword: "password",
};

describe("pinned TLS fetch", () => {
  it("keeps ordinary URLs on the existing fetch implementation", async () => {
    const directFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("direct"));
    try {
      const url = "https://ordinary.example/api/test";
      const init = { method: "GET" };
      expect(await (await pinnedTlsFetch(url, init)).text()).toBe("direct");
      expect(directFetch).toHaveBeenCalledWith(url, init);
    } finally {
      directFetch.mockRestore();
    }
  });

  it.each([
    "https://invalid.t3-connect.invalid/api",
    "http://invalid.t3-connect.invalid/api",
    "https://t3-connect.invalid/api",
    `https://${id}.t3-connect.invalid./api`,
    `https://${id}.t3-connect.invalid:not-a-port/api`,
  ])("detects a malformed reserved URI without routing it to ordinary fetch", async (url) => {
    expect(isPinnedTlsAddress(url)).toBe(true);
    const directFetch = vi.spyOn(globalThis, "fetch");
    try {
      await expect(pinnedTlsFetch(url)).rejects.toThrow();
      expect(directFetch).not.toHaveBeenCalled();
    } finally {
      directFetch.mockRestore();
    }
  });

  it("sends application data only to the enrolled native transport", async () => {
    store.read.mockResolvedValueOnce(JSON.stringify(identity));
    const directFetch = vi.spyOn(globalThis, "fetch");
    try {
      const response = await pinnedTlsFetch(pinnedTlsAddress(id) + "api/test?a=1", {
        method: "POST",
        headers: { authorization: "Bearer test" },
        body: "payload",
      });

      expect(await response.json()).toEqual({ ok: true });
      expect(native.activate).toHaveBeenCalledWith(
        id,
        "https://carrier.example",
        "pin",
        "identity",
        "password",
      );
      expect(native.request).toHaveBeenCalledWith(
        17,
        "/api/test?a=1",
        "POST",
        { authorization: "Bearer test", "content-type": "text/plain;charset=UTF-8" },
        new TextEncoder().encode("payload"),
        null,
        0,
      );
      expect(directFetch).not.toHaveBeenCalled();
    } finally {
      directFetch.mockRestore();
      await forgetPinnedTlsEnrollment(id);
    }
  });

  it("fails closed when a stored enrollment is missing on this device", async () => {
    store.read.mockResolvedValueOnce(null);
    const directFetch = vi.spyOn(globalThis, "fetch");
    try {
      await expect(pinnedTlsFetch(pinnedTlsAddress(id))).rejects.toThrow(/Enroll/);
      expect(directFetch).not.toHaveBeenCalled();
    } finally {
      directFetch.mockRestore();
    }
  });
});

describe("pinned TLS request cancellation", () => {
  it("cancels an in-flight pairing request by native reservation ID", async () => {
    store.read.mockResolvedValueOnce(JSON.stringify(identity));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Awaited<ReturnType<typeof native.request>>>();
    native.reserveRequest.mockReturnValueOnce(91);
    native.request.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    native.cancelRequest.mockImplementationOnce(() => result.reject(new Error("native abort")));
    const pending = pinnedTlsFetch(pinnedTlsAddress(id) + "oauth/token", {
      method: "POST",
      body: "pairing-code",
      signal: controller.signal,
    });
    try {
      await started.promise;
      controller.abort();
      await expect(pending).rejects.toThrow("native abort");
      expect(native.cancelRequest).toHaveBeenLastCalledWith(91);
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });

  it("releases a reservation if cancellation happens before the bridge starts the task", async () => {
    store.read.mockResolvedValueOnce(JSON.stringify(identity));
    const controller = new AbortController();
    native.request.mockClear();
    native.reserveRequest.mockImplementationOnce(() => {
      controller.abort();
      return 92;
    });
    try {
      await expect(
        pinnedTlsFetch(pinnedTlsAddress(id), { signal: controller.signal }),
      ).rejects.toThrow();
      expect(native.request).not.toHaveBeenCalled();
      expect(native.cancelRequest).toHaveBeenLastCalledWith(92);
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });
});

describe("pinned TLS preview transfers", () => {
  const url = pinnedTlsAddress(id) + "api/assets/signed/preview.txt";
  const uri = "file:///cache/preview.txt";
  const signal = new AbortController().signal;

  it("passes a native limit even when the host returns HTTP 200 instead of a partial response", async () => {
    store.read.mockResolvedValueOnce(JSON.stringify(identity));
    try {
      expect(
        await transferPinnedTlsFile({
          url,
          uri,
          signal,
          downloadHeaders: { Range: "bytes=0-15" },
          maxDownloadBytes: 16,
        }),
      ).toBe(200);
      expect(native.reserveBoundedRequest).toHaveBeenLastCalledWith(id, 16);
      expect(native.request).toHaveBeenLastCalledWith(
        18,
        "/api/assets/signed/preview.txt",
        "GET",
        { Range: "bytes=0-15" },
        null,
        uri,
        0,
      );
      expect((await probePinnedTlsAsset(url, { signal, headers: {} })).ok).toBe(true);
      expect(native.reserveBoundedRequest).toHaveBeenLastCalledWith(id, 1);
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });

  it("requires the new native method only for bounded transfers", async () => {
    store.read.mockResolvedValueOnce(JSON.stringify(identity));
    const { forgetPinnedTlsEnrollment, transferPinnedTlsFile } = launch(olderNative);
    native.request.mockClear();
    try {
      await expect(
        transferPinnedTlsFile({ url, uri, signal, maxDownloadBytes: 16 }),
      ).rejects.toThrow(/Update the app/);
      expect(native.request).not.toHaveBeenCalled();
      expect(await transferPinnedTlsFile({ url, uri, signal })).toBe(200);
      expect(native.reserveRequest).toHaveBeenLastCalledWith(id);
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });
});

describe("pinned TLS enrollment rollback", () => {
  it.each([false, true])(
    "recovers after restart with a persisted route of %s",
    async (registered) => {
      const id = (registered ? "e" : "f").repeat(48);
      const key = `t3code.pinned-tls.${id}`;
      // Seed the device's store without an active session, as after a crash.
      await store.write(key, JSON.stringify(identity));
      const replacement = { ...identity, clientIdentityBase64: "replacement" };
      const saved = vi.fn(async () => registered);
      const result = savePinnedTlsEnrollment("restarted-environment", id, replacement, saved);
      if (registered) {
        await expect(result).rejects.toThrow(/Remove the current enrollment/);
        expect(await store.read(key)).toBe(JSON.stringify(identity));
      } else {
        const recovered = await result;
        expect(await store.read(key)).toBe(JSON.stringify(replacement));
        await recovered?.rollback();
        expect(await store.read(key)).toBeNull();
      }
      expect(saved).toHaveBeenCalledOnce();
    },
  );

  it("removes only the identity installed by the failed attempt", async () => {
    const id = "b".repeat(48);
    const pending = await savePinnedTlsEnrollment("environment-b", id, identity);
    await pending?.rollback();
    expect(pending).toBeDefined();
    expect(await store.read(`t3code.pinned-tls.${id}`)).toBeNull();
  });

  it("keeps an identity after the registration commits", async () => {
    const id = "c".repeat(48);
    const key = `t3code.pinned-tls.${id}`;
    store.write.mockClear();
    const pending = await savePinnedTlsEnrollment("environment-c", id, identity);
    try {
      expect(store.write.mock.calls.map(([key, value]) => [key, value])).toEqual([
        [
          indexKey,
          JSON.stringify([
            {
              environmentId: "environment-c",
              origin: new URL(pinnedTlsAddress(id)).origin,
              carrierOrigin: identity.origin,
              pending: true,
            },
          ]),
        ],
        [key, JSON.stringify(identity)],
      ]);
      await pending?.commit();
      await pending?.rollback();
      const retry = await savePinnedTlsEnrollment("environment-c", id, identity);
      expect(retry).toBeUndefined();
      expect(await store.read(key)).toBe(JSON.stringify(identity));
      expect(JSON.parse((await store.read(indexKey)) ?? "[]")).toEqual([
        {
          environmentId: "environment-c",
          origin: new URL(pinnedTlsAddress(id)).origin,
          carrierOrigin: identity.origin,
        },
      ]);
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });

  it("preserves an identity adopted by a queued retry", async () => {
    const id = "d".repeat(48);
    const [first, retry] = await Promise.all([
      savePinnedTlsEnrollment("environment-d", id, identity),
      savePinnedTlsEnrollment("environment-d", id, identity),
    ]);
    try {
      expect(first).toBeDefined();
      expect(retry).toBeUndefined();
      await first?.rollback();
      expect(await store.read(`t3code.pinned-tls.${id}`)).toBe(JSON.stringify(identity));
    } finally {
      await forgetPinnedTlsEnrollment(id);
    }
  });
});

describe("pinned TLS recovery at connection startup", () => {
  it.each([
    "marker only",
    "identity saved",
    "route committed",
    "unrelated route",
    "unreadable catalog",
  ] as const)("reconciles the durable enrollment after interruption with %s", async (state) => {
    const id = "9".repeat(48);
    const key = `t3code.pinned-tls.${id}`;
    const environmentId = EnvironmentId.make("interrupted-enrollment");
    const origin = new URL(pinnedTlsAddress(id)).origin;
    const entry = { environmentId, origin, carrierOrigin: identity.origin };
    const pending = JSON.stringify([{ ...entry, pending: true }]);
    await store.write(indexKey, pending);
    if (state !== "marker only") await store.write(key, JSON.stringify(identity));
    const { reconcilePendingPinnedTlsEnrollments } = launch();
    const routeOrigin = state === "unrelated route" ? "https://other.example" : origin;
    const route = new BearerConnectionTarget({
      environmentId,
      connectionId: `bearer:${environmentId}:${routeOrigin}`,
      label: "Protected",
    });
    try {
      const recovery = reconcilePendingPinnedTlsEnrollments(async () => {
        if (state === "unreadable catalog") throw new Error("catalog unavailable");
        return {
          targets: state === "route committed" || state === "unrelated route" ? [route] : [],
          recoveryId: null,
        };
      });
      if (state === "unreadable catalog") {
        await expect(recovery).rejects.toThrow("catalog unavailable");
        expect(await store.read(key)).toBe(JSON.stringify(identity));
        expect(await store.read(indexKey)).toBe(pending);
      } else {
        await recovery;
        expect(await store.read(key)).toBe(
          state === "route committed" ? JSON.stringify(identity) : null,
        );
        expect(await store.read(indexKey)).toBe(
          JSON.stringify(state === "route committed" ? [entry] : []),
        );
      }
    } finally {
      await store.remove(key);
      await store.remove(indexKey);
    }
  });

  it.effect("keeps a pending identity across cold launches after corrupt catalog recovery", () =>
    Effect.gen(function* () {
      const protectedId = "7".repeat(48);
      const orphanId = "8".repeat(48);
      const protectedKey = `t3code.pinned-tls.${protectedId}`;
      const orphanKey = `t3code.pinned-tls.${orphanId}`;
      const environmentId = EnvironmentId.make("previously-registered");
      const origin = new URL(pinnedTlsAddress(protectedId)).origin;
      const entry = { environmentId, origin, carrierOrigin: identity.origin };
      const pending = JSON.stringify([{ ...entry, pending: true }]);
      const read = (key: string) => Effect.promise(() => store.read(key));
      const route = new BearerConnectionTarget({
        environmentId,
        connectionId: `bearer:${environmentId}:${origin}`,
        label: "Protected",
      });
      const originalCatalog = yield* makeCatalogStore(() => "catalog-recovery-id");
      yield* originalCatalog.update((catalog) => ({ ...catalog, targets: [route] }));
      yield* Effect.promise(async () => {
        await store.write(CONNECTION_CATALOG_KEY, "{corrupt");
        await store.write(indexKey, pending);
        await store.write(protectedKey, JSON.stringify(identity));
      });

      const coldStart = Effect.gen(function* () {
        const transport = launch();
        const catalog = yield* makeCatalogStore(() => "catalog-recovery-id");
        const reconcile = Effect.gen(function* () {
          const snapshot = yield* catalog.readDurableTargets;
          yield* Effect.promise(() =>
            transport.reconcilePendingPinnedTlsEnrollments(async () => snapshot),
          );
        });
        return { transport, catalog, reconcile };
      });
      try {
        const first = yield* coldStart;
        expect((yield* Effect.flip(first.reconcile))._tag).toBe("ConnectionTransientError");
        expect((yield* first.catalog.read).targets).toEqual([]);
        expect(yield* read(CONNECTION_CATALOG_KEY)).toBeNull();
        expect(yield* read(CONNECTION_CATALOG_RECOVERY_KEY)).toEqual(expect.any(String));

        const second = yield* coldStart;
        yield* second.reconcile;
        expect(yield* read(protectedKey)).toBe(JSON.stringify(identity));
        expect(yield* read(indexKey)).toBe(pending);
        yield* Effect.promise(async () => {
          await expect(
            second.transport.savePinnedTlsEnrollment(
              environmentId,
              protectedId,
              { ...identity, clientIdentityBase64: "replacement" },
              async () => false,
            ),
          ).rejects.toThrow(/Remove the current enrollment/);
          await second.transport.savePinnedTlsEnrollment("new-orphan", orphanId, identity);
        });
        expect(yield* read(protectedKey)).toBe(JSON.stringify(identity));
        expect(yield* read(orphanKey)).toBe(JSON.stringify(identity));
        yield* second.catalog.update((catalog) => ({ ...catalog, targets: [route] }));

        yield* (yield* coldStart).reconcile;
        expect(yield* read(protectedKey)).toBe(JSON.stringify(identity));
        expect(yield* read(orphanKey)).toBeNull();
        expect(yield* read(indexKey)).toBe(JSON.stringify([entry]));
      } finally {
        yield* Effect.promise(async () => {
          for (const key of [
            protectedKey,
            orphanKey,
            indexKey,
            CONNECTION_CATALOG_KEY,
            CONNECTION_CATALOG_RECOVERY_KEY,
          ])
            await store.remove(key);
        });
      }
    }).pipe(
      Effect.provideService(
        MobileSecureStorage.MobileSecureStorage,
        MobileSecureStorage.make(secureStore),
      ),
    ),
  );

  it("reconciles later entries and retries an identity whose deletion failed", async () => {
    const firstId = "5".repeat(48);
    const secondId = "6".repeat(48);
    const firstKey = `t3code.pinned-tls.${firstId}`;
    const secondKey = `t3code.pinned-tls.${secondId}`;
    const pending = [firstId, secondId].map((id) => ({
      environmentId: `environment-${id}`,
      origin: new URL(pinnedTlsAddress(id)).origin,
      carrierOrigin: identity.origin,
      pending: true,
    }));
    await store.write(indexKey, JSON.stringify(pending));
    await store.write(firstKey, JSON.stringify(identity));
    await store.write(secondKey, JSON.stringify(identity));
    const noRoutes = async () => ({ targets: [], recoveryId: null });
    try {
      const { reconcilePendingPinnedTlsEnrollments } = launch();
      store.remove.mockRejectedValueOnce(new Error("SecureStore deletion failed"));
      await expect(reconcilePendingPinnedTlsEnrollments(noRoutes)).rejects.toThrow(
        "Could not reconcile all pending pinned TLS enrollments.",
      );
      expect(await store.read(firstKey)).toBe(JSON.stringify(identity));
      expect(await store.read(secondKey)).toBeNull();
      expect(await store.read(indexKey)).toBe(JSON.stringify([pending[0]]));

      await launch().reconcilePendingPinnedTlsEnrollments(noRoutes);
      expect(await store.read(firstKey)).toBeNull();
      expect(await store.read(indexKey)).toBe("[]");
    } finally {
      for (const key of [firstKey, secondKey, indexKey]) await store.remove(key);
    }
  });
});
