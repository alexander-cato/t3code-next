import { describe, expect, it } from "vite-plus/test";

import { isTrustedOidcTokenRequest } from "./oidcSession.ts";

const trusted = {
  tokenEndpoint: "https://id.example.test/token",
  clientId: "desktop-client",
  redirectUri: "t3code://app/oidc/callback",
};
const codeGrant = {
  grant_type: "authorization_code",
  code: "code",
  redirect_uri: trusted.redirectUri,
  client_id: trusted.clientId,
  code_verifier: "verifier",
};
const refreshGrant = {
  grant_type: "refresh_token",
  refresh_token: "refresh",
  client_id: trusted.clientId,
};

describe("isTrustedOidcTokenRequest", () => {
  it("allows the baked client's code and refresh grants", () => {
    expect(
      isTrustedOidcTokenRequest({ endpoint: trusted.tokenEndpoint, form: codeGrant }, trusted),
    ).toBe(true);
    expect(
      isTrustedOidcTokenRequest({ endpoint: trusted.tokenEndpoint, form: refreshGrant }, trusted),
    ).toBe(true);
  });

  it("rejects an endpoint other than the discovered token endpoint", () => {
    for (const endpoint of [
      "https://evil.example.test/token",
      "https://id.example.test/token?x=1",
      "http://id.example.test/token",
      "https://id.example.test/other",
    ]) {
      expect(isTrustedOidcTokenRequest({ endpoint, form: codeGrant }, trusted)).toBe(false);
    }
  });

  it("rejects another client, redirect, grant type, or extra fields", () => {
    const endpoint = trusted.tokenEndpoint;
    for (const form of [
      { ...codeGrant, client_id: "other" },
      { ...refreshGrant, client_id: "other" },
      { ...codeGrant, redirect_uri: "https://evil.example.test/callback" },
      { ...codeGrant, grant_type: "client_credentials" },
      { ...codeGrant, client_secret: "x" },
      { ...refreshGrant, scope: "admin" },
      { ...refreshGrant, refresh_token: "" },
      { grant_type: "authorization_code", client_id: trusted.clientId },
    ]) {
      expect(isTrustedOidcTokenRequest({ endpoint, form }, trusted)).toBe(false);
    }
  });
});
