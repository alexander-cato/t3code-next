import { oidcSubjectAccountId } from "@t3tools/shared/oidc";
import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it, vi } from "vite-plus/test";

const issuer = "https://id.example.test";

function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Base64Url.encode(new TextEncoder().encode(JSON.stringify(value)));
  return `${encode({ alg: "RS256", typ: "at+jwt" })}.${encode(claims)}.signature`;
}

function stubbedBrowserState() {
  const startUrl = window.location.href;
  return {
    [Symbol.dispose]: () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      window.localStorage.clear();
      window.sessionStorage.clear();
      window.history.replaceState(null, "", startUrl);
    },
  };
}

describe("web OIDC callback", () => {
  it("clears the callback from the address bar and stores the exchanged session", async () => {
    using _state = stubbedBrowserState();
    vi.stubEnv("VITE_T3CODE_OIDC_ISSUER", issuer);
    vi.stubEnv("VITE_T3CODE_OIDC_WEB_CLIENT_ID", "web-client");
    const tokenForms: Array<URLSearchParams> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          });
        }
        tokenForms.push(new URLSearchParams(String(init?.body)));
        return Response.json({
          access_token: jwt({ iss: issuer, sub: "alice" }),
          token_type: "Bearer",
          expires_in: 300,
          refresh_token: "refresh",
        });
      }),
    );
    const { captureOidcCallback, completeCapturedOidcCallback, getOidcSession } =
      await import("./oidcAuth");
    const session = getOidcSession();
    expect(session).not.toBeNull();
    const { pending } = await session!.beginSignIn({
      returnTo: `${window.location.origin}/settings`,
    });
    window.sessionStorage.setItem("t3code:oidc-pending:v1", JSON.stringify(pending));
    window.history.replaceState(null, "", `/oidc/callback?code=abc&state=${pending.state}`);

    captureOidcCallback();
    expect(window.location.pathname).toBe("/settings");
    expect(window.location.search).toBe("");
    expect(window.sessionStorage.getItem("t3code:oidc-pending:v1")).toBeNull();

    await completeCapturedOidcCallback();
    expect(tokenForms[0]?.get("redirect_uri")).toBe(`${window.location.origin}/oidc/callback`);
    expect(tokenForms[0]?.get("code_verifier")).toBe(pending.codeVerifier);
    expect(session!.getSnapshot()).toMatchObject({
      _tag: "SignedIn",
      accountId: oidcSubjectAccountId(issuer, "alice"),
    });
    expect(window.localStorage.getItem("t3code:oidc-session:v1")).toContain("web-client");
  });
});
