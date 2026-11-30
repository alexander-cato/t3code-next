import {
  connectLoopbackRedirectUri,
  CONNECT_OAUTH_SCOPES,
  DEFAULT_HOSTED_APP_URL,
} from "@t3tools/shared/connectAuth";
import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import { resolveForkTracingConfig } from "@t3tools/shared/forkTelemetry";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import { normalizeOidcIssuer, oidcDiscoveryUrl, readOidcDiscovery } from "@t3tools/shared/oidc";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_OIDC_ISSUER__: string | undefined;
declare const __T3CODE_BUILD_OIDC_CLI_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string | undefined;
declare const __T3CODE_BUILD_CHANNEL__: "nightly" | "latest" | undefined;
declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__: string | undefined;
declare const __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__: string | undefined;

const CLOUD_CLI_OAUTH_LOOPBACK_PORT = 34338;
const CLOUD_CLI_OAUTH_SCOPES = CONNECT_OAUTH_SCOPES;

function validateRelayUrl(value: string) {
  const relayUrl = normalizeSecureRelayUrl(value);
  return relayUrl === null
    ? Effect.fail(
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.InvalidValue({
              message: "Relay URL must be a secure absolute HTTPS origin.",
            }),
          ),
        ),
      )
    : Effect.succeed(relayUrl);
}

function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeClerkPublishableKey = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__,
);
const buildTimeClerkCliOAuthClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_CLERK_CLI_OAUTH_CLIENT_ID__,
);
const buildTimeOidcIssuer =
  typeof __T3CODE_BUILD_OIDC_ISSUER__ === "undefined" ? "" : __T3CODE_BUILD_OIDC_ISSUER__;
const buildTimeOidcCliClientId =
  typeof __T3CODE_BUILD_OIDC_CLI_CLIENT_ID__ === "undefined"
    ? ""
    : __T3CODE_BUILD_OIDC_CLI_CLIENT_ID__;
const buildTimeRelayClientTracing = {
  tracesUrl: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_URL__,
  ),
  tracesDataset: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_DATASET__,
  ),
  tracesToken: readBuildTimeValue(
    typeof __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_RELAY_CLIENT_OTLP_TRACES_TOKEN__,
  ),
} as const;

export function resolveRelayClientTracingConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback = buildTimeRelayClientTracing,
) {
  if (!isRelayTracingEnabled(env)) {
    return null;
  }

  const runtime = {
    tracesUrl: env.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL?.trim(),
    tracesDataset: env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET?.trim(),
    tracesToken: env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN?.trim(),
  };
  return resolveForkTracingConfig(Object.values(runtime).some(Boolean) ? runtime : fallback);
}

export function makeRelayUrlConfig(fallback = buildTimeRelayUrl) {
  const runtimeConfig = Config.NonEmptyString("T3CODE_RELAY_URL");
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.mapEffect(validateRelayUrl),
  );
}

export const relayUrlConfig = makeRelayUrlConfig();

const buildTimeHostedAppUrl = readBuildTimeValue(
  typeof __T3CODE_BUILD_HOSTED_APP_URL__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_HOSTED_APP_URL__,
);

export function makeHostedAppUrlConfig(fallback: string) {
  return makePublicValueConfig("T3CODE_HOSTED_APP_URL", fallback).pipe(
    Config.mapEffect(validateHostedAppUrl),
  );
}

export const hostedAppUrlConfig = makeHostedAppUrlConfig(
  buildTimeHostedAppUrl || DEFAULT_HOSTED_APP_URL,
);

const NIGHTLY_HOSTED_APP_URL = "https://nightly.app.t3.codes";

/**
 * Where agent sign-ins on the T3 Connect address are approved. A nightly build defaults to the
 * nightly hosted app, which ships the same approval page; app.t3.codes serves stable.
 */
export const agentApprovalAppUrlConfig = makeHostedAppUrlConfig(
  buildTimeHostedAppUrl ||
    (typeof __T3CODE_BUILD_CHANNEL__ !== "undefined" && __T3CODE_BUILD_CHANNEL__ === "nightly"
      ? NIGHTLY_HOSTED_APP_URL
      : DEFAULT_HOSTED_APP_URL),
);

function validateHostedAppUrl(value: string) {
  try {
    const url = new URL(value);
    const isLoopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !isLoopbackHttp) ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw new Error("invalid hosted app origin");
    }
    return Effect.succeed(url.origin);
  } catch {
    return Effect.fail(
      new Config.ConfigError(
        new Schema.SchemaError(
          new SchemaIssue.InvalidValue({
            message: "Hosted app URL must be an absolute HTTPS origin (or HTTP loopback origin).",
          }),
        ),
      ),
    );
  }
}

function makePublicValueConfig(name: string, fallback: string) {
  const runtimeConfig = Config.NonEmptyString(name);
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.map((value) => value.trim()),
  );
}

export interface CloudCliOAuthConfig {
  readonly tokenEndpoint: string;
  readonly authorizationEndpoint?: string;
  readonly deviceAuthorizationEndpoint: string | undefined;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: typeof CLOUD_CLI_OAUTH_SCOPES;
}

export function makeCloudCliOAuthConfig({
  clerkPublishableKeyFallback = buildTimeClerkPublishableKey,
  clerkCliOAuthClientIdFallback = buildTimeClerkCliOAuthClientId,
}: {
  readonly clerkPublishableKeyFallback?: string;
  readonly clerkCliOAuthClientIdFallback?: string;
} = {}) {
  return Config.all({
    clerkPublishableKey: makePublicValueConfig(
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      clerkPublishableKeyFallback,
    ),
    clientId: makePublicValueConfig(
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      clerkCliOAuthClientIdFallback,
    ),
  }).pipe(
    Config.mapEffect(({ clerkPublishableKey, clientId }) =>
      Effect.try({
        try: () => clerkFrontendApiUrlFromPublishableKey(clerkPublishableKey),
        catch: (cause) =>
          new Config.ConfigError(
            new ConfigProvider.SourceError({
              message: "Failed to derive Clerk Frontend API URL from the publishable key.",
              cause,
            }),
          ),
      }).pipe(
        Effect.map((clerkFrontendApiUrl): CloudCliOAuthConfig => ({
          tokenEndpoint: `${clerkFrontendApiUrl}/oauth/token`,
          deviceAuthorizationEndpoint: `${clerkFrontendApiUrl}/oauth/device_authorization`,
          clientId,
          loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
          redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
          scopes: CLOUD_CLI_OAUTH_SCOPES,
        })),
      ),
    ),
  );
}

export const cloudCliOidcProfile = Config.all({
  issuer: Config.String("T3CODE_OIDC_ISSUER").pipe(Config.withDefault(buildTimeOidcIssuer)),
  clientId: Config.String("T3CODE_OIDC_CLI_CLIENT_ID").pipe(
    Config.withDefault(buildTimeOidcCliClientId),
  ),
}).pipe(
  Config.mapEffect(({ issuer, clientId }) => {
    if (!issuer.trim() && !clientId.trim()) return Effect.succeed(null);
    const normalizedIssuer = normalizeOidcIssuer(issuer);
    return normalizedIssuer && clientId.trim()
      ? Effect.succeed({ issuer: normalizedIssuer, clientId: clientId.trim() })
      : Effect.fail(
          new Config.ConfigError(
            new Schema.SchemaError(
              new SchemaIssue.InvalidValue({
                message: "Set a valid T3CODE_OIDC_ISSUER and T3CODE_OIDC_CLI_CLIENT_ID together.",
              }),
            ),
          ),
        );
  }),
);

export const cloudCliOAuthConfig = Effect.gen(function* () {
  const oidc = yield* cloudCliOidcProfile;
  if (!oidc) return yield* makeCloudCliOAuthConfig();
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const document: unknown = yield* httpClient.get(oidcDiscoveryUrl(oidc.issuer)).pipe(
    Effect.flatMap((response) => response.json),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("10 seconds"),
  );
  const metadata = yield* Effect.try({
    try: () => readOidcDiscovery(oidc.issuer, document),
    catch: (cause) =>
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: "Could not read OIDC provider discovery metadata.",
          cause,
        }),
      ),
  });
  return {
    ...metadata,
    clientId: oidc.clientId,
    loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
    redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
    scopes: CLOUD_CLI_OAUTH_SCOPES,
  } satisfies CloudCliOAuthConfig;
});

const oidcIssuer = (process.env.T3CODE_OIDC_ISSUER ?? buildTimeOidcIssuer).trim();
const oidcCliClientId = (process.env.T3CODE_OIDC_CLI_CLIENT_ID ?? buildTimeOidcCliClientId).trim();

export const hasCloudPublicConfig = Boolean(
  (normalizeSecureRelayUrl(process.env.T3CODE_RELAY_URL ?? "") ?? buildTimeRelayUrl) &&
  (oidcIssuer || oidcCliClientId
    ? normalizeOidcIssuer(oidcIssuer) && oidcCliClientId
    : (process.env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() || buildTimeClerkPublishableKey) &&
      (process.env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || buildTimeClerkCliOAuthClientId)),
);
