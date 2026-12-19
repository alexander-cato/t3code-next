import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { requireOptionalNativeModule } from "expo";
import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import * as SecureStore from "expo-secure-store";

import { Connection, Sockets, type NativeModule } from "./nativeWebSocketConnection";
import { pinnedTlsAddress, pinnedTlsId } from "./pinnedTlsAddress";
import { makePinnedTlsClient, type PinnedTlsTransport } from "./pinnedTlsClient";

export { pinnedTlsAddress };
export { hasPinnedTlsRoute, isPinnedTlsPreviewUnavailable } from "./pinnedTlsClient";

const native = requireOptionalNativeModule<NativeModule & PinnedTlsTransport>("T3PinnedTls");
const client = makePinnedTlsClient({
  native,
  secureStore: SecureStore,
  sha256: (value) => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
});

export const {
  forgetPinnedTlsEnrollment,
  forgetPinnedTlsEnvironment,
  pinnedTlsAvailable,
  pinnedTlsEnrollmentId,
  pinnedTlsEnrollmentsLayer,
  pinnedTlsFetch,
  probePinnedTlsAsset,
  reconcilePendingPinnedTlsEnrollments,
  savePinnedTlsEnrollment,
  transferPinnedTlsFile,
} = client;

export function withPinnedTlsSockets(fallback: Layer.Layer<Socket.WebSocketConstructor>) {
  if (!pinnedTlsAvailable || native == null)
    return fallback.pipe(
      Layer.flatMap((context) => {
        const connect = Context.get(context, Socket.WebSocketConstructor);
        return Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
          if (pinnedTlsId(new URL(url)) !== undefined) client.requireTransport();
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
              if (!client.isEnrollmentActive(id))
                throw new Error("Enroll this device before connecting.");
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
