import { discoverOidc, oidcSubjectAccountId } from "@t3tools/shared/oidc";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

export function makeOidcAccessTokenVerifier(
  issuer: string,
  audience: string,
  request: typeof fetch = globalThis.fetch,
) {
  const algorithms = [
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
  ];
  let keys: ReturnType<typeof createRemoteJWKSet> | undefined;
  return async (token: string): Promise<string> => {
    const verified = await jwtVerify(
      token,
      async (header, jws) => {
        if (!keys) {
          const { jwksUri } = await discoverOidc(issuer, request);
          keys ??= createRemoteJWKSet(new URL(jwksUri), { [customFetch]: request });
        }
        return keys(header, jws);
      },
      { issuer, audience, algorithms, requiredClaims: ["sub", "iat", "exp"] },
    );
    const { payload, protectedHeader } = verified;
    const tokenType = protectedHeader.typ?.toLowerCase();
    const isAccessToken =
      tokenType === "at+jwt" ||
      tokenType === "application/at+jwt" ||
      (tokenType === "jwt" && payload.typ === "Bearer");
    if (!isAccessToken || typeof payload.sub !== "string" || !payload.sub) {
      throw new Error("Expected an OIDC JWT access token with an account subject.");
    }
    return oidcSubjectAccountId(issuer, payload.sub);
  };
}
