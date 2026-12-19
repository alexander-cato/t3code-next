// oxlint-disable effecttsgo/node-builtin-import -- Node TLS requires native certificates and duplex sockets.
// oxlint-disable effecttsgo/global-timers -- The handshake deadline belongs to the native socket lifecycle.
import type * as NodeWS from "@effect/platform-node/NodeWS";
import { RELAY_PINNED_TLS_PATH } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeTls from "node:tls";

import { parseConnectTlsOrigin } from "./connectTlsEnrollment.ts";

export const CONNECT_TLS_PROTOCOL = "t3-connect-tls-v1";
export const CONNECT_TLS_VERSIONS = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" } as const;

const HANDSHAKE_TIMEOUT = 10_000;

export class ConnectTlsError extends Schema.TaggedError<ConnectTlsError>()("ConnectTlsError", {
  failure: Schema.Literals(["carrier", "authentication"]),
}) {
  override get message() {
    return this.failure === "carrier"
      ? "The HTTPS endpoint did not open the TLS tunnel."
      : "The TLS tunnel handshake failed. Check the environment pin and client certificate.";
  }
}

export function makeConnectTlsDialer(
  nodeWs: typeof NodeWS,
  options: {
    readonly endpoint: string;
    readonly identity: { readonly cert: Buffer; readonly key: Buffer };
    readonly environmentCertificate: Buffer;
    readonly carrierCa?: Buffer;
  },
) {
  const url = parseConnectTlsOrigin(options.endpoint);
  url.protocol = "wss:";
  url.pathname = RELAY_PINNED_TLS_PATH;
  const certificate = new NodeCrypto.X509Certificate(options.environmentCertificate);
  const context = NodeTls.createSecureContext({
    ...CONNECT_TLS_VERSIONS,
    ...options.identity,
    ca: certificate.toString(),
  });

  return (signal: AbortSignal): Promise<NodeTls.TLSSocket> =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const websocket = new nodeWs.WebSocket(url, CONNECT_TLS_PROTOCOL, {
        followRedirects: false,
        rejectUnauthorized: true,
        ...(options.carrierCa ? { ca: options.carrierCa } : {}),
        perMessageDeflate: false,
        handshakeTimeout: HANDSHAKE_TIMEOUT,
        maxPayload: 1024 * 1024,
      });
      const abort = () => {
        websocket.terminate();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      let failure: ConnectTlsError["failure"] = "carrier";
      websocket.on("error", () => reject(new ConnectTlsError({ failure })));
      websocket.once("close", () => {
        signal.removeEventListener("abort", abort);
        reject(new ConnectTlsError({ failure }));
      });
      websocket.once("open", () => {
        failure = "authentication";
        const carrier = nodeWs.createWebSocketStream(websocket);
        const encrypted = NodeTls.connect({
          socket: carrier,
          secureContext: context,
          rejectUnauthorized: true,
          checkServerIdentity: (_hostname, peer) =>
            peer.fingerprint256 === certificate.fingerprint256
              ? undefined
              : new ConnectTlsError({ failure: "authentication" }),
        });
        const timeout = setTimeout(() => encrypted.destroy(), HANDSHAKE_TIMEOUT);
        carrier.on("error", () => encrypted.destroy());
        encrypted.on("error", () => encrypted.destroy());
        encrypted.once("close", () => {
          clearTimeout(timeout);
          reject(new ConnectTlsError({ failure: "authentication" }));
          carrier.destroy();
        });
        encrypted.once("secureConnect", () => {
          clearTimeout(timeout);
          resolve(encrypted);
        });
      });
    });
}
