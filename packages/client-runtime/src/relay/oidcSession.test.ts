import { oidcSubjectAccountId } from "@t3tools/shared/oidc";
import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it } from "vite-plus/test";

import {
  createOidcSession,
  type OidcSessionPlatform,
  type OidcTokenResponse,
} from "./oidcSession.ts";

const issuer = "https://id.example.test";
const config = {
  issuer,
  clientId: "web-client",
  redirectUri: "https://app.example.test/oidc/callback",
};

function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Base64Url.encode(new TextEncoder().encode(JSON.stringify(value)));
  return `${encode({ alg: "RS256", typ: "at+jwt" })}.${encode(claims)}.signature`;
}

function makePlatform(responses: Array<OidcTokenResponse>) {
  let stored: string | null = null;
  let clock = 1_000_000;
  const requests: Array<{ endpoint: string; form: Readonly<Record<string, string>> }> = [];
  const platform: OidcSessionPlatform = {
    randomBytes: (length) => new Uint8Array(length).fill(7),
    sha256: async () => new Uint8Array(32).fill(1),
    requestToken: async (endpoint, form) => {
      requests.push({ endpoint, form });
      const response = responses.shift();
      if (!response) throw new Error("unexpected token request");
      return response;
    },
    loadTokens: async () => stored,
    saveTokens: async (value) => {
      stored = value;
    },
    fetch: (async () =>
      Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      })) as unknown as typeof fetch,
    now: () => clock,
  };
  return {
    platform,
    requests,
    stored: () => stored,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

// The session restores from storage through a few promise hops.
const flush = async () => {
  for (let hop = 0; hop < 10; hop += 1) await Promise.resolve();
};

function tokenResponse(sub: string, extra: Record<string, unknown> = {}): OidcTokenResponse {
  return {
    status: 200,
    body: {
      access_token: jwt({ iss: issuer, sub }),
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: `refresh-${sub}`,
      id_token: jwt({ iss: issuer, sub, email: `${sub}@example.test` }),
      ...extra,
    },
  };
}

async function signIn(session: ReturnType<typeof createOidcSession>) {
  const { url, pending } = await session.beginSignIn({ returnTo: "/settings" });
  const state = new URL(url).searchParams.get("state");
  await session.completeSignIn(`${config.redirectUri}?code=abc&state=${state}`, pending);
}

describe("createOidcSession", () => {
  it("builds a PKCE S256 authorization request", async () => {
    const { platform } = makePlatform([]);
    const session = createOidcSession(config, platform);
    const { url, pending } = await session.beginSignIn();
    const params = new URL(url).searchParams;
    expect(url.startsWith(`${issuer}/authorize?`)).toBe(true);
    expect(params.get("response_type")).toBe("code");
    expect(params.get("client_id")).toBe("web-client");
    expect(params.get("redirect_uri")).toBe(config.redirectUri);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("scope")).toContain("offline_access");
    expect(params.get("state")).toBe(pending.state);
    expect(params.get("code_challenge")).not.toBe(pending.codeVerifier);
    expect(params.has("prompt")).toBe(false);
    const switching = await session.beginSignIn({ forceLogin: true });
    expect(new URL(switching.url).searchParams.get("prompt")).toBe("login");
  });

  it("exchanges the code and reports the signed-in account", async () => {
    const harness = makePlatform([tokenResponse("alice")]);
    const session = createOidcSession(config, harness.platform);
    await flush();
    expect(session.getSnapshot()._tag).toBe("SignedOut");
    await signIn(session);

    expect(harness.requests[0]?.form).toMatchObject({
      grant_type: "authorization_code",
      code: "abc",
      redirect_uri: config.redirectUri,
      client_id: "web-client",
    });
    expect(harness.requests[0]?.form.code_verifier).toBeTruthy();
    expect(session.getSnapshot()).toEqual({
      _tag: "SignedIn",
      accountId: oidcSubjectAccountId(issuer, "alice"),
      email: "alice@example.test",
      name: null,
    });
    expect(harness.stored()).not.toBeNull();
  });

  it("rejects a callback whose state does not match", async () => {
    const { platform, requests } = makePlatform([]);
    const session = createOidcSession(config, platform);
    const { pending } = await session.beginSignIn();
    await expect(
      session.completeSignIn(`${config.redirectUri}?code=abc&state=other`, pending),
    ).rejects.toThrow("expired");
    await expect(
      session.completeSignIn(`${config.redirectUri}?code=abc&state=${pending.state}`, null),
    ).rejects.toThrow("expired");
    expect(requests).toHaveLength(0);
  });

  it("rejects a callback from another issuer", async () => {
    const { platform } = makePlatform([]);
    const session = createOidcSession(config, platform);
    const { pending } = await session.beginSignIn();
    await expect(
      session.completeSignIn(
        `${config.redirectUri}?code=abc&state=${pending.state}&iss=https%3A%2F%2Fevil.test`,
        pending,
      ),
    ).rejects.toThrow("unexpected provider");
  });

  it("rejects access tokens from a different issuer", async () => {
    const response = tokenResponse("alice", {
      access_token: jwt({ iss: "https://other.test", sub: "alice" }),
    });
    const { platform } = makePlatform([response]);
    const session = createOidcSession(config, platform);
    await expect(signIn(session)).rejects.toThrow("cannot use");
    expect(session.getSnapshot()._tag).not.toBe("SignedIn");
  });

  it("refreshes an expiring access token and keeps a rotated refresh token", async () => {
    const refreshed = tokenResponse("alice", { refresh_token: "rotated" });
    const harness = makePlatform([tokenResponse("alice"), refreshed]);
    const session = createOidcSession(config, harness.platform);
    await signIn(session);
    const first = await session.getAccessToken();
    harness.advance(299_000);

    const [a, b] = await Promise.all([session.getAccessToken(), session.getAccessToken()]);
    expect(a).toBe(b);
    expect(a).toBe((refreshed.body as { access_token: string }).access_token);
    expect(first).not.toBeNull();
    expect(harness.requests).toHaveLength(2);
    expect(harness.requests[1]?.form).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "refresh-alice",
    });
    expect(JSON.parse(harness.stored() ?? "{}").refreshToken).toBe("rotated");
  });

  it("signs out when the provider rejects the refresh token", async () => {
    const harness = makePlatform([
      tokenResponse("alice"),
      { status: 400, body: { error: "invalid_grant" } },
    ]);
    const session = createOidcSession(config, harness.platform);
    const emitted: Array<string | null> = [];
    session.addListener((resources) => emitted.push(resources.user?.id ?? null));
    await signIn(session);
    harness.advance(400_000);

    await expect(session.getAccessToken()).resolves.toBeNull();
    expect(session.getSnapshot()._tag).toBe("SignedOut");
    expect(harness.stored()).toBeNull();
    expect(emitted).toEqual([null, oidcSubjectAccountId(issuer, "alice"), null]);
  });

  it("keeps the session when a refresh fails on the network", async () => {
    const harness = makePlatform([tokenResponse("alice")]);
    const session = createOidcSession(config, harness.platform);
    await signIn(session);
    harness.advance(400_000);

    await expect(session.getAccessToken()).rejects.toThrow("refresh");
    expect(session.getSnapshot()._tag).toBe("SignedIn");
  });

  it("discards stored tokens from another issuer or client", async () => {
    const harness = makePlatform([tokenResponse("alice")]);
    await signIn(createOidcSession(config, harness.platform));
    expect(JSON.parse(harness.stored() ?? "{}")).toMatchObject({ issuer, clientId: "web-client" });

    const otherClient = createOidcSession({ ...config, clientId: "other" }, harness.platform);
    await flush();
    expect(otherClient.getSnapshot()._tag).toBe("SignedOut");
    await expect(otherClient.getAccessToken()).resolves.toBeNull();
    expect(harness.stored()).toBeNull();
    expect(harness.requests).toHaveLength(1);
  });

  it("discards stored tokens without an issuer binding", async () => {
    const harness = makePlatform([]);
    await harness.platform.saveTokens(
      JSON.stringify({
        accountId: "oidc:legacy",
        accessToken: "token",
        refreshToken: "refresh",
        expiresAtMillis: 0,
        email: null,
        name: null,
      }),
    );
    const session = createOidcSession(config, harness.platform);
    await flush();
    expect(session.getSnapshot()._tag).toBe("SignedOut");
    expect(harness.stored()).toBeNull();
  });

  it("restores a stored session and signs out locally", async () => {
    const harness = makePlatform([tokenResponse("alice")]);
    await signIn(createOidcSession(config, harness.platform));

    const restored = createOidcSession(config, harness.platform);
    expect(restored.getSnapshot()._tag).toBe("Loading");
    await flush();
    expect(restored.getSnapshot()._tag).toBe("SignedIn");
    await restored.signOut();
    expect(restored.getSnapshot()._tag).toBe("SignedOut");
    expect(harness.stored()).toBeNull();
  });
});
