// oxlint-disable effecttsgo/node-builtin-import -- The Electron gateway owns native TLS sockets and their per-window proof.
import * as NodeWS from "@effect/platform-node/NodeWS";
import { makeConnectTlsDialer } from "@t3tools/shared/connectTlsClient";
import { readConnectTlsEnrollments } from "@t3tools/shared/connectTlsEnrollment";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

const PROOF_HEADER = "x-t3-desktop-tunnel";
const LOOPBACK = "127.0.0.1";

type Dial = ReturnType<typeof makeConnectTlsDialer>;

function connectTlsRequestHeaders(
  headers: NodeHttp.IncomingHttpHeaders,
  origin: URL,
  upgrade: boolean,
): NodeHttp.OutgoingHttpHeaders {
  const forwarded = {
    ...headers,
    host: origin.host,
    "x-forwarded-proto": "https",
  };
  for (const name of Object.keys(forwarded)) {
    if (
      name === PROOF_HEADER ||
      name === "cookie" ||
      name === "origin" ||
      name === "referer" ||
      name === "forwarded" ||
      name === "accept-encoding" ||
      name === "transfer-encoding" ||
      name === "connection" ||
      name === "upgrade" ||
      name === "expect" ||
      name.startsWith("sec-fetch-") ||
      name.startsWith("proxy-") ||
      (name.startsWith("x-forwarded-") && name !== "x-forwarded-proto")
    ) {
      delete (forwarded as NodeHttp.OutgoingHttpHeaders)[name];
    }
  }
  return upgrade ? { ...forwarded, connection: "Upgrade", upgrade: "websocket" } : forwarded;
}

function setCors(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-expose-headers", "*");
  response.setHeader(
    "access-control-allow-methods",
    "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  const headers = request.headers["access-control-request-headers"];
  if (typeof headers === "string") response.setHeader("access-control-allow-headers", headers);
  response.setHeader("access-control-allow-private-network", "true");
}

export async function openDesktopConnectTlsGateway(origin: URL, dial: Dial) {
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeHttp.createServer();
  const isAuthorized = (request: NodeHttp.IncomingMessage) =>
    request.headers[PROOF_HEADER] === secret && /^\/(?!\/)/.test(request.url ?? "");

  async function forward(request: NodeHttp.IncomingMessage, signal: AbortSignal, upgrade: boolean) {
    const encrypted = await dial(signal);
    if (signal.aborted) {
      encrypted.destroy();
      throw signal.reason;
    }
    const upstream = NodeHttp.request({
      host: origin.hostname,
      method: request.method,
      path: request.url,
      headers: connectTlsRequestHeaders(request.headers, origin, upgrade),
      createConnection: () => encrypted,
      signal,
    });
    return upstream;
  }

  server.on("request", (request, response) => {
    setCors(request, response);
    if (request.method === "OPTIONS" && request.headers["access-control-request-method"]) {
      response.writeHead(204).end();
      return;
    }
    if (!isAuthorized(request)) {
      response.writeHead(403).end();
      return;
    }
    const fail = () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    };
    const abort = new AbortController();
    response.once("close", () => abort.abort());
    void forward(request, abort.signal, false).then((upstream) => {
      upstream.on("error", fail);
      upstream.once("response", (incoming) => {
        incoming.on("error", fail);
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400 && incoming.headers.location !== undefined) {
          incoming.destroy();
          fail();
          return;
        }
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (
            value !== undefined &&
            name !== "set-cookie" &&
            name !== "connection" &&
            name !== "transfer-encoding" &&
            name !== "cache-control" &&
            !name.startsWith("access-control-")
          ) {
            response.setHeader(name, value);
          }
        }
        response.writeHead(status, { "cache-control": "no-store" });
        incoming.pipe(response);
      });
      request.pipe(upstream);
    }, fail);
  });

  server.on("upgrade", (request, socket, head) => {
    const fail = () => socket.destroy();
    if (!isAuthorized(request) || request.headers.upgrade?.toLowerCase() !== "websocket") {
      fail();
      return;
    }
    socket.pause();
    socket.on("error", fail);
    const abort = new AbortController();
    socket.once("close", () => abort.abort());
    void forward(request, abort.signal, true).then((upstream) => {
      upstream.on("error", fail);
      upstream.once("response", (response) => {
        response.destroy();
        fail();
      });
      upstream.once("upgrade", (response, encrypted, upstreamHead) => {
        encrypted.on("error", fail);
        encrypted.on("close", fail);
        socket.once("close", () => encrypted.destroy());
        let reply = "HTTP/1.1 101 Switching Protocols\r\n";
        for (let index = 0; index < response.rawHeaders.length; index += 2) {
          const name = response.rawHeaders[index];
          const value = response.rawHeaders[index + 1];
          if (name?.toLowerCase() !== "set-cookie") reply += `${name}: ${value}\r\n`;
        }
        socket.write(`${reply}\r\n`);
        if (upstreamHead.length > 0) socket.write(upstreamHead);
        if (head.length > 0) encrypted.write(head);
        encrypted.pipe(socket);
        socket.pipe(encrypted);
      });
      upstream.end();
    }, fail);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Could not bind the T3 Connect TLS gateway.");
  }
  return {
    httpOrigin: `http://${LOOPBACK}:${address.port}`,
    proof: { name: PROOF_HEADER, value: secret },
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

export async function startDesktopConnectTls(baseDir: string) {
  const gateways = new Map<string, Awaited<ReturnType<typeof openDesktopConnectTlsGateway>>>();
  const routes: Array<{ environmentId: string; origin: string; httpOrigin: string }> = [];
  const close = () => {
    for (const gateway of gateways.values()) gateway.close();
    gateways.clear();
  };
  try {
    const enrollments = await readConnectTlsEnrollments(baseDir);
    for (const [environmentId, enrollment] of enrollments) {
      const [environmentCertificate, cert, key] = await Promise.all([
        NodeFSP.readFile(enrollment.environmentCert),
        NodeFSP.readFile(enrollment.clientCert),
        NodeFSP.readFile(enrollment.clientKey),
      ]);
      const dial = makeConnectTlsDialer(NodeWS, {
        endpoint: enrollment.origin,
        identity: { cert, key },
        environmentCertificate,
      });
      const gateway = await openDesktopConnectTlsGateway(new URL(enrollment.origin), dial);
      gateways.set(enrollment.origin, gateway);
      routes.push({ environmentId, origin: enrollment.origin, httpOrigin: gateway.httpOrigin });
    }
    return { routes, gateways, close };
  } catch {
    close();
    throw new Error("Could not load the local T3 Connect TLS enrollment.");
  }
}
