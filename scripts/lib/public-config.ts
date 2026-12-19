// oxlint-disable effecttsgo/node-builtin-import -- Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { resolveForkTracingConfig } from "@t3tools/shared/forkTelemetry";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

export interface T3CodePublicConfig {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly clerkCliOAuthClientId: string | undefined;
  readonly relayUrl: string | undefined;
  readonly hostedAppUrl: string | undefined;
  readonly mobileOtlpTracesUrl: string | undefined;
  readonly mobileOtlpTracesDataset: string | undefined;
  readonly mobileOtlpTracesToken: string | undefined;
  readonly relayClientOtlpTracesUrl: string | undefined;
  readonly relayClientOtlpTracesDataset: string | undefined;
  readonly relayClientOtlpTracesToken: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

export function resolveForkConnectBuildEnv(overrides: Environment, legacy: Environment) {
  const clerk = [
    "T3CODE_CLERK_PUBLISHABLE_KEY",
    "T3CODE_CLERK_JWT_TEMPLATE",
    "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  ] as const;
  const oidc = [
    "T3CODE_OIDC_ISSUER",
    "T3CODE_OIDC_WEB_CLIENT_ID",
    "T3CODE_OIDC_DESKTOP_CLIENT_ID",
    "T3CODE_OIDC_CLI_CLIENT_ID",
  ] as const;
  const endpointNames = ["T3CODE_RELAY_URL", "T3CODE_HOSTED_APP_URL"] as const;
  const hasOidc = oidc.some((name) => overrides[name]?.trim());
  if (hasOidc && clerk.some((name) => overrides[name]?.trim())) {
    throw new Error("Configure one Connect identity provider for the fork release.");
  }
  const hasOverrides =
    hasOidc || [...clerk, ...endpointNames].some((name) => overrides[name]?.trim());
  const source = hasOverrides ? overrides : legacy;
  const requiredNames = hasOverrides
    ? [...(hasOidc ? oidc : clerk), ...endpointNames]
    : ([...clerk, "T3CODE_RELAY_URL"] as const);

  return Object.fromEntries(
    requiredNames.map((name) => {
      const value = source[name]?.trim();
      if (!value || /[\r\n]/u.test(value)) throw new Error(`Missing or malformed ${name}.`);
      if (name === "T3CODE_RELAY_URL" || name === "T3CODE_HOSTED_APP_URL") {
        const url = normalizeSecureRelayUrl(value);
        if (!url) throw new Error(`${name} must be an HTTPS origin.`);
        return [name, url];
      }
      if (name === "T3CODE_OIDC_ISSUER") {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
          throw new Error("T3CODE_OIDC_ISSUER must be an HTTPS issuer URL.");
        }
      }
      return [name, value];
    }),
  );
}

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const config = resolvePublicConfig(baseEnv, localEnv, rootEnv);
  const mobileTracing = resolveForkTracingConfig({
    tracesUrl: config.mobileOtlpTracesUrl,
    tracesDataset: config.mobileOtlpTracesDataset,
    tracesToken: config.mobileOtlpTracesToken,
  });
  const relayTracing = resolveForkTracingConfig({
    tracesUrl: config.relayClientOtlpTracesUrl,
    tracesDataset: config.relayClientOtlpTracesDataset,
    tracesToken: config.relayClientOtlpTracesToken,
  });

  return {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...(config.clerkPublishableKey
      ? {
          T3CODE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          VITE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
        }
      : {}),
    ...(config.clerkJwtTemplate
      ? {
          T3CODE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          VITE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          EXPO_PUBLIC_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
        }
      : {}),
    ...(config.clerkCliOAuthClientId
      ? {
          T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
        }
      : {}),
    ...(config.relayUrl
      ? {
          T3CODE_RELAY_URL: config.relayUrl,
          VITE_T3CODE_RELAY_URL: config.relayUrl,
        }
      : {}),
    ...(config.hostedAppUrl
      ? {
          T3CODE_HOSTED_APP_URL: config.hostedAppUrl,
          VITE_HOSTED_APP_URL: config.hostedAppUrl,
        }
      : {}),
    // Override every alias so Vite and Expo cannot inline an inherited upstream value.
    T3CODE_MOBILE_OTLP_TRACES_URL: mobileTracing?.tracesUrl ?? "",
    EXPO_PUBLIC_OTLP_TRACES_URL: mobileTracing?.tracesUrl ?? "",
    T3CODE_MOBILE_OTLP_TRACES_DATASET: mobileTracing?.tracesDataset ?? "",
    EXPO_PUBLIC_OTLP_TRACES_DATASET: mobileTracing?.tracesDataset ?? "",
    T3CODE_MOBILE_OTLP_TRACES_TOKEN: mobileTracing?.tracesToken ?? "",
    EXPO_PUBLIC_OTLP_TRACES_TOKEN: mobileTracing?.tracesToken ?? "",
    T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: relayTracing?.tracesUrl ?? "",
    VITE_RELAY_OTLP_TRACES_URL: relayTracing?.tracesUrl ?? "",
    T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: relayTracing?.tracesDataset ?? "",
    VITE_RELAY_OTLP_TRACES_DATASET: relayTracing?.tracesDataset ?? "",
    T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: relayTracing?.tracesToken ?? "",
    VITE_RELAY_OTLP_TRACES_TOKEN: relayTracing?.tracesToken ?? "",
  };
}

function resolvePublicConfig(...sources: readonly Environment[]): T3CodePublicConfig {
  return {
    clerkPublishableKey: firstNonEmpty(
      sources,
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "VITE_CLERK_PUBLISHABLE_KEY",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    ),
    clerkJwtTemplate: firstNonEmpty(
      sources,
      "T3CODE_CLERK_JWT_TEMPLATE",
      "VITE_CLERK_JWT_TEMPLATE",
      "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
    ),
    clerkCliOAuthClientId: firstNonEmpty(
      sources,
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
    ),
    relayUrl: firstNonEmpty(sources, "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"),
    hostedAppUrl: firstNonEmpty(sources, "T3CODE_HOSTED_APP_URL", "VITE_HOSTED_APP_URL"),
    mobileOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_URL",
      "EXPO_PUBLIC_OTLP_TRACES_URL",
    ),
    mobileOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_DATASET",
      "EXPO_PUBLIC_OTLP_TRACES_DATASET",
    ),
    mobileOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
      "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
    ),
    relayClientOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
      "VITE_RELAY_OTLP_TRACES_URL",
    ),
    relayClientOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
      "VITE_RELAY_OTLP_TRACES_DATASET",
    ),
    relayClientOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
      "VITE_RELAY_OTLP_TRACES_TOKEN",
    ),
  };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
