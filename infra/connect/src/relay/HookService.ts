// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for webhook delivery IDs and JWT signing.
// oxlint-disable effecttsgo/global-date -- Webhook hold TTL and retry backoffs use wall-clock timestamps.
import { RELAY_HOOK_DELIVERY_HEADER, RELAY_HOOK_DELIVERY_TYP } from "@t3tools/shared/relayJwt";
import * as NodeCrypto from "node:crypto";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase } from "../db.ts";
import type { TunnelHub } from "../tunnel/TunnelHub.ts";
import type { RelayCrypto } from "./RelayCrypto.ts";

const MAX_HOOK_BODY_BYTES = 1024 * 1024;
const MAX_HELD_HOOKS_PER_ENV = 100;
const HELD_HOOK_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_RETRY_ATTEMPTS = 10;
const UNREACHABLE_STATUSES = new Set([502, 503, 504, 530]);

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "content-length",
  "x-t3-relay-delivery",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

function extractForwardedHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!STRIPPED_REQUEST_HEADERS.has(lower)) {
      out[lower] = value;
    }
  });
  return out;
}

function hookJsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export class HookService {
  private readonly config: ConnectConfig;
  private readonly db: ConnectDatabase;
  private readonly crypto: RelayCrypto;
  private readonly tunnelHub: TunnelHub;
  private readonly wakeInFlight = new Set<string>();

  constructor(options: {
    readonly config: ConnectConfig;
    readonly db: ConnectDatabase;
    readonly crypto: RelayCrypto;
    readonly tunnelHub: TunnelHub;
  }) {
    this.config = options.config;
    this.db = options.db;
    this.crypto = options.crypto;
    this.tunnelHub = options.tunnelHub;
  }

  async forwardHook(
    request: Request,
    params: {
      readonly endpointKey: string;
      readonly hookId: string;
      readonly token: string;
    },
  ): Promise<Response> {
    const endpointKey = params.endpointKey.toLowerCase();
    const allocation = this.db.getAllocationByEndpointKey(endpointKey);
    if (!allocation) {
      return hookJsonError(404, "unknown_endpoint");
    }

    const hookPath = encodeURIComponent(params.hookId);
    const tokenPath = encodeURIComponent(params.token);

    let bodyBytes: Uint8Array;
    if (request.method === "GET") {
      bodyBytes = new Uint8Array(0);
    } else {
      const contentLengthHeader = request.headers.get("content-length");
      if (contentLengthHeader && Number(contentLengthHeader) > MAX_HOOK_BODY_BYTES) {
        return hookJsonError(413, "payload_too_large");
      }
      const rawBuf = new Uint8Array(await request.arrayBuffer());
      if (rawBuf.byteLength > MAX_HOOK_BODY_BYTES) {
        return hookJsonError(413, "payload_too_large");
      }
      bodyBytes = rawBuf;
    }

    const nowMs = Date.now();
    const receivedAt = new Date(nowMs).toISOString();
    const nowSec = Math.floor(nowMs / 1_000);
    const deliveryId = NodeCrypto.randomUUID();
    const deliveryProof = await this.crypto.signCloudMintJwt(RELAY_HOOK_DELIVERY_TYP, {
      iss: this.config.publicUrl,
      aud: `t3-env:${allocation.environment_id}`,
      sub: allocation.environment_id,
      jti: NodeCrypto.randomUUID(),
      iat: nowSec,
      exp: nowSec + 3600,
      environmentId: allocation.environment_id,
      deliveryId,
      receivedAt,
      hookId: params.hookId,
    });

    const url = new URL(request.url);
    const query = url.search.replace(/^\?/u, "");
    const targetPath = `/api/hooks/${hookPath}/${tokenPath}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      ...extractForwardedHeaders(request.headers),
      [RELAY_HOOK_DELIVERY_HEADER]: deliveryProof,
    };

    const fetched = await this.tunnelHub.fetchThroughTunnel(
      allocation.tunnel_id,
      allocation.hostname,
      {
        method: request.method,
        path: targetPath,
        headers,
        ...(bodyBytes.byteLength > 0 ? { body: bodyBytes } : {}),
        timeoutMs: 15_000,
      },
    );

    const holdOrFail = (status: 503 | 504, error: string): Response => {
      const links = this.db.listEnvironmentLinksByEnvironment(allocation.environment_id);
      const holdWhileOffline = links.some((link) => link.hold_webhooks_while_offline === 1);
      if (!holdWhileOffline) {
        return hookJsonError(status, error);
      }
      this.db.pruneExpiredHeldHooks(new Date(Date.now() - HELD_HOOK_TTL_MS).toISOString());
      if (
        this.db.countHeldHooksForEnvironment(allocation.environment_id) >= MAX_HELD_HOOKS_PER_ENV
      ) {
        return hookJsonError(503, "inbox_full");
      }
      this.db.insertHeldHook({
        id: deliveryId,
        environment_id: allocation.environment_id,
        endpoint_key: endpointKey,
        raw_hook_id: hookPath,
        raw_token: tokenPath,
        method: request.method,
        query,
        headers_json: JSON.stringify(headers),
        body: bodyBytes,
        received_at: receivedAt,
        attempts: 0,
        next_attempt_at: Date.now(),
      });
      return new Response(JSON.stringify({ queued: true }), {
        status: 202,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    };

    if (!fetched.ok) {
      return holdOrFail(
        fetched.reason === "timeout" ? 504 : 503,
        fetched.reason === "timeout" ? "environment_timeout" : "environment_unavailable",
      );
    }
    if (UNREACHABLE_STATUSES.has(fetched.status)) {
      return holdOrFail(503, "environment_unavailable");
    }

    const responseHeaders: Record<string, string> = {
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    };
    const contentType = fetched.headers["content-type"];
    if (typeof contentType === "string" && contentType.length > 0) {
      responseHeaders["content-type"] = contentType;
    }

    return new Response(fetched.body.byteLength > 0 ? new Uint8Array(fetched.body) : null, {
      status: fetched.status,
      headers: responseHeaders,
    });
  }

  async wakeHeldHooks(environmentId: string): Promise<{ readonly pending: boolean }> {
    if (this.wakeInFlight.has(environmentId)) {
      return {
        pending: this.db.countHeldHooksForEnvironment(environmentId) > 0,
      };
    }
    this.wakeInFlight.add(environmentId);
    try {
      const allocation = this.db.getAllocationByEnvironment(environmentId);
      if (!allocation || !this.tunnelHub.isTunnelConnected(allocation.tunnel_id)) {
        return {
          pending: this.db.countHeldHooksForEnvironment(environmentId) > 0,
        };
      }

      const nowMs = Date.now();
      this.db.pruneExpiredHeldHooks(new Date(nowMs - HELD_HOOK_TTL_MS).toISOString());
      const due = this.db.listDueHeldHooks(environmentId, nowMs);

      for (const hook of due) {
        if (!this.tunnelHub.isTunnelConnected(allocation.tunnel_id)) {
          break;
        }
        let parsedHeaders: Record<string, string> = {};
        try {
          parsedHeaders = JSON.parse(hook.headers_json) as Record<string, string>;
        } catch {
          parsedHeaders = {};
        }

        const path = `/api/hooks/${hook.raw_hook_id}/${hook.raw_token}${hook.query ? `?${hook.query}` : ""}`;
        const fetched = await this.tunnelHub.fetchThroughTunnel(
          allocation.tunnel_id,
          allocation.hostname,
          {
            method: hook.method,
            path,
            headers: parsedHeaders,
            ...(hook.body.byteLength > 0 ? { body: hook.body } : {}),
            timeoutMs: 15_000,
          },
        );

        if (fetched.ok && !UNREACHABLE_STATUSES.has(fetched.status) && fetched.status < 500) {
          this.db.deleteHeldHook(hook.id);
          continue;
        }

        const nextAttempt = hook.attempts + 1;
        if (nextAttempt >= MAX_RETRY_ATTEMPTS) {
          this.db.deleteHeldHook(hook.id);
        } else {
          const backoffMs = Math.min(5 * 60_000, 1_000 * 2 ** nextAttempt);
          this.db.rescheduleHeldHook(hook.id, nextAttempt, Date.now() + backoffMs);
        }
      }

      return {
        pending: this.db.countHeldHooksForEnvironment(environmentId) > 0,
      };
    } finally {
      this.wakeInFlight.delete(environmentId);
    }
  }
}
