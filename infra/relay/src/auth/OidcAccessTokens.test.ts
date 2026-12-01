import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import {
  RelayApi,
  RelayDpopTokenExchangeGrantType,
  RelayJwtSubjectTokenType,
  RelayAccessTokenType,
} from "@t3tools/contracts/relay";
import { oidcAccountId } from "@t3tools/shared/oidc";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import * as RelayConfiguration from "../Config.ts";
import * as RelayHttpApi from "../http/Api.ts";
import * as DpopProofs from "./DpopProofs.ts";
import { makeOidcAccessTokenVerifier } from "./OidcAccessTokens.ts";
import * as RelayTokens from "./RelayTokens.ts";

const issuer = "https://identity.example.test/realms/fork";
const audience = "t3-fork-relay";
const relayIssuer = "https://relay.example.test";

const fixture = async () => {
  const keys = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "fixture" };
  const metadata = {
    issuer,
    jwks_uri: `${issuer}/keys`,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
  };
  const request: typeof fetch = async (url) => {
    switch (url) {
      case `${issuer}/.well-known/openid-configuration`:
        return Response.json(metadata);
      case metadata.jwks_uri:
        return Response.json({ keys: [jwk] });
      default:
        throw new Error("Unexpected upstream URL in OIDC test.");
    }
  };
  const issue = (
    overrides: {
      issuer?: string;
      audience?: string;
      tokenType?: string;
      claimType?: string;
      expiresAt?: number;
    } = {},
  ) =>
    new SignJWT(overrides.claimType ? { typ: overrides.claimType } : {})
      .setProtectedHeader({ alg: "ES256", kid: jwk.kid, typ: overrides.tokenType ?? "at+jwt" })
      .setIssuer(overrides.issuer ?? issuer)
      .setSubject("local-account")
      .setAudience(overrides.audience ?? audience)
      .setIssuedAt(1_700_000_000)
      .setExpirationTime(overrides.expiresAt ?? 4_102_444_800)
      .sign(keys.privateKey);
  return { issue, verifyAccessToken: makeOidcAccessTokenVerifier(issuer, audience, request) };
};

describe("OIDC relay authentication", () => {
  it.effect("selects OIDC with no Clerk configuration and rejects a partial profile", () =>
    Effect.gen(function* () {
      const settings = (env: Readonly<Record<string, string>>) =>
        RelayConfiguration.relayIdentitySettingsConfig.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );
      const profile = yield* settings({ OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience });
      expect(profile).toEqual({ oidc: { verifyAccessToken: expect.any(Function) } });
      yield* settings({ OIDC_ISSUER: issuer }).pipe(Effect.flip);
    }),
  );

  it.effect("uses the same verified account for bearer requests and DPoP exchange", () =>
    Effect.gen(function* () {
      const { issue, verifyAccessToken } = yield* Effect.promise(fixture);
      const accessToken = yield* Effect.promise(() => issue());
      const settings = RelayConfiguration.RelayConfiguration.of({
        oidc: { verifyAccessToken },
        relayIssuer,
        apns: null,
        apnsDeliveryJobSigningSecret: Redacted.make("unused"),
        cloudMintPrivateKey: Redacted.make("unused"),
        cloudMintPublicKey: "unused",
        managedEndpointBaseDomain: undefined,
        managedEndpointNamespace: undefined,
      });
      const identity = yield* RelayHttpApi.verifyRelayClientBearerToken(settings, accessToken);
      expect(identity).toEqual({
        mode: "oidc_access_bearer",
        sub: oidcAccountId(accessToken, issuer),
      });
      expect(identity.sub).toMatch(/^oidc:[0-9a-f]{64}$/);

      const issuedFor: string[] = [];
      const layer = HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.token)).pipe(
        Layer.provide(RelayHttpApi.layerTokenApi),
        Layer.provide([
          NodeServices.layer,
          NodeHttpPlatform.layer,
          Etag.layerWeak,
          SecureRandom.layerWebCrypto,
        ]),
        Layer.provide(
          Layer.mergeAll(
            RelayConfiguration.layer(settings),
            Layer.mock(DpopProofs.DpopProofReplay, {
              verifyAndConsume: () => Effect.succeed("fixture-key"),
            }),
            Layer.mock(RelayTokens.RelayTokens, {
              resolveDpopAccessTokenScopes: () => ["environment:connect"],
              issueDpopAccessToken: ({ userId }) =>
                Effect.sync(() => {
                  issuedFor.push(userId);
                  return "relay-bound-token";
                }),
            }),
          ),
        ),
      );
      const httpEffect = yield* HttpRouter.toHttpEffect(layer).pipe(
        Effect.provideService(HttpRouter.RouterConfig, RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG),
      );
      const exchange = (token: string) =>
        httpEffect.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(`${relayIssuer}/v1/client/dpop-token`, {
                method: "POST",
                headers: { dpop: "fixture-proof" },
                body: new URLSearchParams({
                  grant_type: RelayDpopTokenExchangeGrantType,
                  subject_token: token,
                  subject_token_type: RelayJwtSubjectTokenType,
                  requested_token_type: RelayAccessTokenType,
                  resource: relayIssuer,
                  scope: "environment:connect",
                  client_id: "t3-web",
                }),
              }),
            ),
          ),
        );
      expect((yield* exchange(accessToken)).status).toBe(200);
      const idToken = yield* Effect.promise(() => issue({ tokenType: "JWT", claimType: "ID" }));
      expect((yield* exchange(idToken)).status).toBe(401);
      expect(issuedFor).toEqual([identity.sub]);
    }).pipe(Effect.scoped),
  );

  it("accepts issuer-scoped access tokens and rejects expired or misdirected credentials", async () => {
    const { issue, verifyAccessToken } = await fixture();
    const standard = await issue();
    const keycloak = await issue({ tokenType: "JWT", claimType: "Bearer" });
    await expect(verifyAccessToken(keycloak)).resolves.toBe(oidcAccountId(standard, issuer));
    for (const overrides of [
      { issuer: "https://another-issuer.example.test" },
      { audience: "another-resource" },
      { expiresAt: 1 },
    ]) {
      await expect(verifyAccessToken(await issue(overrides))).rejects.toThrow();
    }
  });
});
