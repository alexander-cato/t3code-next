// oxlint-disable effecttsgo/node-builtin-import -- Config resolves local filesystem paths via node:path.
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as NodePath from "node:path";

export interface ConnectApnsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly bundleId: string;
  readonly useSandbox: boolean;
}

export interface ConnectFcmConfig {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKeyPem: string;
}

export interface ConnectConfig {
  readonly host: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly tunnelBaseDomain: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly allowedWebOrigins: ReadonlyArray<string>;
  readonly hostedAppUrl?: string;
  readonly hostedAppHost?: string;
  readonly webDistDir?: string;
  readonly externalOidcIssuer?: string;
  readonly externalOidcAudience?: string;
  readonly allowRegistration: boolean;
  readonly extraOidcClientIds: ReadonlyArray<string>;
  readonly apns?: ConnectApnsConfig;
  readonly fcm?: ConnectFcmConfig;
}

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim().length === 0) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid CONNECT_PORT: ${raw}`);
  }
  return parsed;
}

function parseCommaList(raw: string | undefined): ReadonlyArray<string> {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function normalizeOrigin(value: string): string {
  return new URL(value).origin;
}

function decodePem(value: string): string {
  return value.includes("\\n") ? value.replace(/\\n/g, "\n") : value;
}

export function loadConnectConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd(),
): ConnectConfig {
  const host = trimNonEmpty(env.CONNECT_HOST) ?? "0.0.0.0";
  const port = parsePort(env.CONNECT_PORT, 8787);
  const rawPublicUrl =
    trimNonEmpty(env.CONNECT_PUBLIC_URL) ??
    (port === 0 ? "http://127.0.0.1" : `http://127.0.0.1:${port}`);
  const publicUrl = normalizeRelayIssuer(rawPublicUrl);
  const publicHost = new URL(publicUrl).hostname.toLowerCase();
  const tunnelBaseDomain = (
    trimNonEmpty(env.CONNECT_TUNNEL_BASE_DOMAIN) ?? `tunnels.${publicHost}`
  ).toLowerCase();
  const dataDir = NodePath.resolve(cwd, trimNonEmpty(env.CONNECT_DATA_DIR) ?? "./data");
  const dbPath = trimNonEmpty(env.CONNECT_DB_PATH)
    ? env.CONNECT_DB_PATH!.trim() === ":memory:"
      ? ":memory:"
      : NodePath.resolve(cwd, env.CONNECT_DB_PATH!.trim())
    : NodePath.join(dataDir, "connect.sqlite");

  const allowedWebOrigins = parseCommaList(env.CONNECT_ALLOWED_WEB_ORIGINS).map(normalizeOrigin);
  const hostedAppUrlRaw = trimNonEmpty(env.CONNECT_HOSTED_APP_URL);
  const hostedAppUrl = hostedAppUrlRaw ? normalizeRelayIssuer(hostedAppUrlRaw) : undefined;
  const hostedAppHost = trimNonEmpty(env.CONNECT_HOSTED_APP_HOST)?.toLowerCase();
  const webDistRaw = trimNonEmpty(env.CONNECT_WEB_DIST_DIR);
  const webDistDir = webDistRaw ? NodePath.resolve(cwd, webDistRaw) : undefined;

  const externalIssuerRaw = trimNonEmpty(env.CONNECT_EXTERNAL_OIDC_ISSUER);
  const externalOidcIssuer = externalIssuerRaw
    ? normalizeRelayIssuer(externalIssuerRaw)
    : undefined;
  const externalOidcAudience = trimNonEmpty(env.CONNECT_EXTERNAL_OIDC_AUDIENCE);
  if ((externalOidcIssuer === undefined) !== (externalOidcAudience === undefined)) {
    throw new Error(
      "Set CONNECT_EXTERNAL_OIDC_ISSUER and CONNECT_EXTERNAL_OIDC_AUDIENCE together.",
    );
  }
  const allowRegistration = trimNonEmpty(env.CONNECT_ALLOW_REGISTRATION)?.toLowerCase() === "true";
  const extraOidcClientIds = parseCommaList(env.CONNECT_EXTRA_OIDC_CLIENT_IDS);

  const apnsTeamId = trimNonEmpty(env.CONNECT_APNS_TEAM_ID);
  const apnsKeyId = trimNonEmpty(env.CONNECT_APNS_KEY_ID);
  const apnsPrivateKey = trimNonEmpty(env.CONNECT_APNS_PRIVATE_KEY);
  const apnsBundleId = trimNonEmpty(env.CONNECT_APNS_BUNDLE_ID);
  const apns: ConnectApnsConfig | undefined =
    apnsTeamId && apnsKeyId && apnsPrivateKey && apnsBundleId
      ? {
          teamId: apnsTeamId,
          keyId: apnsKeyId,
          privateKeyPem: decodePem(apnsPrivateKey),
          bundleId: apnsBundleId,
          useSandbox: trimNonEmpty(env.CONNECT_APNS_USE_SANDBOX)?.toLowerCase() === "true",
        }
      : undefined;

  const fcmProjectId = trimNonEmpty(env.CONNECT_FCM_PROJECT_ID);
  const fcmClientEmail = trimNonEmpty(env.CONNECT_FCM_CLIENT_EMAIL);
  const fcmPrivateKey = trimNonEmpty(env.CONNECT_FCM_PRIVATE_KEY);
  const fcm: ConnectFcmConfig | undefined =
    fcmProjectId && fcmClientEmail && fcmPrivateKey
      ? {
          projectId: fcmProjectId,
          clientEmail: fcmClientEmail,
          privateKeyPem: decodePem(fcmPrivateKey),
        }
      : undefined;

  return {
    host,
    port,
    publicUrl,
    tunnelBaseDomain,
    dataDir,
    dbPath,
    allowedWebOrigins,
    ...(hostedAppUrl !== undefined ? { hostedAppUrl } : {}),
    ...(hostedAppHost !== undefined ? { hostedAppHost } : {}),
    ...(webDistDir !== undefined ? { webDistDir } : {}),
    ...(externalOidcIssuer !== undefined ? { externalOidcIssuer } : {}),
    ...(externalOidcAudience !== undefined ? { externalOidcAudience } : {}),
    allowRegistration,
    extraOidcClientIds,
    ...(apns !== undefined ? { apns } : {}),
    ...(fcm !== undefined ? { fcm } : {}),
  };
}

export function resolveCorsAllowedOrigins(config: ConnectConfig): ReadonlySet<string> {
  const origins = new Set<string>([
    new URL(config.publicUrl).origin,
    "t3code://app",
    "t3code-dev://app",
    "t3code-fork://app",
  ]);
  for (const origin of config.allowedWebOrigins) {
    origins.add(origin);
  }
  if (config.hostedAppUrl) {
    origins.add(new URL(config.hostedAppUrl).origin);
  }
  if (config.hostedAppHost) {
    const publicProtocol = new URL(config.publicUrl).protocol;
    origins.add(`${publicProtocol}//${config.hostedAppHost}`);
    origins.add(`https://${config.hostedAppHost}`);
  }
  return origins;
}
