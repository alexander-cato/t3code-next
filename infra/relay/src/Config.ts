import { normalizeOidcIssuer } from "@t3tools/shared/oidc";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

import { makeOidcAccessTokenVerifier } from "./auth/OidcAccessTokens.ts";

export const ApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type ApnsEnvironment = typeof ApnsEnvironment.Type;

export const ManagedEndpointCleanupMode = Schema.Literals(["off", "dry-run", "enabled"]);
export type ManagedEndpointCleanupMode = typeof ManagedEndpointCleanupMode.Type;
const decodeManagedEndpointCleanupMode = Schema.decodeUnknownEffect(ManagedEndpointCleanupMode);

const RELAY_TUNNEL_CLEANUP_MODE = "RELAY_TUNNEL_CLEANUP_MODE";
const RELAY_LEGACY_TUNNEL_CLEANUP_MODE = "RELAY_LEGACY_TUNNEL_CLEANUP_MODE";

const cleanupModeConfig = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("off"),
    Config.map((value) => value.trim() || "off"),
    Config.mapEffect((value) =>
      decodeManagedEndpointCleanupMode(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  );

export const managedEndpointCleanupModeConfig = cleanupModeConfig(RELAY_TUNNEL_CLEANUP_MODE);
export const legacyManagedEndpointCleanupModeConfig = cleanupModeConfig(
  RELAY_LEGACY_TUNNEL_CLEANUP_MODE,
);

const RELAY_LEGACY_TUNNEL_GRACE_MINUTES = "RELAY_LEGACY_TUNNEL_GRACE_MINUTES";

export const legacyTunnelGraceMinutesConfig = Config.option(
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
  ),
);

export interface ApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
}

export interface T3ChatSettings {
  readonly baseUrl: string;
  // Shared with T3 Chat: signs link tokens and authenticates relay calls.
  readonly linkSecret: Redacted.Redacted<string>;
}

export interface ClerkIdentitySettings {
  readonly oidc?: never;
  readonly clerkSecretKey: Redacted.Redacted<string>;
  readonly clerkPublishableKey: string;
  readonly clerkJwtAudience: string;
}

export type RelayIdentitySettings =
  | ClerkIdentitySettings
  | {
      readonly oidc: { readonly verifyAccessToken: (token: string) => Promise<string> };
    };

export const relayIdentitySettingsConfig = Effect.gen(function* () {
  const issuerSetting = yield* Config.option(Config.String("OIDC_ISSUER"));
  const audienceSetting = yield* Config.option(Config.String("OIDC_AUDIENCE"));
  if (Option.isNone(issuerSetting) && Option.isNone(audienceSetting)) {
    return {
      clerkSecretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
      clerkPublishableKey: yield* Config.NonEmptyString("CLERK_PUBLISHABLE_KEY"),
      clerkJwtAudience: yield* Config.NonEmptyString("CLERK_JWT_AUDIENCE"),
    } satisfies RelayIdentitySettings;
  }
  const issuer = normalizeOidcIssuer(Option.getOrUndefined(issuerSetting));
  const audience = Option.getOrUndefined(audienceSetting)?.trim();
  if (!issuer || !audience) {
    return yield* Effect.fail(
      new Config.ConfigError(
        new Schema.SchemaError(
          new SchemaIssue.InvalidValue({
            message:
              "Set OIDC_ISSUER and OIDC_AUDIENCE together to enable relay OIDC authentication.",
          }),
        ),
      ),
    );
  }
  return {
    oidc: { verifyAccessToken: makeOidcAccessTokenVerifier(issuer, audience) },
  } satisfies RelayIdentitySettings;
});

export class RelayConfiguration extends Context.Service<
  RelayConfiguration,
  {
    readonly relayIssuer: string;
    readonly apns: ApnsCredentials | null;
    readonly fcmServiceAccount?: Redacted.Redacted<string>;
    /** Verifies Clerk `user.deleted` webhooks; unset leaves the webhook route disabled. */
    readonly clerkWebhookSigningSecret?: Redacted.Redacted<string>;
    readonly apnsDeliveryJobSigningSecret: Redacted.Redacted<string>;
    readonly cloudMintPrivateKey: Redacted.Redacted<string>;
    readonly cloudMintPublicKey: string;
    readonly managedEndpointBaseDomain: string | undefined;
    readonly managedEndpointNamespace: string | undefined;
    readonly managedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyManagedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyTunnelGraceMinutes?: number;
    /** Seals cached connector tokens. */
    readonly managedEndpointConnectorTokenKey: Redacted.Redacted<string>;
    readonly t3Chat?: T3ChatSettings;
  } & RelayIdentitySettings
>()("t3code-relay/Config/RelayConfiguration") {}

export const layer = (configuration: RelayConfiguration["Service"]) =>
  Layer.succeed(RelayConfiguration, RelayConfiguration.of(configuration));
