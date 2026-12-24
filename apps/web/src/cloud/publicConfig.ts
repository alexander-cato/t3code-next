import type { TelemetryTier } from "@t3tools/contracts/settings";
import {
  clerkFrontendApiHostnameFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { makeConsent } from "@t3tools/shared/relayTracing";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { resolveForkTracingConfig } from "@t3tools/shared/forkTelemetry";
import { isHostedStaticApp } from "../hostedPairing";
import { normalizeOidcIssuer } from "@t3tools/shared/oidc";
import * as Schema from "effect/Schema";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function resolveConnectConfig() {
  const clerkPublishableKey = trimNonEmpty(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
  const clerkJwtTemplate = trimNonEmpty(import.meta.env.VITE_CLERK_JWT_TEMPLATE);
  const relayUrl = trimNonEmpty(import.meta.env.VITE_T3CODE_RELAY_URL);

  // Keep each deployment's Clerk identity and relay together, even with a partial override.
  if (!clerkPublishableKey && !clerkJwtTemplate && !relayUrl && typeof window !== "undefined") {
    const bundled = window.desktopBridge?.connectConfig;
    if (bundled) return bundled;
  }
  return { clerkPublishableKey, clerkJwtTemplate, relayUrl };
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  const { clerkPublishableKey, clerkJwtTemplate, relayUrl } = resolveConnectConfig();
  return {
    clerkPublishableKey,
    clerkJwtTemplate,
    relayUrl: normalizeSecureRelayUrl(relayUrl ?? ""),
    relayTracing: {
      tracesUrl: normalizeSecureUrl(
        (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
      ),
      tracesDataset: trimNonEmpty(
        import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
      ),
      tracesToken: trimNonEmpty(import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined),
    },
  };
}

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;

// This device's telemetry choice. Unknown until it loads, and nothing is sent until then.
let clientTelemetryTier: TelemetryTier | null = null;

/** Relay traces need this device's choice and the permission of its server or desktop shell. */
export const relayTracingConsent = makeConsent(
  () =>
    clientTelemetryTier !== null &&
    clientTelemetryTier !== "off" &&
    relayTelemetryEnabled() === true,
);

export function setServerRelayTelemetry(allowed: boolean | null): void {
  serverRelayTelemetry = allowed;
  relayTracingConsent.update();
}

export function setClientTelemetryTier(tier: TelemetryTier | null): void {
  clientTelemetryTier = tier;
  relayTracingConsent.update();
}

export const getClientTelemetryTier = () => clientTelemetryTier;

// The settings store imports the connection modules, so it registers its reader here instead.
let readClientLabs: () => ReadonlyArray<string> = () => [];
export function setClientLabsReader(read: () => ReadonlyArray<string>): void {
  readClientLabs = read;
}
/** Names of the Labs toggles that are on in this browser, sent to hosts at Full only. */
export const getClientLabs = () => (clientTelemetryTier === "full" ? readClientLabs() : []);

export function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined") return true;
  if (window.desktopBridge) {
    desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
    // The desktop knows its policy; the bundled server knows the user's usage data opt-out.
    return serverRelayTelemetry === false ? false : desktopRelayTelemetry;
  }
  return serverRelayTelemetry ?? (isHostedStaticApp() ? true : null);
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  const { relayTracing } = resolveCloudPublicConfig();
  return resolveForkTracingConfig(relayTracing);
}

function oidcEnv() {
  return {
    issuer: trimNonEmpty(import.meta.env.VITE_T3CODE_OIDC_ISSUER as string | undefined),
    webClientId: trimNonEmpty(import.meta.env.VITE_T3CODE_OIDC_WEB_CLIENT_ID as string | undefined),
    desktopClientId: trimNonEmpty(
      import.meta.env.VITE_T3CODE_OIDC_DESKTOP_CLIENT_ID as string | undefined,
    ),
  };
}

/** A build with any OIDC setting uses OIDC accounts only, matching the server and relay. */
export function cloudAuthProvider(): "clerk" | "oidc" {
  const env = oidcEnv();
  return env.issuer || env.webClientId || env.desktopClientId ? "oidc" : "clerk";
}

export function resolveOidcClientConfig(): { issuer: string; clientId: string } | null {
  const env = oidcEnv();
  const issuer = normalizeOidcIssuer(env.issuer);
  const isDesktop = typeof window !== "undefined" && window.desktopBridge !== undefined;
  const clientId = isDesktop ? env.desktopClientId : env.webClientId;
  return issuer && clientId ? { issuer, clientId } : null;
}

function hasOidcCloudPublicConfig(): boolean {
  if (!resolveOidcClientConfig()) return false;
  // PKCE needs WebCrypto, and the callback must return to a registered secure origin.
  return (
    typeof window === "undefined" || window.desktopBridge !== undefined || window.isSecureContext
  );
}

export function hasCloudPublicConfig(config = resolveCloudPublicConfig()): boolean {
  if (!config.relayUrl) return false;
  if (cloudAuthProvider() === "oidc") return hasOidcCloudPublicConfig();
  if (!config.clerkPublishableKey || !config.clerkJwtTemplate) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
