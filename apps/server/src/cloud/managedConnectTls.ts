import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ConnectTls from "./ConnectTls.ts";

const files = Config.all({
  cert: Config.NonEmptyString("T3CODE_CONNECT_TLS_CERT").pipe(Config.option),
  key: Config.NonEmptyString("T3CODE_CONNECT_TLS_KEY").pipe(Config.option),
  clientCa: Config.NonEmptyString("T3CODE_CONNECT_TLS_CLIENT_CA").pipe(Config.option),
});

class ManagedConnectTlsError extends Schema.TaggedError<
  ManagedConnectTlsError,
  { readonly brand: unique symbol }
>()("ManagedConnectTlsError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const configured = files.pipe(
  Effect.map((paths) => Object.values(paths).some(Option.isSome)),
);

export const start = Effect.fn("ManagedConnectTls.start")(function* (
  address: {
    readonly port: number;
    readonly host: string;
  } | null,
) {
  const { cert, key, clientCa } = yield* files;
  if (Option.isNone(cert) && Option.isNone(key) && Option.isNone(clientCa)) return null;
  if (Option.isNone(cert) || Option.isNone(key) || Option.isNone(clientCa)) {
    return yield* new ManagedConnectTlsError({
      message:
        "Set T3CODE_CONNECT_TLS_CERT, T3CODE_CONNECT_TLS_KEY and T3CODE_CONNECT_TLS_CLIENT_CA together.",
    });
  }
  if (address === null || (address.host !== "127.0.0.1" && address.host !== "[::1]")) {
    return yield* new ManagedConnectTlsError({
      message: "Managed pinned TLS requires a loopback T3 Code server.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const [certBytes, keyBytes, caBytes] = yield* Effect.all([
    fs.readFile(cert.value),
    fs.readFile(key.value),
    fs.readFile(clientCa.value),
  ]);
  const ingress = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        ConnectTls.listenForTunnel({
          port: 0,
          environmentPort: address.port,
          environmentHost: address.host === "[::1]" ? "::1" : "127.0.0.1",
          identity: { cert: Buffer.from(certBytes), key: Buffer.from(keyBytes) },
          clientCa: Buffer.from(caBytes),
        }),
      catch: (cause) =>
        new ManagedConnectTlsError({ message: "Could not start the managed TLS ingress.", cause }),
    }),
    (listener) => Effect.sync(listener.close),
  );
  return `http://127.0.0.1:${ingress.port}`;
});
