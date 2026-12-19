// oxlint-disable effecttsgo/node-builtin-import -- Self-hosted server embeds Node HTTP listener, static file serving, and upgrade router.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { type ConnectConfig, resolveCorsAllowedOrigins } from "./config.ts";
import { ConnectDatabase } from "./db.ts";
import { OidcProvider } from "./oidc/OidcProvider.ts";
import { EnvironmentService } from "./relay/EnvironmentService.ts";
import { HookService } from "./relay/HookService.ts";
import { PushService, type PushTransport } from "./relay/PushService.ts";
import { RelayCrypto } from "./relay/RelayCrypto.ts";
import { createRelayWebHandler } from "./relay/RelayHttpApi.ts";
import { TunnelHub } from "./tunnel/TunnelHub.ts";

const CONTENT_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".woff2", "font/woff2"],
  [".woff", "font/woff"],
  [".txt", "text/plain; charset=utf-8"],
]);
const MAX_CONTROL_PLANE_BODY_BYTES = 1024 * 1024;

function extractRequestHostname(req: NodeHttp.IncomingMessage): string {
  const hostHeader = req.headers.host;
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function isTunnelSubdomain(hostname: string, tunnelBaseDomain: string): boolean {
  if (!hostname || !tunnelBaseDomain) return false;
  const suffix = `.${tunnelBaseDomain}`;
  if (!hostname.endsWith(suffix)) return false;
  const label = hostname.slice(0, hostname.length - suffix.length);
  return label.length > 0 && !label.includes(".");
}

function isAllowedCorsOrigin(origin: string, allowlist: ReadonlySet<string>): string | null {
  if (allowlist.has(origin)) return origin;
  try {
    const parsed = new URL(origin);
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]")
    ) {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function applyCorsHeaders(
  headers: Headers,
  origin: string | undefined,
  allowlist: ReadonlySet<string>,
): void {
  if (!origin) return;
  const allowed = isAllowedCorsOrigin(origin, allowlist);
  if (!allowed) return;
  headers.set("access-control-allow-origin", allowed);
  headers.set("access-control-allow-credentials", "true");
  headers.set(
    "access-control-allow-headers",
    "authorization, b3, content-type, dpop, traceparent, x-t3-relay-delivery",
  );
  headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.append("vary", "Origin");
}

function readNodeRequestBody(req: NodeHttp.IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_CONTROL_PLANE_BODY_BYTES) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("aborted", () => reject(new Error("Request aborted")));
    req.on("error", reject);
  });
}

async function indexHostedWebAssets(webDistDir: string): Promise<ReadonlyMap<string, string>> {
  const files = await NodeFSP.readdir(webDistDir, { recursive: true, withFileTypes: true });
  return new Map(
    files
      .filter((file) => file.isFile())
      .map((file) => {
        const path = NodePath.join(file.parentPath, file.name);
        const relativePath = NodePath.relative(webDistDir, path).split(NodePath.sep).join("/");
        return [relativePath, path];
      }),
  );
}

async function serveHostedWebAsset(
  assets: ReadonlyMap<string, string>,
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent((req.url ?? "/").split("?", 1)[0] ?? "/");
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  if (pathname.split(/[\\/]/u).includes("..")) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const relativePath = pathname.replace(/^\/+/u, "");
  const requestedAsset = assets.get(relativePath);
  const fileToServe = requestedAsset ?? assets.get("index.html");
  if (!fileToServe) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = NodePath.extname(fileToServe).toLowerCase();
  const contentType = CONTENT_TYPES.get(ext) ?? "application/octet-stream";
  const isImmutableAsset = requestedAsset !== undefined && relativePath.startsWith("assets/");
  const body = await NodeFSP.readFile(fileToServe);
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": body.byteLength,
    "cache-control": isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

function writeSocketNotFound(socket: NodeStream.Duplex): void {
  if (socket.destroyed) return;
  socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

export interface ConnectServerHandle {
  readonly server: NodeHttp.Server;
  readonly config: ConnectConfig;
  readonly db: ConnectDatabase;
  readonly crypto: RelayCrypto;
  readonly oidc: OidcProvider;
  readonly tunnelHub: TunnelHub;
  readonly environments: EnvironmentService;
  readonly push: PushService;
  readonly hooks: HookService;
  readonly listen: () => Promise<{ readonly host: string; readonly port: number }>;
  readonly close: () => Promise<void>;
}

export async function createConnectServer(
  config: ConnectConfig,
  options?: {
    readonly pushTransport?: PushTransport;
  },
): Promise<ConnectServerHandle> {
  const hostedAssets =
    config.hostedAppHost && config.webDistDir
      ? await indexHostedWebAssets(config.webDistDir)
      : null;
  const db = new ConnectDatabase(config.dbPath);
  const crypto = await RelayCrypto.create(config, db);

  let hookService!: HookService;
  const tunnelHub = new TunnelHub({
    db,
    onTunnelConnected: (environmentId) => {
      void hookService.wakeHeldHooks(environmentId);
    },
  });

  const environments = new EnvironmentService({ config, db, crypto, tunnelHub });
  const push = new PushService({
    config,
    db,
    crypto,
    ...(options?.pushTransport ? { transport: options.pushTransport } : {}),
  });
  hookService = new HookService({ config, db, crypto, tunnelHub });

  const oidc = new OidcProvider({ config, db, crypto });
  const relayHandler = createRelayWebHandler({
    config,
    db,
    crypto,
    environments,
    push,
    hooks: hookService,
  });
  const corsOrigins = resolveCorsAllowedOrigins(config);
  const { origin: publicOrigin, hostname: publicHostname } = new URL(config.publicUrl);

  const server = NodeHttp.createServer((req, res) => {
    void (async () => {
      const hostname = extractRequestHostname(req);
      if (isTunnelSubdomain(hostname, config.tunnelBaseDomain)) {
        tunnelHub.handleTunnelHttpRequest(req, res, hostname);
        return;
      }

      if (hostedAssets && hostname === config.hostedAppHost) {
        await serveHostedWebAsset(hostedAssets, req, res);
        return;
      }

      const isHealthProbe =
        req.url === "/health" && (req.method === "GET" || req.method === "HEAD");
      if (hostname !== publicHostname && !isHealthProbe) {
        res.writeHead(404);
        res.end();
        return;
      }

      const originHeader = req.headers.origin;
      if (req.method === "OPTIONS") {
        const preflightHeaders = new Headers();
        applyCorsHeaders(preflightHeaders, originHeader, corsOrigins);
        const rawHeaders: Record<string, string> = {};
        preflightHeaders.forEach((val, key) => {
          rawHeaders[key] = val;
        });
        res.writeHead(204, rawHeaders);
        res.end();
        return;
      }

      const reqPath = req.url?.startsWith("/") ? req.url : `/${req.url ?? ""}`;
      const fullUrl = new URL(`${publicOrigin}${reqPath}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") {
          headers.set(k, v);
        } else if (Array.isArray(v)) {
          headers.set(k, v.join(", "));
        }
      }

      const method = req.method ?? "GET";
      const bodyBuffer =
        method === "GET" || method === "HEAD" ? undefined : await readNodeRequestBody(req);
      if (bodyBuffer === null) {
        res.writeHead(413, { connection: "close" });
        res.end();
        return;
      }
      const webReq = new Request(fullUrl, {
        method,
        headers,
        ...(bodyBuffer !== undefined && bodyBuffer.byteLength > 0
          ? { body: new Uint8Array(bodyBuffer) }
          : {}),
      });

      const oidcRes = await oidc.handleRequest(webReq, fullUrl);
      const webRes = oidcRes ?? (await relayHandler.handler(webReq));

      const responseHeaders = new Headers(webRes.headers);
      applyCorsHeaders(responseHeaders, originHeader, corsOrigins);

      const nodeHeaders: Record<string, string | Array<string>> = {};
      const setCookies = responseHeaders.getSetCookie?.() ?? [];
      if (setCookies.length > 0) {
        nodeHeaders["set-cookie"] = setCookies;
      }
      responseHeaders.forEach((value, key) => {
        if (key.toLowerCase() !== "set-cookie") {
          nodeHeaders[key] = value;
        }
      });

      const resBody = Buffer.from(await webRes.arrayBuffer());
      res.writeHead(webRes.status, nodeHeaders);
      res.end(method === "HEAD" ? undefined : resBody);
    })().catch(() => {
      if (!res.headersSent) {
        const json = JSON.stringify({ error: "internal_error" });
        res.writeHead(500, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(json),
        });
        res.end(json);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const hostname = extractRequestHostname(req);
    if (isTunnelSubdomain(hostname, config.tunnelBaseDomain)) {
      tunnelHub.handleTunnelUpgrade(req, socket, head, hostname, pathname);
      return;
    }

    if (hostname === publicHostname && pathname === "/v1/tunnel/connect") {
      tunnelHub.handleAgentConnect(req, socket, head);
      return;
    }

    writeSocketNotFound(socket);
  });

  return {
    server,
    config,
    db,
    crypto,
    oidc,
    tunnelHub,
    environments,
    push,
    hooks: hookService,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          const addr = server.address();
          if (typeof addr === "object" && addr !== null) {
            resolve({ host: addr.address, port: addr.port });
          } else {
            resolve({ host: config.host, port: config.port });
          }
        });
      }),
    close: async () => {
      tunnelHub.closeAll();
      await relayHandler.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      db.close();
    },
  };
}
