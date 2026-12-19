import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import * as Base64Url from "effect/encoding/Base64Url";

export function normalizeOidcIssuer(value: string | null | undefined): string | null {
  const issuer = value?.trim();
  if (!issuer || !/^https?:\/\//u.test(issuer) || /[\s?#\\]/u.test(issuer)) return null;
  try {
    const url = new URL(issuer);
    const isLoopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    return (url.protocol === "https:" || (url.protocol === "http:" && isLoopback)) &&
      !url.username &&
      !url.password
      ? issuer
      : null;
  } catch {
    return null;
  }
}

export function oidcDiscoveryUrl(issuer: string): string {
  if (!normalizeOidcIssuer(issuer)) throw new Error("Invalid OIDC issuer URL.");
  let end = issuer.length;
  while (end > 0 && issuer[end - 1] === "/") end -= 1;
  return `${issuer.slice(0, end)}/.well-known/openid-configuration`;
}

export function readOidcDiscovery(issuer: string, value: unknown) {
  if (typeof value !== "object" || value === null || Reflect.get(value, "issuer") !== issuer) {
    throw new Error("OIDC discovery issuer does not match the configured issuer.");
  }
  const issuerOrigin = new URL(issuer).origin;
  const endpoint = (key: string, optional = false) => {
    const raw = Reflect.get(value, key);
    if (raw === undefined && optional) return undefined;
    if (typeof raw === "string" && /^https?:\/\//u.test(raw)) {
      try {
        const url = new URL(raw);
        if (
          !url.username &&
          !url.password &&
          !url.hash &&
          (url.protocol === "https:" || (url.protocol === "http:" && url.origin === issuerOrigin))
        ) {
          return url.href;
        }
      } catch {
        // Report the invalid metadata field without exposing its value.
      }
    }
    throw new Error(`OIDC discovery has an invalid ${key}.`);
  };
  return {
    authorizationEndpoint: endpoint("authorization_endpoint")!,
    tokenEndpoint: endpoint("token_endpoint")!,
    jwksUri: endpoint("jwks_uri")!,
    deviceAuthorizationEndpoint: endpoint("device_authorization_endpoint", true),
  };
}

export async function discoverOidc(issuer: string, request: typeof fetch = globalThis.fetch) {
  const controller = new AbortController();
  // oxlint-disable-next-line effecttsgo/global-timers -- This Promise boundary owns a cancellable deadline through body reads on browser, Node, and Hermes.
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await request(oidcDiscoveryUrl(issuer), {
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("Could not load OIDC discovery metadata.");
    return readOidcDiscovery(issuer, await response.json());
  } finally {
    clearTimeout(timeout);
  }
}

export function oidcSubjectAccountId(issuer: string, subject: string): string {
  const digest = sha256(new TextEncoder().encode(JSON.stringify([issuer, subject])));
  return `oidc:${bytesToHex(digest)}`;
}

// The client uses these claims only as a local cache key. The relay authenticates the bearer token.
export function oidcAccountId(accessToken: string, issuer: string): string | null {
  const parts = accessToken.split(".");
  const encoded = parts[1];
  if (parts.length !== 3 || !encoded) return null;
  const decoded = Base64Url.decodeString(encoded);
  if (decoded._tag === "Failure") return null;
  try {
    const claims: unknown = JSON.parse(decoded.success);
    if (typeof claims !== "object" || claims === null || Reflect.get(claims, "iss") !== issuer) {
      return null;
    }
    const subject = Reflect.get(claims, "sub");
    return typeof subject === "string" && subject.length > 0
      ? oidcSubjectAccountId(issuer, subject)
      : null;
  } catch {
    return null;
  }
}
