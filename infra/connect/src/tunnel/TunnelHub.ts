// oxlint-disable effecttsgo/node-builtin-import -- TunnelHub bridges Node HTTP/socket/WebSocket streams across RelayTunnelMux.
// oxlint-disable effecttsgo/global-timers -- Tunnel HTTP request timeouts require explicit timer cleanup.
// oxlint-disable effecttsgo/global-date -- Allocation readiness timestamps record wall-clock ISO dates.
import { RELAY_PINNED_TLS_PATH, type RelayManagedEndpointOrigin } from "@t3tools/contracts/relay";
import { RelayTunnelMux } from "@t3tools/shared/relayTunnelMux";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";

import type { ConnectDatabase, ManagedEndpointAllocationRow } from "../db.ts";
import { sha256Hex } from "../relay/RelayCrypto.ts";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

export type TunnelFetchResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly headers: NodeHttp.IncomingHttpHeaders;
      readonly body: Buffer;
    }
  | {
      readonly ok: false;
      readonly reason: "offline" | "timeout" | "network";
      readonly message: string;
    };

interface ActiveTunnelEntry {
  readonly tunnelId: string;
  readonly environmentId: string;
  readonly hostname: string;
  readonly mux: RelayTunnelMux;
  readonly ws: WebSocket;
  readonly connectedAt: string;
  readonly tokenHash: string;
}

function parseAllocationOrigin(
  row: ManagedEndpointAllocationRow,
): RelayManagedEndpointOrigin | null {
  if (!row.origin_json) return null;
  try {
    const parsed = JSON.parse(row.origin_json) as RelayManagedEndpointOrigin;
    return parsed &&
      typeof parsed.localHttpHost === "string" &&
      typeof parsed.localHttpPort === "number"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function writeJson(
  res: NodeHttp.ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
  });
  res.end(json);
}

function writeSocketHttpError(socket: NodeStream.Duplex, statusLine: string, body: string): void {
  if (socket.destroyed) return;
  const payload = Buffer.from(body, "utf8");
  socket.write(
    `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${payload.byteLength}\r\nConnection: close\r\n\r\n`,
  );
  socket.end(payload);
}

export class TunnelHub {
  private readonly db: ConnectDatabase;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly activeByTunnelId = new Map<string, ActiveTunnelEntry>();
  private readonly onTunnelConnected?: (environmentId: string) => void;
  private readonly checkRevocations: ReturnType<typeof setInterval>;

  constructor(options: {
    readonly db: ConnectDatabase;
    readonly onTunnelConnected?: (environmentId: string) => void;
  }) {
    this.db = options.db;
    // Account management runs in a separate process and can revoke an idle tunnel.
    this.checkRevocations = setInterval(() => {
      for (const tunnelId of this.activeByTunnelId.keys()) {
        this.getActiveTunnel(this.db.getAllocationByTunnelId(tunnelId), tunnelId);
      }
    }, 5_000).unref();
    if (options.onTunnelConnected) {
      this.onTunnelConnected = options.onTunnelConnected;
    }
  }

  getActiveTunnelCount(): number {
    return this.activeByTunnelId.size;
  }

  isTunnelConnected(tunnelId: string): boolean {
    return this.getActiveTunnel(this.db.getAllocationByTunnelId(tunnelId), tunnelId) !== undefined;
  }

  private getActiveTunnel(allocation: ManagedEndpointAllocationRow | undefined, tunnelId: string) {
    const entry = this.activeByTunnelId.get(tunnelId);
    if (entry && entry.tokenHash !== allocation?.connector_token_hash) {
      this.disconnectTunnel(tunnelId);
      return undefined;
    }
    return entry?.mux.isOpen ? entry : undefined;
  }

  disconnectTunnel(tunnelId: string): void {
    const existing = this.activeByTunnelId.get(tunnelId);
    if (!existing) return;
    this.activeByTunnelId.delete(tunnelId);
    existing.mux.close(1000, "Tunnel released");
  }

  closeAll(): void {
    clearInterval(this.checkRevocations);
    for (const entry of this.activeByTunnelId.values()) {
      entry.mux.close(1001, "Server shutting down");
    }
    this.activeByTunnelId.clear();
    this.wss.close();
  }

  handleAgentConnect(req: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, head: Buffer): void {
    const authHeader = req.headers.authorization;
    const match = typeof authHeader === "string" ? /^Bearer\s+(\S+)$/iu.exec(authHeader) : null;
    const rawToken = match?.[1];
    if (!rawToken) {
      writeSocketHttpError(socket, "401 Unauthorized", "Missing connector bearer token");
      return;
    }

    const tokenHash = sha256Hex(rawToken);
    const claimedTunnelIdHeader = req.headers["x-t3-tunnel-id"];
    const claimedTunnelId =
      typeof claimedTunnelIdHeader === "string" && claimedTunnelIdHeader.length > 0
        ? claimedTunnelIdHeader
        : undefined;

    const allocation = claimedTunnelId
      ? this.db.getAllocationByTunnelId(claimedTunnelId)
      : this.db.getAllocationByConnectorTokenHash(tokenHash);

    if (!allocation || !allocation.connector_token_hash) {
      writeSocketHttpError(socket, "401 Unauthorized", "Unknown tunnel connector");
      return;
    }

    const expectedBuf = Buffer.from(allocation.connector_token_hash, "utf8");
    const actualBuf = Buffer.from(tokenHash, "utf8");
    if (
      expectedBuf.byteLength !== actualBuf.byteLength ||
      !NodeCrypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      writeSocketHttpError(socket, "403 Forbidden", "Invalid connector token");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const previous = this.activeByTunnelId.get(allocation.tunnel_id);
      if (previous) {
        this.activeByTunnelId.delete(allocation.tunnel_id);
        previous.mux.close(1000, "Replaced by newer tunnel connection");
      }

      const nowIso = new Date().toISOString();
      const mux = new RelayTunnelMux(ws, {
        role: "server",
        onClose: () => {
          const current = this.activeByTunnelId.get(allocation.tunnel_id);
          if (current?.mux === mux) {
            this.activeByTunnelId.delete(allocation.tunnel_id);
            this.db.updateAllocationReadyAt(allocation.tunnel_id, null, new Date().toISOString());
          }
        },
      });

      const entry: ActiveTunnelEntry = {
        tunnelId: allocation.tunnel_id,
        environmentId: allocation.environment_id,
        hostname: allocation.hostname,
        mux,
        ws,
        connectedAt: nowIso,
        tokenHash,
      };
      this.activeByTunnelId.set(allocation.tunnel_id, entry);
      this.db.updateAllocationReadyAt(allocation.tunnel_id, nowIso, nowIso);
      mux.sendReady({ hostname: allocation.hostname, tunnelId: allocation.tunnel_id });
      this.onTunnelConnected?.(allocation.environment_id);
    });
  }

  handleTunnelHttpRequest(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    hostname: string,
  ): void {
    const allocation = this.db.getAllocationByHostname(hostname.toLowerCase());
    if (!allocation) {
      writeJson(res, 404, { error: "tunnel_not_found" });
      return;
    }
    const origin = parseAllocationOrigin(allocation);
    if (origin?.transport === "pinned_tls") {
      writeJson(res, 426, {
        error: "pinned_tls_required",
        message: "This environment uses pinned TLS over its WebSocket transport.",
      });
      return;
    }

    const active = this.getActiveTunnel(allocation, allocation.tunnel_id);
    if (!active) {
      writeJson(res, 530, { status: 530, error: "tunnel_offline" });
      return;
    }

    const stream = active.mux.openStream();
    if (!stream) {
      writeJson(res, 503, { error: "tunnel_stream_limit" });
      return;
    }

    const headers: NodeHttp.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    headers.host = allocation.hostname;
    headers["x-forwarded-proto"] = "https";
    headers["x-forwarded-host"] = allocation.hostname;
    headers.connection = "close";

    // Omit `agent` so Node honors `createConnection` and sends over the mux stream instead of TCP.
    const proxyReq = NodeHttp.request(
      {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers,
        createConnection: () => stream as unknown as NodeNet.Socket,
      },
      (proxyRes) => {
        proxyRes.on("error", () => res.destroy());
        proxyRes.on("aborted", () => res.destroy());
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        }
        proxyRes.pipe(res);
      },
    );

    proxyReq.on("error", () => {
      if (!res.headersSent) {
        writeJson(res, 502, { status: 502, error: "origin_unreachable" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      stream.destroy();
    });

    req.on("aborted", () => {
      proxyReq.destroy();
      stream.destroy();
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
        stream.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  handleTunnelUpgrade(
    req: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
    hostname: string,
    pathname: string,
  ): void {
    const allocation = this.db.getAllocationByHostname(hostname.toLowerCase());
    if (!allocation) {
      writeSocketHttpError(socket, "404 Not Found", "Tunnel not found");
      return;
    }
    const origin = parseAllocationOrigin(allocation);
    if (origin?.transport === "pinned_tls" && pathname !== RELAY_PINNED_TLS_PATH) {
      writeSocketHttpError(
        socket,
        "426 Upgrade Required",
        "Pinned TLS requires /api/t3-connect/tls",
      );
      return;
    }

    const active = this.getActiveTunnel(allocation, allocation.tunnel_id);
    if (!active) {
      writeSocketHttpError(socket, "530 Origin Unreachable", "Tunnel connector is offline");
      return;
    }

    const stream = active.mux.openStream();
    if (!stream) {
      writeSocketHttpError(socket, "503 Service Unavailable", "Tunnel stream limit reached");
      return;
    }

    const headerLines: Array<string> = [
      `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion || "1.1"}`,
    ];
    let wroteHost = false;
    let wroteProto = false;
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const value = req.rawHeaders[i + 1]!;
      const lower = name.toLowerCase();
      if (lower === "host") {
        headerLines.push(`Host: ${allocation.hostname}`);
        wroteHost = true;
      } else if (lower === "x-forwarded-proto") {
        headerLines.push("X-Forwarded-Proto: https");
        wroteProto = true;
      } else {
        headerLines.push(`${name}: ${value}`);
      }
    }
    if (!wroteHost) headerLines.push(`Host: ${allocation.hostname}`);
    if (!wroteProto) headerLines.push("X-Forwarded-Proto: https");
    headerLines.push("", "");

    stream.write(headerLines.join("\r\n"));
    if (head.byteLength > 0) {
      stream.write(head);
    }

    socket.pipe(stream);
    stream.pipe(socket);

    const teardown = () => {
      if (!socket.destroyed) socket.destroy();
      if (!stream.destroyed) stream.destroy();
    };
    socket.on("error", teardown);
    stream.on("error", teardown);
    socket.on("close", () => {
      if (!stream.destroyed) stream.end();
    });
    stream.on("close", () => {
      if (!socket.destroyed) socket.end();
    });
  }

  async fetchThroughTunnel(
    tunnelId: string,
    hostname: string,
    input: {
      readonly method: string;
      readonly path: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: Uint8Array | string;
      readonly timeoutMs?: number;
      readonly maxResponseBytes?: number;
    },
  ): Promise<TunnelFetchResult> {
    const allocation = this.db.getAllocationByTunnelId(tunnelId);
    if (allocation && parseAllocationOrigin(allocation)?.transport === "pinned_tls") {
      return { ok: false, reason: "offline", message: "Tunnel requires pinned TLS" };
    }
    const active = this.getActiveTunnel(allocation, tunnelId);
    if (!active) {
      return { ok: false, reason: "offline", message: "Tunnel connector is offline" };
    }
    const stream = active.mux.openStream();
    if (!stream) {
      return { ok: false, reason: "offline", message: "Tunnel stream limit reached" };
    }

    const bodyBuffer =
      input.body === undefined
        ? undefined
        : Buffer.isBuffer(input.body)
          ? input.body
          : typeof input.body === "string"
            ? Buffer.from(input.body, "utf8")
            : Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength);

    const headers: Record<string, string> = {
      ...input.headers,
      host: hostname,
      "x-forwarded-proto": "https",
      connection: "close",
    };
    if (bodyBuffer !== undefined) {
      headers["content-length"] = String(bodyBuffer.byteLength);
    }

    const timeoutMs = input.timeoutMs ?? 15_000;
    const maxResponseBytes = input.maxResponseBytes ?? 2 * 1024 * 1024;

    return new Promise<TunnelFetchResult>((resolve) => {
      let settled = false;
      const finish = (result: TunnelFetchResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      // Omit `agent` so Node honors `createConnection` and routes through `stream`.
      const req = NodeHttp.request(
        {
          method: input.method,
          path: input.path,
          headers,
          createConnection: () => stream as unknown as NodeNet.Socket,
        },
        (res) => {
          const chunks: Array<Buffer> = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxResponseBytes) {
              req.destroy();
              stream.destroy();
              finish({
                ok: false,
                reason: "network",
                message: "Environment response exceeded size limit",
              });
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            finish({
              ok: true,
              status: res.statusCode ?? 502,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
          res.on("error", (error) => {
            finish({ ok: false, reason: "network", message: error.message });
          });
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        stream.destroy();
        finish({ ok: false, reason: "timeout", message: "Managed endpoint request timed out" });
      }, timeoutMs);
      timer.unref?.();

      req.on("error", (error) => {
        stream.destroy();
        finish({ ok: false, reason: "network", message: error.message });
      });

      if (bodyBuffer !== undefined && bodyBuffer.byteLength > 0) {
        req.end(bodyBuffer);
      } else {
        req.end();
      }
    });
  }
}
