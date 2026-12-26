import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ConnectTls from "../cloud/ConnectTls.ts";

class ConnectTlsError extends Schema.TaggedError<ConnectTlsError>()("ConnectTlsError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : "Could not start the TLS tunnel.";
  }
}

const readIdentity = Effect.fn("cli.connectTls.readIdentity")(function* (flags: {
  readonly cert: string;
  readonly key: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  return {
    cert: Buffer.from(yield* fs.readFile(flags.cert)),
    key: Buffer.from(yield* fs.readFile(flags.key)),
  };
});

const identityFlags = {
  cert: Flag.String("cert").pipe(Flag.withDescription("Path to the local TLS certificate PEM.")),
  key: Flag.String("key").pipe(Flag.withDescription("Path to the local TLS private key PEM.")),
};

const serve = (open: () => Promise<{ readonly port: number; readonly close: () => void }>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const listener = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: open, catch: (cause) => new ConnectTlsError({ cause }) }),
        ({ close }) => Effect.sync(close),
      );
      yield* Console.log(
        `Listening at http://127.0.0.1:${listener.port}. Ctrl+C stops the tunnel.`,
      );
      return yield* Effect.never;
    }),
  );

const ingressCommand = Command.make("ingress", {
  ...identityFlags,
  port: Flag.Int("port").pipe(Flag.withDescription("Loopback port Cloudflare will reach.")),
  environmentPort: Flag.Int("environment-port").pipe(
    Flag.withDescription("Loopback port of the CCode server."),
  ),
  clientCa: Flag.String("client-ca").pipe(Flag.withDescription("Path to the client CA PEM.")),
}).pipe(
  Command.withDescription("Serve a mutual TLS 1.3 tunnel for a self-managed Cloudflare ingress."),
  Command.withHandler(
    Effect.fn("cli.connectTls.ingress")(function* (flags) {
      const fs = yield* FileSystem.FileSystem;
      const identity = yield* readIdentity(flags);
      const clientCa = Buffer.from(yield* fs.readFile(flags.clientCa));
      return yield* serve(() =>
        ConnectTls.listenForTunnel({
          port: flags.port,
          environmentPort: flags.environmentPort,
          identity,
          clientCa,
        }),
      );
    }),
  ),
);

const forwardCommand = Command.make("forward", {
  ...identityFlags,
  port: Flag.Int("port").pipe(Flag.withDescription("Loopback port the client will use.")),
  endpoint: Flag.String("endpoint").pipe(Flag.withDescription("Public HTTPS tunnel origin.")),
  environmentCert: Flag.String("environment-cert").pipe(
    Flag.withDescription(
      "Path to the environment certificate PEM obtained through a trusted channel.",
    ),
  ),
}).pipe(
  Command.withDescription("Forward a loopback port through a certificate-pinned TLS 1.3 tunnel."),
  Command.withHandler(
    Effect.fn("cli.connectTls.forward")(function* (flags) {
      const fs = yield* FileSystem.FileSystem;
      const identity = yield* readIdentity(flags);
      const environmentCertificate = Buffer.from(yield* fs.readFile(flags.environmentCert));
      return yield* serve(() =>
        ConnectTls.openTunnel({
          port: flags.port,
          endpoint: flags.endpoint,
          identity,
          environmentCertificate,
          onFailure: (failure) =>
            process.stderr.write(
              failure === "carrier"
                ? "The HTTPS endpoint did not open the TLS tunnel.\n"
                : "The TLS tunnel handshake failed. Check the environment pin and client certificate.\n",
            ),
        }),
      );
    }),
  ),
);

export const tlsTunnelCommand = Command.make("tls-tunnel").pipe(
  Command.withDescription("Connect to CCode through a self-managed, pinned TLS 1.3 tunnel."),
  Command.withSubcommands([ingressCommand, forwardCommand]),
);
