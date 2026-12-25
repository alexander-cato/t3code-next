import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { layer, McpConnectors } from "./McpConnectors.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type McpConnectorConfig } from "@t3tools/contracts/mcpConnectors";

const first = ProviderInstanceId.make("codex-personal");
const second = ProviderInstanceId.make("claude-work");
const denied = ProviderInstanceId.make("codex-work");
const config: McpConnectorConfig = {
  name: "acme",
  endpoint: "https://tools.example/mcp",
  oauth: {
    authorizationUrl: "https://identity.example/authorize",
    tokenUrl: "https://identity.example/token",
    revocationUrl: "https://identity.example/revoke",
    redirectUri: "http://127.0.0.1:2020/callback",
    clientId: "t3",
  },
  grants: [
    { providerInstanceId: first, tools: ["read"] },
    { providerInstanceId: second, tools: ["write"] },
  ],
};

const layerConnectors = layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-connectors-" })),
  Layer.provide([NodeServices.layer, NodeCrypto.layer]),
);

const callbackFrom = (authorizationUrl: string) => {
  const authorization = new URL(authorizationUrl);
  const callback = new URL(config.oauth.redirectUri);
  callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
  callback.searchParams.set("code", "issued-once");
  return callback;
};

type McpRequest = { id: number; method: string; params?: { name: string } };
const mcp = (init: RequestInit) => JSON.parse(String(init.body)) as McpRequest;
const mcpResult = (request: McpRequest, result: unknown) =>
  Response.json({ jsonrpc: "2.0", id: request.id, result });

describe("managed MCP connectors", () => {
  it.effect("shares one sign-in across explicit account grants and revokes access locally", () =>
    Effect.gen(function* () {
      let pkce: string | null = null;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
        expect(init.redirect).toBe("error");
        if (url === config.oauth.tokenUrl) {
          const form = new URLSearchParams(String(init.body));
          expect(form.get("resource")).toBe(config.endpoint);
          expect(form.get("code")).toBe("issued-once");
          expect(
            Buffer.from(
              await crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(form.get("code_verifier") ?? ""),
              ),
            ).toString("base64url"),
          ).toBe(pkce);
          return Response.json({
            token_type: "Bearer",
            access_token: "shared-token",
            refresh_token: "refresh-token",
          });
        }
        if (url === config.oauth.revocationUrl) return new Response(null, { status: 503 });
        expect(url).toBe(config.endpoint);
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer shared-token");
        const request = mcp(init);
        switch (request.method) {
          case "initialize":
            return mcpResult(request, { protocolVersion: "2025-11-25" });
          case "notifications/initialized":
            return new Response(null, { status: 202 });
          case "tools/list":
            return mcpResult(request, { tools: [{ name: "read" }, { name: "write" }] });
          case "tools/call":
            return mcpResult(request, { called: request.params?.name });
          default:
            throw new Error("Unexpected MCP request");
        }
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));

      const registry = yield* McpConnectors;
      assert.strictEqual((yield* registry.save(config)).status, "disconnected");
      const { authorizationUrl } = yield* registry.start(config.name, "session");
      pkce = new URL(authorizationUrl).searchParams.get("code_challenge");
      const callback = callbackFrom(authorizationUrl);
      const wrongOrigin = new URL(callback);
      wrongOrigin.port = "2021";
      assert.strictEqual(
        (yield* registry.complete(config.name, "session", wrongOrigin.href).pipe(Effect.flip)).code,
        "authorization_failed",
      );
      assert.strictEqual(
        (yield* registry.complete(config.name, "another-session", callback.href).pipe(Effect.flip))
          .code,
        "authorization_failed",
      );
      expect(fetch).not.toHaveBeenCalled();

      assert.strictEqual(
        (yield* registry.complete(config.name, "session", callback.href)).status,
        "connected",
      );
      assert.strictEqual(
        (yield* registry.complete(config.name, "session", callback.href).pipe(Effect.flip)).code,
        "authorization_failed",
      );
      expect(yield* registry.listTools(config.name, first)).toEqual({
        name: config.name,
        tools: [{ name: "read" }],
      });
      expect(yield* registry.callTool(config.name, second, "write", {})).toEqual({
        result: { called: "write" },
      });

      const count = fetch.mock.calls.length;
      assert.strictEqual(
        (yield* registry.callTool(config.name, first, "write", {}).pipe(Effect.flip)).code,
        "denied",
      );
      assert.strictEqual(
        (yield* registry.listTools(config.name, denied).pipe(Effect.flip)).code,
        "denied",
      );
      expect(fetch).toHaveBeenCalledTimes(count);
      expect(JSON.stringify(yield* registry.list)).not.toContain("shared-token");

      expect(yield* registry.revoke(config.name)).toEqual({ remoteRevoked: false });
      assert.strictEqual(
        (yield* registry.callTool(config.name, second, "write", {}).pipe(Effect.flip)).code,
        "not_connected",
      );
      assert.strictEqual((yield* registry.list)[0]?.status, "disconnected");
      yield* registry.remove(config.name);
      expect(yield* registry.list).toEqual([]);
    }).pipe(Effect.provide(layerConnectors)),
  );

  it.effect("finishes revoking the refresh token when revoking the access token fails", () =>
    Effect.gen(function* () {
      const refreshStarted = yield* Deferred.make<AbortSignal>();
      const accessRevocation = Promise.withResolvers<Response>();
      const refreshRevocation = Promise.withResolvers<Response>();
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
        if (url === config.oauth.tokenUrl) {
          return Response.json({
            token_type: "Bearer",
            access_token: "access",
            refresh_token: "refresh",
          });
        }
        expect(url).toBe(config.oauth.revocationUrl);
        if (new URLSearchParams(String(init.body)).get("token") === "access") {
          return accessRevocation.promise;
        }
        Deferred.doneUnsafe(refreshStarted, Effect.succeed(init.signal!));
        return refreshRevocation.promise;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));

      const registry = yield* McpConnectors;
      yield* registry.save(config);
      const { authorizationUrl } = yield* registry.start(config.name, "session");
      yield* registry.complete(config.name, "session", callbackFrom(authorizationUrl).href);
      const revoking = yield* Effect.forkScoped(registry.revoke(config.name));
      const refreshSignal = yield* Deferred.await(refreshStarted);
      accessRevocation.reject(new TypeError("connection reset"));
      // Lets the failure reach the revocation before the refresh token's request answers.
      yield* TestClock.adjust("1 second");
      expect(refreshSignal.aborted).toBe(false);
      expect(revoking.pollUnsafe()).toBeUndefined();
      refreshRevocation.resolve(new Response(null, { status: 200 }));
      expect(yield* Fiber.join(revoking)).toEqual({ remoteRevoked: false });
    }).pipe(Effect.provide(layerConnectors)),
  );

  it.effect(
    "cancels a request that has not reached the tool after its account grant is removed",
    () =>
      Effect.gen(function* () {
        const initialized = yield* Deferred.make<void>();
        const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
          if (url === config.oauth.tokenUrl) {
            return Response.json({ token_type: "Bearer", access_token: "token" });
          }
          const request = mcp(init);
          expect(request.method).toBe("initialize");
          Deferred.doneUnsafe(initialized, Effect.void);
          return new Promise<Response>((_, reject) => {
            const signal = init.signal!;
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()));

        const registry = yield* McpConnectors;
        yield* registry.save(config);
        const { authorizationUrl } = yield* registry.start(config.name, "session");
        yield* registry.complete(config.name, "session", callbackFrom(authorizationUrl).href);
        const calling = yield* Effect.forkScoped(
          registry.callTool(config.name, first, "read", {}).pipe(Effect.flip),
        );
        yield* Deferred.await(initialized);
        yield* registry.save({ ...config, grants: [config.grants[1]!] });
        assert.strictEqual((yield* Fiber.join(calling)).code, "upstream_failed");
        assert.strictEqual(
          (yield* registry.callTool(config.name, first, "read", {}).pipe(Effect.flip)).code,
          "denied",
        );
        expect(fetch.mock.calls).toHaveLength(2);
      }).pipe(Effect.provide(layerConnectors)),
  );
});
