import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

// oxlint-disable effecttsgo/node-builtin-import -- Integration tests spin up real HTTP, WebSocket, and SQLite servers.
// oxlint-disable effecttsgo/global-fetch -- Integration suite exercises real HTTP endpoints via fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  RELAY_PINNED_TLS_PATH,
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import { oidcSubjectAccountId } from "@t3tools/shared/oidc";
import {
  RELAY_ACTIVITY_PUBLISH_TYP,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_HOOK_DELIVERY_HEADER,
  RELAY_HOOK_DELIVERY_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "@t3tools/shared/relayJwt";
import * as jose from "jose";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { WebSocket, WebSocketServer } from "ws";

import { connectRelayTunnel } from "../../../apps/server/src/cloud/RelayTunnelClient.ts";
import { loadConnectConfig } from "./config.ts";
import type { ApnsPushDispatch, FcmDispatchInput } from "./relay/PushService.ts";
import { sha256Base64Url, sha256Hex } from "./relay/RelayCrypto.ts";
import { createConnectServer, type ConnectServerHandle } from "./server.ts";

const TEST_NOW_MS = 1796644800000;
const TEST_NOW_SEC = Math.floor(TEST_NOW_MS / 1_000);
const TEST_NOW_ISO = "2026-12-07T12:00:00.000Z";
const TEST_EXPIRES_ISO = "2026-12-07T12:05:00.000Z";

class CookieJar {
  private readonly cookies = new Map<string, string>();

  capture(res: Response): void {
    const rawList = res.headers.getSetCookie?.() ?? [];
    for (const raw of rawList) {
      const firstPart = raw.split(";")[0] ?? "";
      const eq = firstPart.indexOf("=");
      if (eq <= 0) continue;
      const name = firstPart.slice(0, eq).trim();
      const val = firstPart.slice(eq + 1).trim();
      if (val.length === 0) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  headerValue(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function readHiddenField(html: string, name: string): string {
  const regex = new RegExp(`name="${name}" value="([^"]*)"`, "u");
  const match = regex.exec(html);
  if (!match?.[1]) {
    throw new Error(`Missing hidden field ${name}`);
  }
  return match[1];
}

async function createMockEnvironmentUpstream(input: {
  readonly environmentId: string;
  readonly relayPublicUrl: string;
}) {
  const envKeys = NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
  const envPrivateKey = await jose.importPKCS8(envKeys.privateKey, "EdDSA");
  let cloudMintPublicKey: Awaited<ReturnType<typeof jose.importSPKI>> | null = null;
  const receivedHooks: Array<{
    readonly hookId: string;
    readonly token: string;
    readonly deliveryId: string;
    readonly body: string;
  }> = [];
  let hookWaiter: { readonly targetCount: number; readonly resolve: () => void } | null = null;
  let releaseStream!: () => void;
  const streamReleasePromise = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket, req) => {
    socket.on("message", (data) => {
      socket.send(`ws-echo:${req.url ?? ""}:${Buffer.from(data as Buffer).toString("utf8")}`);
    });
  });

  const server = NodeHttp.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "POST" && url.pathname === "/echo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            host: req.headers.host,
            proto: req.headers["x-forwarded-proto"],
            body: rawBody,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/stream") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.write("chunk-1\n");
        await streamReleasePromise;
        res.end("chunk-2\n");
        return;
      }

      if (req.method === "GET" && url.pathname === "/incomplete") {
        res.writeHead(200, { "content-length": "100" });
        res.end("partial body");
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/t3-connect/health") {
        const { proof } = JSON.parse(rawBody) as { proof: string };
        if (!cloudMintPublicKey) {
          res.writeHead(500);
          res.end();
          return;
        }
        const { payload } = await jose.jwtVerify(proof, cloudMintPublicKey, {
          algorithms: ["EdDSA"],
          typ: RELAY_HEALTH_REQUEST_TYP,
          issuer: input.relayPublicUrl,
          audience: `t3-env:${input.environmentId}`,
        });
        const checkedAt = TEST_NOW_ISO;
        const descriptor = {
          environmentId: input.environmentId,
          label: "Workstation",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { mcpApprovalCodes: true },
        };
        const responseProof = await new jose.SignJWT({
          environmentId: input.environmentId,
          requestNonce: String(payload.nonce),
          status: "online",
          descriptor,
          checkedAt,
        })
          .setProtectedHeader({ alg: "EdDSA", typ: RELAY_HEALTH_RESPONSE_TYP })
          .setIssuer(`t3-env:${input.environmentId}`)
          .setAudience(input.relayPublicUrl)
          .setSubject(input.environmentId)
          .setJti(NodeCrypto.randomUUID())
          .setIssuedAt(TEST_NOW_SEC)
          .setExpirationTime(TEST_NOW_SEC + 60)
          .sign(envPrivateKey);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            environmentId: input.environmentId,
            status: "online",
            descriptor,
            checkedAt,
            proof: responseProof,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/t3-connect/mint-credential") {
        const { proof } = JSON.parse(rawBody) as { proof: string };
        if (!cloudMintPublicKey) {
          res.writeHead(500);
          res.end();
          return;
        }
        const { payload } = await jose.jwtVerify(proof, cloudMintPublicKey, {
          algorithms: ["EdDSA"],
          typ: RELAY_MINT_REQUEST_TYP,
          issuer: input.relayPublicUrl,
          audience: `t3-env:${input.environmentId}`,
        });
        const credential = `env-session-${NodeCrypto.randomUUID()}`;
        const expiresAt = TEST_EXPIRES_ISO;
        const mintProof = await new jose.SignJWT({
          environmentId: input.environmentId,
          clientProofKeyThumbprint: String(payload.clientProofKeyThumbprint),
          requestNonce: String(payload.nonce),
          credential,
        })
          .setProtectedHeader({ alg: "EdDSA", typ: RELAY_MINT_RESPONSE_TYP })
          .setIssuer(`t3-env:${input.environmentId}`)
          .setAudience(input.relayPublicUrl)
          .setSubject(input.environmentId)
          .setJti(NodeCrypto.randomUUID())
          .setIssuedAt(TEST_NOW_SEC)
          .setExpirationTime(TEST_NOW_SEC + 60)
          .sign(envPrivateKey);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ credential, expiresAt, proof: mintProof }));
        return;
      }

      const hookMatch = /^\/api\/hooks\/([^/]+)\/([^/]+)$/u.exec(url.pathname);
      if (hookMatch && cloudMintPublicKey) {
        const deliveryHeader = req.headers[RELAY_HOOK_DELIVERY_HEADER];
        if (typeof deliveryHeader !== "string") {
          res.writeHead(401);
          res.end(JSON.stringify({ error: "missing_delivery_jwt" }));
          return;
        }
        const { payload } = await jose.jwtVerify(deliveryHeader, cloudMintPublicKey, {
          algorithms: ["EdDSA"],
          typ: RELAY_HOOK_DELIVERY_TYP,
          issuer: input.relayPublicUrl,
          audience: `t3-env:${input.environmentId}`,
        });
        receivedHooks.push({
          hookId: decodeURIComponent(hookMatch[1]!),
          token: hookMatch[2]!,
          deliveryId: String(payload.deliveryId),
          body: rawBody,
        });
        if (hookWaiter && receivedHooks.length >= hookWaiter.targetCount) {
          const waiter = hookWaiter;
          hookWaiter = null;
          waiter.resolve();
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, deliveryId: payload.deliveryId }));
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    })();
  });

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", () => {
      const addr = server.address() as NodeNet.AddressInfo;
      resolve(addr.port);
    });
  });

  return {
    port,
    publicKeyPem: envKeys.publicKey,
    receivedHooks,
    setCloudMintPublicKey: async (pem: string) => {
      cloudMintPublicKey = await jose.importSPKI(pem, "EdDSA");
    },
    signProof: async (typ: string, payload: jose.JWTPayload) =>
      new jose.SignJWT(payload)
        .setProtectedHeader({ alg: "EdDSA", typ })
        .setIssuer(`t3-env:${input.environmentId}`)
        .setAudience(input.relayPublicUrl)
        .setSubject(input.environmentId)
        .setJti(NodeCrypto.randomUUID())
        .setIssuedAt(TEST_NOW_SEC)
        .setExpirationTime(TEST_NOW_SEC + 120)
        .sign(envPrivateKey),
    releaseStream: () => releaseStream(),
    waitForHookCount: (targetCount: number) =>
      receivedHooks.length >= targetCount
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            hookWaiter = { targetCount, resolve };
          }),
    close: async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function connectTestTunnel(options: {
  readonly server: ConnectServerHandle;
  readonly serverPort: number;
  readonly connectorToken: string;
  readonly tunnelId: string;
  readonly upstreamPort: number;
  readonly transport?: "pinned_tls";
}) {
  const closed = new Promise<void>((resolve) => {
    options.server.server.once("upgrade", (_request, socket) => {
      socket.once("close", () => resolve());
    });
  });
  let resolveReady!: (info: { readonly hostname: string; readonly tunnelId: string }) => void;
  const ready = new Promise<{ readonly hostname: string; readonly tunnelId: string }>((resolve) => {
    resolveReady = resolve;
  });
  const connector = connectRelayTunnel({
    relayUrl: `http://127.0.0.1:${options.serverPort}`,
    config: {
      providerKind: "t3_relay",
      connectorToken: options.connectorToken,
      tunnelId: options.tunnelId,
      ...(options.transport ? { transport: options.transport } : {}),
    },
    origin: { localHttpHost: "[::1]", localHttpPort: options.upstreamPort },
    onConnected: resolveReady,
  });
  return {
    readyInfo: await ready,
    close: () => {
      connector.stop();
      return closed;
    },
  };
}

describe("self-hosted Connect server end-to-end", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TEST_NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("supports OIDC, DPoP, t3_relay tunneling, health/mint, webhooks, push, and hosted web", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-connect-e2e-"));
    const webDistDir = NodePath.join(tmpDir, "web-dist");
    await NodeFSP.mkdir(NodePath.join(webDistDir, "assets"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(webDistDir, "index.html"),
      "<html><body>T3 Web</body></html>",
    );
    await NodeFSP.writeFile(NodePath.join(webDistDir, "assets", "app.js"), "console.log('ok');");
    await NodeFSP.writeFile(NodePath.join(tmpDir, "private.txt"), "private fixture");
    await NodeFSP.symlink(
      NodePath.join(tmpDir, "private.txt"),
      NodePath.join(webDistDir, "assets", "private.txt"),
    );

    const apnsSent: Array<ApnsPushDispatch> = [];
    const fcmSent: Array<FcmDispatchInput> = [];

    const preServerConfig = loadConnectConfig({
      CONNECT_HOST: "127.0.0.1",
      CONNECT_PORT: "0",
      CONNECT_PUBLIC_URL: "http://127.0.0.1",
      CONNECT_TUNNEL_BASE_DOMAIN: "tunnels.connect.test",
      CONNECT_DATA_DIR: tmpDir,
      CONNECT_ALLOWED_WEB_ORIGINS: "https://app.connect.test",
      CONNECT_HOSTED_APP_HOST: "app.connect.test",
      CONNECT_WEB_DIST_DIR: webDistDir,
    });

    const server = await createConnectServer(preServerConfig, {
      pushTransport: {
        sendApns: async (dispatch) => {
          apnsSent.push(dispatch);
          return { ok: true, status: 200, reason: null, apnsId: "apns-1" };
        },
        sendFcm: async (dispatch) => {
          fcmSent.push(dispatch);
          return { unregistered: false };
        },
      },
    });
    const bound = await server.listen();
    const baseUrl = `http://127.0.0.1:${bound.port}`;
    // Update publicUrl on live config view to include the ephemeral port for OIDC + DPoP URIs.
    (server.config as { publicUrl: string }).publicUrl = baseUrl;

    const envId = EnvironmentId.make("env-e2e-1");
    const mockEnv = await createMockEnvironmentUpstream({
      environmentId: envId,
      relayPublicUrl: baseUrl,
    });

    try {
      // 1. Health & Metadata discovery
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true, service: "relay" });

      const preflight = await fetch(`${baseUrl}/v1/environments`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.connect.test",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization,b3,traceparent",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.connect.test");
      expect(preflight.headers.get("access-control-allow-headers")?.split(", ")).toEqual(
        expect.arrayContaining(["authorization", "b3", "traceparent"]),
      );

      const authServerMeta = (await (
        await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
      ).json()) as { managed_endpoint_provider?: string; issuer: string };
      expect(authServerMeta.managed_endpoint_provider).toBe("t3_relay");
      expect(authServerMeta.issuer).toBe(baseUrl);

      const oidcMeta = (await (
        await fetch(`${baseUrl}/.well-known/openid-configuration`)
      ).json()) as { issuer: string; jwks_uri: string };
      expect(oidcMeta.issuer).toBe(baseUrl);
      const jwks = (await (await fetch(oidcMeta.jwks_uri)).json()) as { keys: Array<jose.JWK> };
      expect(jwks.keys).toHaveLength(1);

      // 2. Invite-only signup + OIDC Authorization Code PKCE + Refresh Rotation
      const inviteToken = "invite-secret-token";
      server.db.createInvite({
        token_hash: sha256Hex(inviteToken),
        created_at: TEST_NOW_ISO,
        expires_at: TEST_EXPIRES_ISO,
        used_at: null,
      });

      const jar = new CookieJar();
      const disallowedSignup = await fetch(`${baseUrl}/oauth/signup`);
      expect(await disallowedSignup.text()).toContain("Registration disabled");

      const signupGet = await fetch(`${baseUrl}/oauth/signup?invite=${inviteToken}`);
      jar.capture(signupGet);
      const signupCsrf = readHiddenField(await signupGet.text(), "_csrf");
      const signupPost = await fetch(`${baseUrl}/oauth/signup`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: jar.headerValue(),
        },
        body: new URLSearchParams({
          _csrf: signupCsrf,
          invite: inviteToken,
          name: "Alice",
          email: "alice@example.test",
          password: "correct-horse-battery",
        }),
      });
      jar.capture(signupPost);
      expect(signupPost.status).toBe(200);
      expect(await signupPost.text()).toContain("Account created");

      // PKCE authorize using session cookie
      const codeVerifier = "verifier-secret-string-for-pkce-check-0123456789";
      const codeChallenge = sha256Base64Url(codeVerifier);
      const redirectUri = "http://127.0.0.1:41234/oidc/callback";
      const authorizeUrl = `${baseUrl}/oauth/authorize?response_type=code&client_id=t3-connect-web&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&scope=${encodeURIComponent("openid profile email offline_access")}&state=xyz&nonce=n1`;
      const authorizeOptions = {
        headers: { cookie: jar.headerValue() },
        redirect: "manual",
      } as const;
      const forcedLogin = await fetch(`${authorizeUrl}&prompt=login`, authorizeOptions);
      expect(forcedLogin.status).toBe(200);
      expect(await forcedLogin.text()).toContain('type="password"');
      const authRes = await fetch(authorizeUrl, authorizeOptions);
      expect(authRes.status).toBe(302);
      const redirectLocation = new URL(authRes.headers.get("location")!);
      expect(redirectLocation.searchParams.get("state")).toBe("xyz");
      const authCode = redirectLocation.searchParams.get("code")!;

      const tokenRes1 = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          redirect_uri: redirectUri,
          client_id: "t3-connect-web",
          code_verifier: codeVerifier,
        }),
      });
      expect(tokenRes1.status).toBe(200);
      const tokens1 = (await tokenRes1.json()) as {
        access_token: string;
        id_token: string;
        refresh_token: string;
      };
      expect(tokens1.access_token).toBeTruthy();
      expect(tokens1.id_token).toBeTruthy();

      const idTokenUserInfo = await fetch(`${baseUrl}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${tokens1.id_token}` },
      });
      expect(idTokenUserInfo.status).toBe(401);

      const userinfo = (await (
        await fetch(`${baseUrl}/oauth/userinfo`, {
          headers: { authorization: `Bearer ${tokens1.access_token}` },
        })
      ).json()) as { sub: string; email: string };
      expect(userinfo.email).toBe("alice@example.test");
      const expectedAccountId = oidcSubjectAccountId(baseUrl, userinfo.sub);

      // Refresh rotation + reuse detection
      const refresh = (refreshToken: string) =>
        fetch(`${baseUrl}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: "t3-connect-web",
          }),
        });
      const concurrentRefreshes = await Promise.all([
        refresh(tokens1.refresh_token),
        refresh(tokens1.refresh_token),
      ]);
      expect(concurrentRefreshes.map(({ status }) => status).sort()).toEqual([200, 400]);
      const rotated = concurrentRefreshes.find((response) => response.ok)!;
      const tokens2 = (await rotated.json()) as { refresh_token: string; access_token: string };
      // Family invalidated: even tokens2.refresh_token must now fail.
      const revokedFamilyRes = await refresh(tokens2.refresh_token);
      expect(revokedFamilyRes.status).toBe(400);

      // RFC 8628 Device code flow
      const dcStart = (await (
        await fetch(`${baseUrl}/oauth/device/code`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: "t3-connect-cli" }),
        })
      ).json()) as { device_code: string; user_code: string };
      const pendingPoll = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: dcStart.device_code,
          client_id: "t3-connect-cli",
        }),
      });
      expect(await pendingPoll.json()).toMatchObject({ error: "authorization_pending" });

      const devicePage = await fetch(`${baseUrl}/oauth/device?user_code=${dcStart.user_code}`, {
        headers: { cookie: jar.headerValue() },
      });
      jar.capture(devicePage);
      const deviceCsrf = readHiddenField(await devicePage.text(), "_csrf");
      const approveRes = await fetch(`${baseUrl}/oauth/device`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: jar.headerValue(),
        },
        body: new URLSearchParams({
          _csrf: deviceCsrf,
          user_code: dcStart.user_code,
          decision: "approve",
        }),
      });
      expect(await approveRes.text()).toContain("Device authorized");

      const approvedPoll = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: dcStart.device_code,
          client_id: "t3-connect-cli",
        }),
      });
      expect(approvedPoll.status).toBe(200);
      const oidcBearer = ((await approvedPoll.json()) as { access_token: string }).access_token;

      // 3. DPoP Token Exchange + jti replay rejection
      const dpopKeyPair = await jose.generateKeyPair("ES256");
      const dpopPublicJwk = await jose.exportJWK(dpopKeyPair.publicKey);
      const signDpopProof = async (input: {
        readonly method: string;
        readonly url: string;
        readonly accessToken?: string;
        readonly jti?: string;
      }) => {
        const claims: jose.JWTPayload = {
          htm: input.method,
          htu: input.url,
          jti: input.jti ?? NodeCrypto.randomUUID(),
          iat: TEST_NOW_SEC,
          ...(input.accessToken ? { ath: sha256Base64Url(input.accessToken) } : {}),
        };
        return new jose.SignJWT(claims)
          .setProtectedHeader({ alg: "ES256", typ: "dpop+jwt", jwk: dpopPublicJwk })
          .sign(dpopKeyPair.privateKey);
      };

      const fixedJti = "fixed-dpop-jti-1";
      const dpopProof1 = await signDpopProof({
        method: "POST",
        url: `${baseUrl}/v1/client/dpop-token`,
        jti: fixedJti,
      });
      const exchangeRes = await fetch(`${baseUrl}/v1/client/dpop-token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: dpopProof1,
        },
        body: new URLSearchParams({
          grant_type: RelayDpopTokenExchangeGrantType,
          subject_token: oidcBearer,
          subject_token_type: RelayJwtSubjectTokenType,
          requested_token_type: RelayAccessTokenType,
          resource: baseUrl,
          scope: `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope} ${RelayMobileRegistrationScope}`,
          client_id: "t3-web",
        }),
      });
      expect(exchangeRes.status).toBe(200);
      const dpopToken = ((await exchangeRes.json()) as { access_token: string }).access_token;

      // Replay rejected
      const replayDpopRes = await fetch(`${baseUrl}/v1/client/dpop-token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          dpop: dpopProof1,
        },
        body: new URLSearchParams({
          grant_type: RelayDpopTokenExchangeGrantType,
          subject_token: oidcBearer,
          subject_token_type: RelayJwtSubjectTokenType,
          requested_token_type: RelayAccessTokenType,
          resource: baseUrl,
          scope: RelayEnvironmentStatusScope,
          client_id: "t3-web",
        }),
      });
      expect(replayDpopRes.status).toBe(401);

      // 4. Environment Challenge + Link
      const challengeRes = await fetch(`${baseUrl}/v1/client/environment-link-challenges`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${oidcBearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled: true,
        }),
      });
      expect(challengeRes.status).toBe(200);
      const challengeData = (await challengeRes.json()) as {
        challenge: string;
        providerKind: string;
      };
      expect(challengeData.providerKind).toBe("t3_relay");

      const linkProof = await mockEnv.signProof(RELAY_LINK_PROOF_TYP, {
        challenge: challengeData.challenge,
        descriptor: {
          environmentId: envId,
          label: "Workstation",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { mcpApprovalCodes: true },
        },
        environmentId: envId,
        environmentPublicKey: mockEnv.publicKeyPem,
        endpoint: {
          httpBaseUrl: `http://[::1]:${mockEnv.port}`,
          wsBaseUrl: `ws://[::1]:${mockEnv.port}`,
          providerKind: "t3_relay",
        },
        origin: { localHttpHost: "[::1]", localHttpPort: mockEnv.port },
        scopes: ["agent_activity_notifications", "managed_tunnels"],
      });

      const linkRes = await fetch(`${baseUrl}/v1/client/environment-links`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${oidcBearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          proof: linkProof,
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled: true,
        }),
      });
      expect(linkRes.status).toBe(200);
      const linkBody = (await linkRes.json()) as {
        cloudUserId: string;
        environmentCredential: string;
        cloudMintPublicKey: string;
        endpoint: { httpBaseUrl: string; wsBaseUrl: string; providerKind: string };
        endpointRuntime: {
          providerKind: string;
          connectorToken: string;
          tunnelId: string;
          tunnelName: string;
        };
      };
      expect(linkBody.cloudUserId).toBe(expectedAccountId);
      expect(linkBody.endpoint.providerKind).toBe("t3_relay");
      expect(linkBody.endpointRuntime.providerKind).toBe("t3_relay");
      expect(linkBody.endpointRuntime.tunnelName).toMatch(/^t3relay-[0-9a-f]{16}$/u);
      const tunnelHostname = new URL(linkBody.endpoint.httpBaseUrl).hostname;
      const endpointKey = linkBody.endpointRuntime.tunnelName.split("-").at(-1)!;
      await mockEnv.setCloudMintPublicKey(linkBody.cloudMintPublicKey);

      // Before tunnel connects -> status offline & proxy 530
      const offlineStatusRes = await fetch(`${baseUrl}/v1/environments/${envId}/status`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/environments/${envId}/status`,
            accessToken: dpopToken,
          }),
        },
      });
      expect(await offlineStatusRes.json()).toMatchObject({ status: "offline" });

      // Send raw HTTP request with Host: <tunnelHostname> while offline -> 530
      const offlineProxyRes = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: bound.port,
            path: "/echo",
            method: "POST",
            headers: { host: tunnelHostname, "content-length": "2" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end("hi");
      });
      expect(offlineProxyRes).toBe(530);

      // 5. Connect real tunnel + test HTTP, streaming, WS, status, connect
      let tunnel = await connectTestTunnel({
        server,
        serverPort: bound.port,
        connectorToken: linkBody.endpointRuntime.connectorToken,
        tunnelId: linkBody.endpointRuntime.tunnelId,
        upstreamPort: mockEnv.port,
      });
      expect(tunnel.readyInfo.hostname).toBe(tunnelHostname);

      const proxyEcho = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: bound.port,
            path: "/echo",
            method: "POST",
            headers: { host: tunnelHostname, "content-length": "5" },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end("hello");
      });
      expect(proxyEcho.status).toBe(200);
      expect(JSON.parse(proxyEcho.body)).toEqual({
        host: tunnelHostname,
        proto: "https",
        body: "hello",
      });

      const incomplete = await new Promise<boolean>((resolve, reject) => {
        const request = NodeHttp.get(
          `${baseUrl}/incomplete`,
          { headers: { host: tunnelHostname } },
          (response) => {
            response.on("error", () => {});
            response.on("close", () => resolve(response.complete));
            response.resume();
          },
        );
        request.on("error", reject);
      });
      expect(incomplete).toBe(false);

      const streamResult = await new Promise<string>((resolve, reject) => {
        const req = NodeHttp.get(
          {
            host: "127.0.0.1",
            port: bound.port,
            path: "/stream",
            headers: { host: tunnelHostname },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            let released = false;
            res.on("data", (c: Buffer) => {
              chunks.push(c);
              if (!released) {
                released = true;
                mockEnv.releaseStream();
              }
            });
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          },
        );
        req.on("error", reject);
      });
      expect(streamResult).toBe("chunk-1\nchunk-2\n");

      const wsEcho = await new Promise<string>((resolve, reject) => {
        const clientWs = new WebSocket(`ws://127.0.0.1:${bound.port}/ws?q=1`, {
          headers: { host: tunnelHostname },
        });
        clientWs.once("open", () => clientWs.send("ping-frame"));
        clientWs.once("message", (msg) => {
          const text = Buffer.from(msg as Buffer).toString("utf8");
          clientWs.close();
          resolve(text);
        });
        clientWs.once("error", reject);
      });
      expect(wsEcho).toBe("ws-echo:/ws?q=1:ping-frame");

      // Status & Mint Credential
      const onlineStatusRes = await fetch(`${baseUrl}/v1/environments/${envId}/status`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/environments/${envId}/status`,
            accessToken: dpopToken,
          }),
        },
      });
      expect(onlineStatusRes.status).toBe(200);
      expect(await onlineStatusRes.json()).toMatchObject({ status: "online" });

      const dpopThumbprint = await jose.calculateJwkThumbprint(dpopPublicJwk, "sha256");
      const connectEnvRes = await fetch(`${baseUrl}/v1/environments/${envId}/connect`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/environments/${envId}/connect`,
            accessToken: dpopToken,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ clientProofKeyThumbprint: dpopThumbprint }),
      });
      expect(connectEnvRes.status).toBe(200);
      const minted = (await connectEnvRes.json()) as { credential: string };
      expect(minted.credential).toContain("env-session-");

      // 6. Webhooks: immediate forwarding + offline holding + auto-wake on reconnect
      const hookUrl = `${baseUrl}/v1/hooks/${endpointKey}/hook%2F1/tok123?a=1`;
      const hookOnlineRes = await fetch(hookUrl, { method: "POST", body: "payload-1" });
      expect(hookOnlineRes.status).toBe(200);
      expect(mockEnv.receivedHooks).toHaveLength(1);
      expect(mockEnv.receivedHooks[0]!.hookId).toBe("hook/1");
      expect(mockEnv.receivedHooks[0]!.body).toBe("payload-1");

      const prefRes = await fetch(`${baseUrl}/v1/environments/${envId}/link-preferences`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${linkBody.environmentCredential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ holdWebhooksWhileOffline: true }),
      });
      expect(prefRes.status).toBe(200);

      await tunnel.close();

      const hookOfflineRes = await fetch(hookUrl, { method: "POST", body: "payload-held" });
      expect(hookOfflineRes.status).toBe(202);
      expect(await hookOfflineRes.json()).toEqual({ queued: true });

      const heldHookDelivered = mockEnv.waitForHookCount(2);
      tunnel = await connectTestTunnel({
        server,
        serverPort: bound.port,
        connectorToken: linkBody.endpointRuntime.connectorToken,
        tunnelId: linkBody.endpointRuntime.tunnelId,
        upstreamPort: mockEnv.port,
      });
      await heldHookDelivered;
      expect(mockEnv.receivedHooks).toHaveLength(2);
      expect(mockEnv.receivedHooks[1]!.body).toBe("payload-held");

      // 7. Mobile push + Live Activity
      const regIos = await fetch(`${baseUrl}/v1/mobile/devices`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/mobile/devices`,
            accessToken: dpopToken,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "ios-1",
          label: "My iPhone",
          platform: "ios",
          iosMajorVersion: 18,
          pushToken: "apns-alert-tok",
          bundleId: "com.t3tools.t3code",
          preferences: {
            liveActivitiesEnabled: true,
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
        }),
      });
      expect(regIos.status).toBe(200);

      const regLive = await fetch(`${baseUrl}/v1/mobile/live-activities`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/mobile/live-activities`,
            accessToken: dpopToken,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "ios-1",
          activityPushToken: "apns-la-tok",
        }),
      });
      expect(regLive.status).toBe(200);

      const regAndroid = await fetch(`${baseUrl}/v1/mobile/devices`, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: `${baseUrl}/v1/mobile/devices`,
            accessToken: dpopToken,
          }),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "android-1",
          label: "Pixel",
          platform: "android",
          androidApiLevel: 35,
          appVersion: "2.5.0",
          pushToken: "fcm-tok",
          preferences: {
            liveActivitiesEnabled: true,
            notificationsEnabled: true,
            notifyOnApproval: true,
            notifyOnInput: true,
            notifyOnCompletion: true,
            notifyOnFailure: true,
          },
        }),
      });
      expect(regAndroid.status).toBe(200);

      const threadId = ThreadId.make("thread-1");
      const activeState = {
        environmentId: envId,
        threadId,
        projectTitle: "T3 Code",
        threadTitle: "Replace CCloud",
        phase: "waiting_for_approval" as const,
        headline: "Needs approval",
        modelTitle: "Claude",
        updatedAt: TEST_NOW_ISO,
        deepLink: `/projects/p/threads/${threadId}`,
      };
      const actProof = await mockEnv.signProof(RELAY_ACTIVITY_PUBLISH_TYP, {
        environmentId: envId,
        threadId,
        state: activeState,
      });
      const publishRes = await fetch(
        `${baseUrl}/v1/environments/${envId}/threads/${threadId}/agent-activity`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${linkBody.environmentCredential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ state: activeState, proof: actProof }),
        },
      );
      expect(publishRes.status).toBe(200);
      expect(apnsSent.some((p) => p.pushType === "liveactivity")).toBe(true);
      expect(apnsSent.some((p) => p.pushType === "alert")).toBe(true);
      expect(fcmSent).toHaveLength(1);
      expect(fcmSent[0]!.data.alert_title).toBe("Replace CCloud");

      const snapRes = await fetch(`${baseUrl}/v1/mobile/agent-activity`, {
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "GET",
            url: `${baseUrl}/v1/mobile/agent-activity`,
            accessToken: dpopToken,
          }),
        },
      });
      expect(await snapRes.json()).toMatchObject({ aggregate: { activeCount: 1 } });

      // 8. Tunnel recovery + pinned_tls 426 enforcement
      const recoverOrigin = {
        localHttpHost: "[::1]",
        localHttpPort: mockEnv.port,
        transport: "pinned_tls" as const,
      };
      const recoverProof = await mockEnv.signProof(RELAY_MANAGED_TUNNEL_RECOVERY_TYP, {
        action: "recover",
        environmentId: envId,
        cloudUserId: linkBody.cloudUserId,
        origin: recoverOrigin,
      });
      const recoverRes = await fetch(`${baseUrl}/v1/environments/${envId}/tunnel`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${linkBody.environmentCredential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          cloudUserId: linkBody.cloudUserId,
          origin: recoverOrigin,
          proof: recoverProof,
        }),
      });
      expect(recoverRes.status).toBe(200);
      const recoveredBody = (await recoverRes.json()) as {
        endpointRuntime: { connectorToken: string; tunnelId: string };
      };
      expect(recoveredBody.endpointRuntime.connectorToken).not.toBe(
        linkBody.endpointRuntime.connectorToken,
      );

      await tunnel.close();
      tunnel = await connectTestTunnel({
        server,
        serverPort: bound.port,
        connectorToken: recoveredBody.endpointRuntime.connectorToken,
        tunnelId: recoveredBody.endpointRuntime.tunnelId,
        transport: "pinned_tls",
        upstreamPort: mockEnv.port,
      });

      const pinnedHttpStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.get(
          {
            host: "127.0.0.1",
            port: bound.port,
            path: "/echo",
            headers: { host: tunnelHostname },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
      });
      expect(pinnedHttpStatus).toBe(426);

      const pinnedNonTlsWsStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bound.port}/ws`, {
          headers: { host: tunnelHostname },
        });
        ws.on("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        ws.on("error", () => {});
      });
      expect(pinnedNonTlsWsStatus).toBe(426);

      const pinnedTlsWsMessage = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${bound.port}${RELAY_PINNED_TLS_PATH}`, {
          headers: { host: tunnelHostname },
        });
        ws.once("open", () => ws.send("tls-hello"));
        ws.once("message", (m) => {
          const text = Buffer.from(m as Buffer).toString("utf8");
          ws.close();
          resolve(text);
        });
        ws.once("error", reject);
      });
      expect(pinnedTlsWsMessage).toBe(`ws-echo:${RELAY_PINNED_TLS_PATH}:tls-hello`);

      // 9. Hosted web asset serving + path traversal guard
      const getHostedAsset = (path: string) =>
        new Promise<{ status: number; body: string; cache?: string }>((resolve, reject) => {
          const req = NodeHttp.get(
            {
              host: "127.0.0.1",
              port: bound.port,
              path,
              headers: { host: "app.connect.test" },
            },
            (res) => {
              const chunks: Array<Buffer> = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                  ...(res.headers["cache-control"] ? { cache: res.headers["cache-control"] } : {}),
                }),
              );
            },
          );
          req.on("error", reject);
        });
      const webIndexStatus = await getHostedAsset("/");
      expect(webIndexStatus.status).toBe(200);
      expect(webIndexStatus.body).toContain("T3 Web");
      expect(await getHostedAsset("/assets/app.js")).toMatchObject({
        body: "console.log('ok');",
        cache: "public, max-age=31536000, immutable",
      });
      expect(await getHostedAsset("/assets/private.txt")).toMatchObject({
        body: webIndexStatus.body,
        cache: "no-cache",
      });

      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.get(
          {
            host: "127.0.0.1",
            port: bound.port,
            path: "/%2e%2e/%2e%2e/package.json",
            headers: { host: "app.connect.test" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
      });
      expect(traversalStatus).toBe(403);

      for (const [path, expectedStatus] of [
        ["/.well-known/openid-configuration", 404],
        ["/health", 200],
      ] as const) {
        const status = await new Promise<number | undefined>((resolve, reject) => {
          const request = NodeHttp.get(
            `${baseUrl}${path}`,
            {
              headers: { host: "extra.layer.tunnels.connect.test" },
            },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          );
          request.on("error", reject);
        });
        expect(status).toBe(expectedStatus);
      }

      const loginJar = new CookieJar();
      let login = await fetch(`${baseUrl}/oauth/login`);
      const postLogin = async (password: string) => {
        loginJar.capture(login);
        const csrf = readHiddenField(await login.text(), "_csrf");
        login = await fetch(`${baseUrl}/oauth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie: loginJar.headerValue(),
          },
          body: new URLSearchParams({ _csrf: csrf, email: "alice@example.test", password }),
        });
        return login;
      };
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await postLogin("incorrect-password")).status).toBe(200);
      }
      const limitedLogin = await postLogin("correct-horse-battery");
      expect(limitedLogin.status).toBe(429);
      expect(limitedLogin.headers.get("retry-after")).toBe("60");

      const buildLinkWithoutActivity = async (managedTunnelsEnabled: boolean) => {
        const capabilities = {
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled,
        };
        const linkChallenge = server.environments.createLinkChallenge(
          expectedAccountId,
          capabilities,
        );
        const proof = await mockEnv.signProof(RELAY_LINK_PROOF_TYP, {
          challenge: linkChallenge.challenge,
          descriptor: {
            environmentId: envId,
            label: "Workstation",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { mcpApprovalCodes: true },
          },
          environmentId: envId,
          environmentPublicKey: mockEnv.publicKeyPem,
          endpoint: {
            httpBaseUrl: `http://[::1]:${mockEnv.port}`,
            wsBaseUrl: `ws://[::1]:${mockEnv.port}`,
            providerKind: linkChallenge.providerKind,
          },
          origin: recoverOrigin,
          scopes: managedTunnelsEnabled ? ["managed_tunnels"] : [],
        });
        return { proof, ...capabilities };
      };
      const linkWithoutActivity = async (managedTunnelsEnabled: boolean) => {
        const response = await fetch(`${baseUrl}/v1/client/environment-links`, {
          method: "POST",
          headers: { authorization: `Bearer ${oidcBearer}`, "content-type": "application/json" },
          body: JSON.stringify(await buildLinkWithoutActivity(managedTunnelsEnabled)),
        });
        expect(response.status).toBe(200);
        return (await response.json()) as {
          endpointRuntime: typeof linkBody.endpointRuntime | null;
        };
      };
      expect((await linkWithoutActivity(false)).endpointRuntime).toBeNull();
      expect(server.db.getAllocationByEnvironment(envId)?.connector_token_hash).toBeNull();
      expect(server.tunnelHub.getActiveTunnelCount()).toBe(0);
      expect(
        server.environments.listEnvironments(expectedAccountId).environments[0],
      ).not.toHaveProperty("transport");
      await tunnel.close();
      const pinnedLink = await linkWithoutActivity(true);
      expect(pinnedLink.endpointRuntime).toMatchObject({ transport: "pinned_tls" });
      tunnel = await connectTestTunnel({
        server,
        serverPort: bound.port,
        connectorToken: pinnedLink.endpointRuntime!.connectorToken,
        tunnelId: pinnedLink.endpointRuntime!.tunnelId,
        transport: "pinned_tls",
        upstreamPort: mockEnv.port,
      });

      const pendingEnrollment = await buildLinkWithoutActivity(true);
      const registrationInput = {
        cloudUserId: expectedAccountId,
        tunnelId: pinnedLink.endpointRuntime!.tunnelId,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: mockEnv.port },
      };
      const pendingRegistration = {
        ...registrationInput,
        proof: await mockEnv.signProof(RELAY_MANAGED_TUNNEL_RECOVERY_TYP, {
          ...registrationInput,
          action: "register",
          environmentId: envId,
        }),
      };
      const pinnedLinkRow = server.db.getEnvironmentLinkForUser(expectedAccountId, envId)!;
      const replacementKey = NodeCrypto.generateKeyPairSync("ed25519").publicKey.export({
        format: "pem",
        type: "spki",
      });
      server.db.upsertEnvironmentLink({
        ...pinnedLinkRow,
        environment_public_key: replacementKey.toString(),
      });
      await expect(
        server.environments.registerManagedEndpointRecovery(
          envId,
          mockEnv.publicKeyPem,
          pendingRegistration,
        ),
      ).rejects.toMatchObject({ kind: "auth_invalid" });
      expect(server.db.getAllocationByEnvironment(envId)?.origin_json).toContain("pinned_tls");
      expect(server.db.deleteUserByEmail("alice@example.test", baseUrl, TEST_NOW_ISO)).toBe(true);
      await expect(
        server.environments.linkEnvironment(expectedAccountId, pendingEnrollment, userinfo.sub),
      ).rejects.toMatchObject({ kind: "auth_invalid" });
      expect(server.db.listEnvironmentLinksForUser(expectedAccountId)).toEqual([]);
      expect(server.db.getAllocationByEnvironment(envId)?.connector_token_hash).toBeNull();
      expect(server.tunnelHub.isTunnelConnected(pinnedLink.endpointRuntime!.tunnelId)).toBe(false);
      const deletedUserInfo = await fetch(`${baseUrl}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${oidcBearer}` },
      });
      expect(deletedUserInfo.status).toBe(401);
      const deletedUserStatusUrl = `${baseUrl}/v1/environments/${envId}/status`;
      const deletedUserStatus = await fetch(deletedUserStatusUrl, {
        method: "POST",
        headers: {
          authorization: `DPoP ${dpopToken}`,
          dpop: await signDpopProof({
            method: "POST",
            url: deletedUserStatusUrl,
            accessToken: dpopToken,
          }),
        },
      });
      expect(deletedUserStatus.status).toBe(401);

      await tunnel.close();
    } finally {
      await mockEnv.close();
      await server.close();
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("requires an external OIDC access token scoped to Connect", async () => {
    const { publicKey, privateKey } = await jose.generateKeyPair("ES256");
    const jwk = { ...(await jose.exportJWK(publicKey)), kid: "test" };
    let issuer: string;
    const oidcStub = NodeHttp.createServer((request, response) => {
      const body = request.url === "/jwks" ? { keys: [jwk] } : { jwks_uri: `${issuer}/jwks` };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => oidcStub.listen(0, "127.0.0.1", resolve));
    issuer = `http://127.0.0.1:${(oidcStub.address() as NodeNet.AddressInfo).port}`;
    const env = { CONNECT_DB_PATH: ":memory:", CONNECT_EXTERNAL_OIDC_ISSUER: issuer };
    expect(() => loadConnectConfig(env)).toThrow("CONNECT_EXTERNAL_OIDC_AUDIENCE");
    const server = await createConnectServer(
      loadConnectConfig({
        ...env,
        CONNECT_EXTERNAL_OIDC_AUDIENCE: "t3-connect",
      }),
    );
    try {
      const tokenFor = (typ: string, audience: string, exp?: number) =>
        new jose.SignJWT(exp === undefined ? {} : { exp })
          .setProtectedHeader({ alg: "ES256", kid: "test", typ })
          .setIssuer(issuer)
          .setAudience(audience)
          .setSubject("alice")
          .setIssuedAt(TEST_NOW_SEC)
          .sign(privateKey);
      const expires = TEST_NOW_SEC + 60;
      const accessToken = await tokenFor("at+jwt", "t3-connect", expires);
      expect(await server.crypto.verifyClientBearerToken(accessToken)).toMatchObject({
        subject: "alice",
      });
      for (const token of [
        await tokenFor("JWT", "t3-connect", expires),
        await tokenFor("at+jwt", "another-app", expires),
        await tokenFor("at+jwt", "t3-connect"),
      ]) {
        expect(await server.crypto.verifyClientBearerToken(token)).toBeNull();
      }
    } finally {
      await server.close();
      await new Promise<void>((resolve) => oidcStub.close(() => resolve()));
    }
  });

  it("no-ops push delivery gracefully when APNs and FCM credentials are omitted", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-connect-noop-"));
    const config = loadConnectConfig({
      CONNECT_HOST: "127.0.0.1",
      CONNECT_PORT: "0",
      CONNECT_PUBLIC_URL: "http://127.0.0.1",
      CONNECT_DATA_DIR: tmpDir,
    });
    const server = await createConnectServer(config);
    const bound = await server.listen();
    const baseUrl = `http://127.0.0.1:${bound.port}`;
    (server.config as { publicUrl: string }).publicUrl = baseUrl;

    try {
      const envId = EnvironmentId.make("env-noop");
      const mockEnv = await createMockEnvironmentUpstream({
        environmentId: envId,
        relayPublicUrl: baseUrl,
      });
      try {
        const cred = "env-cred-noop";
        server.db.upsertEnvironmentLink({
          user_id: "user-1",
          environment_id: envId,
          environment_public_key: mockEnv.publicKeyPem,
          credential_hash: sha256Hex(cred),
          label: "NoopEnv",
          http_base_url: "https://noop.tunnels.connect.test",
          ws_base_url: "wss://noop.tunnels.connect.test",
          provider_kind: "t3_relay",
          notifications_enabled: 1,
          live_activities_enabled: 1,
          hold_webhooks_while_offline: 0,
          linked_at: TEST_NOW_ISO,
        });
        server.db.upsertMobileDevice({
          user_id: "user-1",
          device_id: "dev-1",
          platform: "ios",
          ios_major_version: 18,
          android_api_level: null,
          push_token: "tok",
          push_to_start_token: null,
          activity_push_token: "la-tok",
          bundle_id: "com.t3tools.t3code",
          aps_environment: "production",
          app_version: null,
          device_name: "Phone",
          preferences_json: null,
          last_aggregate_json: null,
          updated_at: TEST_NOW_ISO,
        });

        const threadId = ThreadId.make("thread-noop");
        const state = {
          environmentId: envId,
          threadId,
          projectTitle: "Proj",
          threadTitle: "Task",
          phase: "completed" as const,
          headline: "Done",
          modelTitle: "Codex",
          updatedAt: TEST_NOW_ISO,
          deepLink: "/",
        };
        const proof = await mockEnv.signProof(RELAY_ACTIVITY_PUBLISH_TYP, {
          environmentId: envId,
          threadId,
          state,
        });
        const res = await fetch(
          `${baseUrl}/v1/environments/${envId}/threads/${threadId}/agent-activity`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${cred}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ state, proof }),
          },
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, deliveries: [] });
      } finally {
        await mockEnv.close();
      }
    } finally {
      await server.close();
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
