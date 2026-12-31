// oxlint-disable effecttsgo/node-builtin-import -- A reverse proxy with WebSocket upgrades needs Node's own HTTP server and client.
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { SandboxJobId, SandboxOpenedPreview } from "@t3tools/contracts/sandboxJobs";

import * as SandboxApi from "./SandboxApi.ts";

/**
 * A job's preview only opens beside CCloud's forward, behind a sign-in and the service's own
 * certificate. This serves it on this machine's loopback address, where every client already opens
 * dev servers from: the credential stays in this process and no browser has to trust CCloud's CA.
 */
export class SandboxPreviews extends Context.Service<
  SandboxPreviews,
  {
    /** The same address until it is closed. `access` runs again each time, to renew the sign-in. */
    readonly open: (
      id: SandboxJobId,
      at: SandboxApi.SandboxConnection,
      access: Effect.Effect<SandboxApi.SandboxPreviewAccess, SandboxApi.SandboxApiError>,
    ) => Effect.Effect<SandboxOpenedPreview, SandboxApi.SandboxApiError>;
    readonly close: (id: SandboxJobId) => Effect.Effect<void>;
  }
>()("t3/sandbox/SandboxPreviews") {}

interface Target {
  access: SandboxApi.SandboxPreviewAccess;
}

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Another site's name that resolves here must not read the preview through its visitor. */
const isLocal = (request: NodeHttp.IncomingMessage) =>
  LOOPBACK_HOST.test(request.headers.host ?? "");

/**
 * Cookies do not separate ports, so a browser sends this address those of CCode and every other
 * local site. None may reach the sandbox, and nothing it answers may change them.
 */
const PRIVATE_REQUEST_HEADERS = ["cookie", "authorization", "proxy-authorization", "referer"];
const REFUSED_RESPONSE_HEADERS = new Set(["set-cookie", "set-cookie2", "clear-site-data"]);

const upstreamOptions = (
  at: SandboxApi.SandboxConnection,
  target: Target,
  request: NodeHttp.IncomingMessage,
): NodeHttps.RequestOptions => {
  const service = new URL(at.url);
  const { origin, cookie } = target.access;
  const { host, hostname } = new URL(origin);
  const headers: NodeHttp.OutgoingHttpHeaders = { ...request.headers, host };
  for (const name of PRIVATE_REQUEST_HEADERS) delete headers[name];
  headers.cookie = cookie;
  if (headers.origin !== undefined) headers.origin = origin;
  return {
    host: service.hostname.replace(/^\[|\]$/g, ""),
    port: service.port,
    method: request.method,
    path: request.url,
    headers,
    servername: hostname,
    ...(at.ca === null ? {} : { ca: at.ca }),
  };
};

const makeServer = Effect.fn("SandboxPreviews.serve")((
  at: SandboxApi.SandboxConnection,
  target: Target,
) => {
  const { request: send } = new URL(at.url).protocol === "https:" ? NodeHttps : NodeHttp;
  const sockets = new Set<NodeNet.Socket>();

  const server = NodeHttp.createServer((request, response) => {
    if (!isLocal(request)) {
      response.writeHead(403).end();
      return;
    }
    const upstream = send(upstreamOptions(at, target, request), (answer) => {
      const headers = { ...answer.headers };
      for (const name of REFUSED_RESPONSE_HEADERS) delete headers[name];
      if (headers.location?.startsWith(target.access.origin) === true) {
        headers.location = headers.location.slice(target.access.origin.length) || "/";
      }
      response.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    });
    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "text/plain" }).end("The preview is closed.");
    });
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!isLocal(request)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = send(upstreamOptions(at, target, request));
    upstream.on("error", () => socket.destroy());
    upstream.on("response", (answer) => {
      answer.resume();
      socket.end(`HTTP/1.1 ${answer.statusCode ?? 502} Refused\r\nConnection: close\r\n\r\n`);
    });
    upstream.on("upgrade", (answer, remote, remoteHead) => {
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (let index = 0; index < answer.rawHeaders.length; index += 2) {
        if (REFUSED_RESPONSE_HEADERS.has(answer.rawHeaders[index]!.toLowerCase())) continue;
        lines.push(`${answer.rawHeaders[index]}: ${answer.rawHeaders[index + 1]}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (remoteHead.length > 0) socket.write(remoteHead);
      if (head.length > 0) remote.write(head);
      remote.on("error", () => socket.destroy());
      remote.on("close", () => socket.destroy());
      socket.on("close", () => remote.destroy());
      remote.pipe(socket);
      socket.pipe(remote);
    });
    upstream.end();
  });

  return Effect.acquireRelease(
    Effect.callback<string, SandboxApi.SandboxApiError>((resume) => {
      server.once("error", (cause) =>
        resume(
          Effect.fail(
            new SandboxApi.SandboxApiError({
              reason: "unreachable",
              message: "The preview could not be served on this machine.",
              cause,
            }),
          ),
        ),
      );
      server.listen(0, "127.0.0.1", () =>
        resume(
          Effect.succeed(`http://localhost:${(server.address() as NodeNet.AddressInfo).port}/`),
        ),
      );
    }),
    () =>
      Effect.sync(() => {
        server.close();
        for (const socket of sockets) socket.destroy();
      }),
  );
});

const make = Effect.gen(function* () {
  const parent = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const open = new Map<
    SandboxJobId,
    { readonly url: string; readonly target: Target; readonly scope: Scope.Closeable }
  >();

  return SandboxPreviews.of({
    open: Effect.fn("SandboxPreviews.open")(
      function* (id, at, access) {
        const target: Target = { access: yield* access };
        const known = open.get(id);
        if (known !== undefined) {
          known.target.access = target.access;
          return { url: known.url };
        }
        const scope = yield* Scope.fork(parent);
        const url = yield* makeServer(at, target).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        open.set(id, { url, target, scope });
        return { url };
      },
      (effect) => lock.withPermit(effect),
    ),
    close: Effect.fn("SandboxPreviews.close")(
      function* (id) {
        const known = open.get(id);
        if (known === undefined) return;
        open.delete(id);
        yield* Scope.close(known.scope, Exit.void);
      },
      (effect) => lock.withPermit(effect),
    ),
  });
});

export const layer = Layer.effect(SandboxPreviews, make);
