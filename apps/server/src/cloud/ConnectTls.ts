// @effect-diagnostics nodeBuiltinImport:off -- Node TLS requires a native duplex byte stream.
import * as NodeWS from "@effect/platform-node/NodeWS";
import { RELAY_PINNED_TLS_PATH } from "@t3tools/contracts/relay";
import {
  CONNECT_TLS_PROTOCOL,
  CONNECT_TLS_VERSIONS,
  ConnectTlsError,
  makeConnectTlsDialer,
} from "@t3tools/shared/connectTlsClient";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

const LOOPBACK = "127.0.0.1";
const HANDSHAKE_TIMEOUT = 10_000;
const isConnectTlsError = Schema.is(ConnectTlsError);

interface Identity {
  readonly cert: Buffer;
  readonly key: Buffer;
}

interface Listener {
  readonly port: number;
  readonly close: () => void;
}

export type BridgeFailure = "carrier" | "authentication";

function trackConnections(server: NodeNet.Server) {
  const sockets = new Set<NodeNet.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
}

function listen(server: NodeNet.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: LOOPBACK, port }, () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Could not bind the TLS tunnel listener."));
        return;
      }
      resolve(address.port);
    });
  });
}

function join(left: NodeStream.Duplex, right: NodeStream.Duplex) {
  left.on("error", () => right.destroy());
  right.on("error", () => left.destroy());
  left.on("close", () => right.destroy());
  right.on("close", () => left.destroy());
  left.pipe(right);
  right.pipe(left);
}

function dialLoopback(port: number, host: "127.0.0.1" | "::1" = LOOPBACK) {
  return NodeNet.createConnection({ host, port });
}

/** The public ingress has one fixed destination, reached only after mutual TLS. */
export async function listenForTunnel(options: {
  readonly port: number;
  readonly environmentPort: number;
  readonly environmentHost?: "127.0.0.1" | "::1";
  readonly identity: Identity;
  readonly clientCa: Buffer;
}): Promise<Listener> {
  if (
    !Number.isInteger(options.environmentPort) ||
    options.environmentPort < 1 ||
    options.environmentPort > 65_535 ||
    options.port === options.environmentPort
  ) {
    throw new Error("Specify a separate loopback port for the T3 Code server.");
  }
  const tls = NodeTls.createServer(
    {
      ...CONNECT_TLS_VERSIONS,
      ...options.identity,
      ca: new NodeCrypto.X509Certificate(options.clientCa).toString(),
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: HANDSHAKE_TIMEOUT,
    },
    (socket) => join(socket, dialLoopback(options.environmentPort, options.environmentHost)),
  );
  const closeTls = trackConnections(tls);
  const ingress = NodeHttp.createServer((_request, response) => {
    response.writeHead(426, { "cache-control": "no-store", "content-type": "text/plain" });
    response.end("This endpoint requires a T3 Code TLS tunnel client.\n");
  });
  const closeIngress = trackConnections(ingress);
  const websockets = new NodeWS.WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
  });
  try {
    // Keep the authenticated TLS listener private. Cloudflared only reaches ingress.
    const tlsPort = await listen(tls, 0);
    ingress.on("upgrade", (request, socket, head) => {
      if (
        request.url !== RELAY_PINNED_TLS_PATH ||
        request.headers["sec-websocket-protocol"] !== CONNECT_TLS_PROTOCOL
      ) {
        socket.end(
          "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }
      websockets.handleUpgrade(request, socket, head, (websocket) => {
        join(NodeWS.createWebSocketStream(websocket), dialLoopback(tlsPort));
      });
    });
    const port = await listen(ingress, options.port);
    return {
      port,
      close: () => {
        for (const websocket of websockets.clients) websocket.terminate();
        websockets.close();
        closeIngress();
        closeTls();
      },
    };
  } catch (error) {
    websockets.close();
    closeIngress();
    closeTls();
    throw error;
  }
}

/** The loopback client forwards application bytes only after authenticating the environment. */
export async function openTunnel(options: {
  readonly port: number;
  readonly endpoint: string;
  readonly identity: Identity;
  readonly environmentCertificate: Buffer;
  readonly carrierCa?: Buffer;
  readonly onFailure?: (failure: BridgeFailure) => void;
}): Promise<Listener> {
  const dial = makeConnectTlsDialer(NodeWS, options);
  const listener = NodeNet.createServer({ pauseOnConnect: true }, (local) => {
    const abort = new AbortController();
    local.on("error", () => local.destroy());
    local.once("close", () => abort.abort());
    void dial(abort.signal).then(
      (encrypted) => {
        if (local.destroyed) encrypted.destroy();
        else join(local, encrypted);
      },
      (error: unknown) => {
        if (!local.destroyed && isConnectTlsError(error)) options.onFailure?.(error.failure);
        local.destroy();
      },
    );
  });
  const close = trackConnections(listener);
  return { port: await listen(listener, options.port), close };
}
