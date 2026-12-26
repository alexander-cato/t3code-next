import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for secure token and endpoint key generation.
// oxlint-disable effecttsgo/global-date -- Environment link proofs, health checks, and credential TTLs track wall-clock time.

import {
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentConnectRequest,
  type RelayEnvironmentConnectResponse,
  type RelayEnvironmentEndpointFailure,
  type RelayEnvironmentHealthResponse,
  type RelayEnvironmentLinkChallengeRequest,
  type RelayEnvironmentLinkChallengeResponse,
  type RelayEnvironmentLinkProofPayload,
  type RelayEnvironmentLinkRequest,
  type RelayEnvironmentLinkResponse,
  type RelayEnvironmentMintResponse,
  type RelayEnvironmentStatusResponse,
  type RelayListEnvironmentsResponse,
  type RelayManagedEndpoint,
  type RelayManagedEndpointOrigin,
  type RelayManagedEndpointProviderKind,
  type RelayManagedEndpointRecoveryRegistrationRequest,
  type RelayManagedEndpointRecoveryRegistrationResponse,
  type RelayManagedEndpointRecoveryRequest,
  type RelayManagedEndpointRecoveryResponse,
  type RelayManagedEndpointRuntimeConfig,
  type RelayOkResponse,
  RelayEnvironmentHealthResponse as RelayEnvironmentHealthResponseSchema,
  RelayEnvironmentHealthResponseProofPayload as RelayEnvironmentHealthResponseProofPayloadSchema,
  RelayEnvironmentLinkProofPayload as RelayEnvironmentLinkProofPayloadSchema,
  RelayEnvironmentMintResponse as RelayEnvironmentMintResponseSchema,
  RelayEnvironmentMintResponseProofPayload as RelayEnvironmentMintResponseProofPayloadSchema,
  RelayManagedEndpointRecoveryProofPayload as RelayManagedEndpointRecoveryProofPayloadSchema,
  isManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
} from "@t3tools/shared/relayJwt";
import * as Schema from "effect/Schema";
import * as jose from "jose";
import * as NodeCrypto from "node:crypto";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase, ManagedEndpointAllocationRow } from "../db.ts";
import type { TunnelHub } from "../tunnel/TunnelHub.ts";
import { RelayCrypto, randomHex, randomOpaqueToken, sha256Hex } from "./RelayCrypto.ts";

const LINK_CHALLENGE_TTL_MS = 10 * 60 * 1_000;
const RELAY_PROOF_TTL_SEC = 120;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

type NonEmptyString = typeof TrimmedNonEmptyString.Type;

export class ConnectServiceError {
  readonly _tag = "ConnectServiceError";
  readonly kind:
    | "link_proof_expired"
    | "link_proof_invalid"
    | "connect_not_authorized"
    | "endpoint_unavailable"
    | "endpoint_timed_out"
    | "auth_invalid"
    | "internal_error";
  readonly reason: string;
  readonly message: string;
  readonly endpointFailure?: RelayEnvironmentEndpointFailure;
  readonly endpointStatus?: number;
  readonly traceId: string;

  constructor(options: {
    readonly kind: ConnectServiceError["kind"];
    readonly reason: string;
    readonly endpointFailure?: RelayEnvironmentEndpointFailure;
    readonly endpointStatus?: number;
    readonly message?: string;
  }) {
    this.kind = options.kind;
    this.reason = options.reason;
    this.message = options.message ?? options.reason;
    if (options.endpointFailure !== undefined) this.endpointFailure = options.endpointFailure;
    if (options.endpointStatus !== undefined) this.endpointStatus = options.endpointStatus;
    this.traceId = NodeCrypto.randomUUID();
  }
}

const decodeLinkProofPayload = Schema.decodeUnknownOption(RelayEnvironmentLinkProofPayloadSchema);
const decodeRecoveryProofPayload = Schema.decodeUnknownOption(
  RelayManagedEndpointRecoveryProofPayloadSchema,
);
const decodeHealthResponse = Schema.decodeUnknownOption(RelayEnvironmentHealthResponseSchema);
const decodeHealthResponseProof = Schema.decodeUnknownOption(
  RelayEnvironmentHealthResponseProofPayloadSchema,
);
const decodeMintResponse = Schema.decodeUnknownOption(RelayEnvironmentMintResponseSchema);
const decodeMintResponseProof = Schema.decodeUnknownOption(
  RelayEnvironmentMintResponseProofPayloadSchema,
);

function parseOriginJson(raw: string | null): RelayManagedEndpointOrigin | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RelayManagedEndpointOrigin;
  } catch {
    return null;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function managedEndpointForHostname(hostname: string): RelayManagedEndpoint {
  return {
    httpBaseUrl: `https://${hostname}`,
    wsBaseUrl: `wss://${hostname}`,
    providerKind: "t3_relay",
  };
}

function toProviderKind(raw: string): RelayManagedEndpoint["providerKind"] {
  if (raw === "cloudflare_tunnel" || raw === "t3_relay") {
    return raw;
  }
  return "manual";
}

function formatEndpointFromAllocation(
  linkProviderKind: string,
  linkHttpBaseUrl: string,
  linkWsBaseUrl: string,
  allocation: ManagedEndpointAllocationRow | undefined,
): RelayManagedEndpoint {
  const providerKind = toProviderKind(linkProviderKind);
  if (isManagedEndpointProviderKind(providerKind) && allocation) {
    return {
      httpBaseUrl: `https://${allocation.hostname}`,
      wsBaseUrl: `wss://${allocation.hostname}`,
      providerKind: providerKind as RelayManagedEndpointProviderKind,
    };
  }
  return {
    httpBaseUrl: linkHttpBaseUrl,
    wsBaseUrl: linkWsBaseUrl,
    providerKind,
  };
}

export class EnvironmentService {
  private readonly config: ConnectConfig;
  private readonly db: ConnectDatabase;
  private readonly crypto: RelayCrypto;
  private readonly tunnelHub: TunnelHub;

  constructor(options: {
    readonly config: ConnectConfig;
    readonly db: ConnectDatabase;
    readonly crypto: RelayCrypto;
    readonly tunnelHub: TunnelHub;
  }) {
    this.config = options.config;
    this.db = options.db;
    this.crypto = options.crypto;
    this.tunnelHub = options.tunnelHub;
  }

  createLinkChallenge(
    userId: string,
    request: RelayEnvironmentLinkChallengeRequest,
  ): RelayEnvironmentLinkChallengeResponse {
    const challenge = randomOpaqueToken(24);
    const expiresAt = new Date(Date.now() + LINK_CHALLENGE_TTL_MS).toISOString();
    const providerKind = request.managedTunnelsEnabled ? "t3_relay" : "manual";
    this.db.createLinkChallenge({
      challenge,
      user_id: userId,
      notifications_enabled: request.notificationsEnabled ? 1 : 0,
      live_activities_enabled: request.liveActivitiesEnabled ? 1 : 0,
      managed_tunnels_enabled: request.managedTunnelsEnabled ? 1 : 0,
      provider_kind: providerKind,
      expires_at: expiresAt,
      consumed_at: null,
    });
    return {
      challenge,
      expiresAt,
      providerKind: request.managedTunnelsEnabled ? "t3_relay" : "manual",
    };
  }

  async linkEnvironment(
    userId: string,
    request: RelayEnvironmentLinkRequest,
    localUserId: string | undefined,
  ): Promise<RelayEnvironmentLinkResponse> {
    let unverifiedClaims: jose.JWTPayload;
    let protectedHeader: jose.ProtectedHeaderParameters;
    try {
      protectedHeader = jose.decodeProtectedHeader(request.proof);
      unverifiedClaims = jose.decodeJwt(request.proof);
    } catch {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }

    if (
      protectedHeader.typ !== RELAY_LINK_PROOF_TYP ||
      typeof unverifiedClaims.environmentId !== "string" ||
      typeof unverifiedClaims.environmentPublicKey !== "string"
    ) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }

    const expectedIssuer = `t3-env:${unverifiedClaims.environmentId}`;
    let verifiedClaims: jose.JWTPayload | null = null;
    try {
      const normalizedPem = unverifiedClaims.environmentPublicKey.replace(/\\n/gu, "\n").trim();
      const verifyKey = await jose.importSPKI(normalizedPem, "EdDSA");
      const result = await jose.jwtVerify(request.proof, verifyKey, {
        algorithms: ["EdDSA"],
        typ: RELAY_LINK_PROOF_TYP,
        issuer: expectedIssuer,
        audience: this.config.publicUrl,
        clockTolerance: 60,
      });
      verifiedClaims = result.payload;
    } catch (error) {
      if (error instanceof jose.errors.JWTExpired) {
        throw new ConnectServiceError({
          kind: "link_proof_expired",
          reason: "environment_link_proof_expired",
        });
      }
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }

    const parsedOption = decodeLinkProofPayload(verifiedClaims);
    if (parsedOption._tag === "None") {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }
    const proof: RelayEnvironmentLinkProofPayload = parsedOption.value;
    if (
      proof.sub !== proof.environmentId ||
      proof.descriptor.environmentId !== proof.environmentId
    ) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "descriptor_mismatch",
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nowSec = Math.floor(nowMs / 1_000);
    const challengeRow = this.db.consumeLinkChallenge(proof.challenge, userId, nowIso);
    if (!challengeRow) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "challenge_invalid",
      });
    }

    if (!this.db.consumeDpopJti(`link:${proof.jti}`, proof.exp + 60, nowSec)) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "replayed_nonce",
      });
    }

    const managedTunnelsEnabled =
      request.managedTunnelsEnabled && challengeRow.managed_tunnels_enabled === 1;
    const expectedProviderKind = managedTunnelsEnabled ? challengeRow.provider_kind : "manual";
    if (proof.endpoint.providerKind !== expectedProviderKind) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }
    const scopeSet = new Set(proof.scopes);
    if (
      ((request.notificationsEnabled || request.liveActivitiesEnabled) &&
        !scopeSet.has("agent_activity_notifications")) ||
      (managedTunnelsEnabled && !scopeSet.has("managed_tunnels"))
    ) {
      throw new ConnectServiceError({
        kind: "link_proof_invalid",
        reason: "invalid_signature_or_scope",
      });
    }

    const { endpoint, endpointRuntime, environmentCredential, disconnectedTunnelId } =
      this.db.transaction(() => {
        if (
          !this.config.externalOidcIssuer &&
          (!localUserId || !this.db.findUserById(localUserId))
        ) {
          throw new ConnectServiceError({ kind: "auth_invalid", reason: "invalid_bearer" });
        }

        const existingLink = this.db.getEnvironmentLinkForUser(userId, proof.environmentId);
        if (
          this.db
            .listEnvironmentLinksByEnvironment(proof.environmentId)
            .some(
              (link) => link.environment_public_key.trim() !== proof.environmentPublicKey.trim(),
            )
        ) {
          throw new ConnectServiceError({
            kind: "link_proof_invalid",
            reason: "environment_key_mismatch",
          });
        }
        if (
          managedTunnelsEnabled &&
          !LOOPBACK_HOSTS.has(proof.origin.localHttpHost.toLowerCase())
        ) {
          throw new ConnectServiceError({
            kind: "link_proof_invalid",
            reason: "origin_not_allowed",
          });
        }

        let endpoint: RelayManagedEndpoint;
        let endpointRuntime: RelayManagedEndpointRuntimeConfig | null = null;
        let disconnectedTunnelId: string | undefined;

        if (managedTunnelsEnabled) {
          const existingAlloc = this.db.getAllocationByEnvironment(proof.environmentId);
          const endpointKey = existingAlloc?.endpoint_key ?? randomHex(8);
          const tunnelId = existingAlloc?.tunnel_id ?? NodeCrypto.randomUUID();
          const tunnelName = existingAlloc?.tunnel_name ?? `t3relay-${endpointKey}`;
          const hostname =
            existingAlloc?.hostname ?? `${endpointKey}.${this.config.tunnelBaseDomain}`;
          const connectorToken = randomOpaqueToken(32);

          disconnectedTunnelId = tunnelId;
          this.db.upsertAllocation({
            environment_id: proof.environmentId,
            endpoint_key: endpointKey,
            tunnel_id: tunnelId,
            tunnel_name: tunnelName,
            hostname,
            connector_token_hash: sha256Hex(connectorToken),
            origin_json: JSON.stringify(proof.origin),
            ready_at: null,
            created_at: existingAlloc?.created_at ?? nowIso,
            updated_at: nowIso,
          });

          endpoint = {
            httpBaseUrl: `https://${hostname}`,
            wsBaseUrl: `wss://${hostname}`,
            providerKind: "t3_relay",
          };
          endpointRuntime = {
            providerKind: "t3_relay",
            connectorToken,
            tunnelId,
            tunnelName,
            ...(proof.origin.transport === "pinned_tls"
              ? { transport: "pinned_tls" as const }
              : {}),
          };
        } else {
          endpoint = proof.endpoint;
          endpointRuntime = null;
        }

        const environmentCredential = randomOpaqueToken(32);
        this.db.upsertEnvironmentLink({
          user_id: userId,
          environment_id: proof.environmentId,
          environment_public_key: proof.environmentPublicKey,
          credential_hash: sha256Hex(environmentCredential),
          label: proof.descriptor.label,
          http_base_url: endpoint.httpBaseUrl,
          ws_base_url: endpoint.wsBaseUrl,
          provider_kind: endpoint.providerKind,
          notifications_enabled: request.notificationsEnabled ? 1 : 0,
          live_activities_enabled: request.liveActivitiesEnabled ? 1 : 0,
          hold_webhooks_while_offline: existingLink?.hold_webhooks_while_offline ?? 0,
          linked_at: nowIso,
        });
        if (!managedTunnelsEnabled) {
          disconnectedTunnelId = this.db.clearUnownedAllocationConnector(
            proof.environmentId,
            nowIso,
          );
        }

        return { endpoint, endpointRuntime, environmentCredential, disconnectedTunnelId };
      });
    if (disconnectedTunnelId) this.tunnelHub.disconnectTunnel(disconnectedTunnelId);

    return {
      ok: true,
      cloudUserId: userId,
      environmentId: proof.environmentId,
      endpoint,
      endpointRuntime,
      relayIssuer: this.config.publicUrl,
      environmentCredential,
      cloudMintPublicKey: this.crypto.cloudMintKey.publicKeyPem,
    };
  }

  listEnvironments(userId: string): RelayListEnvironmentsResponse {
    const links = this.db.listEnvironmentLinksForUser(userId);
    const environments: Array<RelayClientEnvironmentRecord> = links.map((link) => {
      const allocation = isManagedEndpointProviderKind(toProviderKind(link.provider_kind))
        ? this.db.getAllocationByEnvironment(link.environment_id)
        : undefined;
      const origin = allocation ? parseOriginJson(allocation.origin_json) : null;
      const endpoint = formatEndpointFromAllocation(
        link.provider_kind,
        link.http_base_url,
        link.ws_base_url,
        allocation,
      );
      return {
        environmentId: link.environment_id as EnvironmentId,
        label: (link.label || "Environment") as NonEmptyString,
        endpoint,
        linkedAt: link.linked_at as NonEmptyString,
        ...(origin?.transport === "pinned_tls" ? { transport: "pinned_tls" as const } : {}),
      };
    });
    return { environments };
  }

  unlinkEnvironment(userId: string, environmentId: string): RelayOkResponse {
    const tunnelId = this.db.transaction(() => {
      this.db.deleteEnvironmentLink(userId, environmentId);
      return this.db.clearUnownedAllocationConnector(environmentId, new Date().toISOString());
    });
    if (tunnelId) this.tunnelHub.disconnectTunnel(tunnelId);
    return { ok: true };
  }

  releaseEnvironmentTunnel(userId: string, environmentId: string): RelayOkResponse {
    const link = this.db.getEnvironmentLinkForUser(userId, environmentId);
    if (!link) {
      return { ok: true };
    }
    const allocation = this.db.getAllocationByEnvironment(environmentId);
    if (allocation) {
      this.tunnelHub.disconnectTunnel(allocation.tunnel_id);
      this.db.clearAllocationConnector(environmentId, new Date().toISOString());
    }
    return { ok: true };
  }

  async registerManagedEndpointRecovery(
    environmentId: string,
    environmentPublicKey: string,
    request: RelayManagedEndpointRecoveryRegistrationRequest,
  ): Promise<RelayManagedEndpointRecoveryRegistrationResponse> {
    const verified = await this.crypto.verifyEnvironmentJwt({
      token: request.proof,
      publicKeyPem: environmentPublicKey,
      typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
      issuer: `t3-env:${environmentId}`,
      audience: this.config.publicUrl,
    });
    const decoded = verified ? decodeRecoveryProofPayload(verified) : null;
    if (!decoded || decoded._tag === "None" || decoded.value.action !== "register") {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "invalid_bearer",
      });
    }
    const payload = decoded.value;
    if (
      payload.environmentId !== environmentId ||
      payload.cloudUserId !== request.cloudUserId ||
      payload.tunnelId !== request.tunnelId ||
      stableStringify(payload.origin) !== stableStringify(request.origin)
    ) {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "not_authorized",
      });
    }
    return this.db.transaction(() => {
      const link = this.db.getEnvironmentLinkForUser(request.cloudUserId, environmentId);
      const allocation = this.db.getAllocationByEnvironment(environmentId);
      if (
        !link ||
        !isManagedEndpointProviderKind(toProviderKind(link.provider_kind)) ||
        !allocation ||
        allocation.tunnel_id !== request.tunnelId ||
        allocation.connector_token_hash === null
      ) {
        return { status: "recovery_required" };
      }
      if (link.environment_public_key !== environmentPublicKey) {
        throw new ConnectServiceError({ kind: "auth_invalid", reason: "not_authorized" });
      }
      this.db.updateAllocationOrigin(
        environmentId,
        JSON.stringify(request.origin),
        new Date().toISOString(),
      );
      return { status: "ready" };
    });
  }

  async recoverManagedEndpoint(
    environmentId: string,
    environmentPublicKey: string,
    request: RelayManagedEndpointRecoveryRequest,
  ): Promise<RelayManagedEndpointRecoveryResponse> {
    const verified = await this.crypto.verifyEnvironmentJwt({
      token: request.proof,
      publicKeyPem: environmentPublicKey,
      typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
      issuer: `t3-env:${environmentId}`,
      audience: this.config.publicUrl,
    });
    const decoded = verified ? decodeRecoveryProofPayload(verified) : null;
    if (!decoded || decoded._tag === "None" || decoded.value.action !== "recover") {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "invalid_bearer",
      });
    }
    const payload = decoded.value;
    if (
      payload.environmentId !== environmentId ||
      payload.cloudUserId !== request.cloudUserId ||
      stableStringify(payload.origin) !== stableStringify(request.origin)
    ) {
      throw new ConnectServiceError({
        kind: "auth_invalid",
        reason: "not_authorized",
      });
    }
    if (
      !LOOPBACK_HOSTS.has(request.origin.localHttpHost.toLowerCase()) ||
      !this.db.consumeDpopJti(
        `recovery:${environmentId}:${payload.jti}`,
        payload.exp + 60,
        Math.floor(Date.now() / 1_000),
      )
    ) {
      throw new ConnectServiceError({ kind: "auth_invalid", reason: "not_authorized" });
    }

    const nowIso = new Date().toISOString();
    const connectorToken = randomOpaqueToken(32);
    const allocation = this.db.transaction(() => {
      const link = this.db.getEnvironmentLinkForUser(request.cloudUserId, environmentId);
      const existingAllocation = this.db.getAllocationByEnvironment(environmentId);
      if (
        !link ||
        !isManagedEndpointProviderKind(toProviderKind(link.provider_kind)) ||
        !existingAllocation
      ) {
        throw new ConnectServiceError({
          kind: "connect_not_authorized",
          reason: "managed_endpoint_allocation_not_found",
        });
      }
      if (link.environment_public_key !== environmentPublicKey) {
        throw new ConnectServiceError({ kind: "auth_invalid", reason: "not_authorized" });
      }
      this.db.rotateAllocationConnectorTokenHash(environmentId, sha256Hex(connectorToken), nowIso);
      this.db.updateAllocationOrigin(environmentId, JSON.stringify(request.origin), nowIso);
      return existingAllocation;
    });
    this.tunnelHub.disconnectTunnel(allocation.tunnel_id);

    return {
      endpoint: managedEndpointForHostname(allocation.hostname),
      endpointRuntime: {
        providerKind: "t3_relay",
        connectorToken: connectorToken as NonEmptyString,
        tunnelId: allocation.tunnel_id as NonEmptyString,
        tunnelName: allocation.tunnel_name as NonEmptyString,
        ...(request.origin.transport === "pinned_tls" ? { transport: "pinned_tls" as const } : {}),
      },
    };
  }

  private resolveAuthorizedManagedAllocation(
    userId: string,
    environmentId: string,
  ): {
    readonly link: NonNullable<ReturnType<ConnectDatabase["getEnvironmentLinkForUser"]>>;
    readonly allocation: ManagedEndpointAllocationRow;
    readonly endpoint: RelayManagedEndpoint;
  } {
    const link = this.db.getEnvironmentLinkForUser(userId, environmentId);
    if (!link) {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "environment_link_not_found",
      });
    }
    if (!isManagedEndpointProviderKind(toProviderKind(link.provider_kind))) {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "endpoint_provider_not_managed",
      });
    }
    const allocation = this.db.getAllocationByEnvironment(environmentId);
    if (!allocation) {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "managed_endpoint_allocation_not_found",
      });
    }
    const origin = parseOriginJson(allocation.origin_json);
    if (origin?.transport === "pinned_tls") {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "endpoint_provider_not_managed",
      });
    }
    return {
      link,
      allocation,
      endpoint: managedEndpointForHostname(allocation.hostname),
    };
  }

  async getEnvironmentStatus(
    userId: string,
    environmentId: string,
  ): Promise<RelayEnvironmentStatusResponse> {
    const { link, allocation, endpoint } = this.resolveAuthorizedManagedAllocation(
      userId,
      environmentId,
    );
    const nowMs = Date.now();
    const checkedAt = new Date(nowMs).toISOString() as NonEmptyString;
    const traceId = NodeCrypto.randomUUID() as NonEmptyString;

    if (allocation.connector_token_hash === null) {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: "Environment tunnel has been released.",
        endpointFailure: "tunnel_down",
        offlineReason: "tunnel_released",
        traceId,
      };
    }

    const nonce = NodeCrypto.randomUUID();
    const nowSec = Math.floor(nowMs / 1_000);
    const proof = await this.crypto.signCloudMintJwt(RELAY_HEALTH_REQUEST_TYP, {
      iss: this.config.publicUrl,
      aud: `t3-env:${environmentId}`,
      sub: userId,
      jti: NodeCrypto.randomUUID(),
      iat: nowSec,
      exp: nowSec + RELAY_PROOF_TTL_SEC,
      environmentId,
      nonce,
      scope: ["environment:status"],
    });

    const fetched = await this.tunnelHub.fetchThroughTunnel(
      allocation.tunnel_id,
      allocation.hostname,
      {
        method: "POST",
        path: "/api/t3-connect/health",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proof }),
        timeoutMs: 10_000,
      },
    );

    if (!fetched.ok) {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: fetched.message as NonEmptyString,
        endpointFailure:
          fetched.reason === "offline"
            ? "tunnel_down"
            : fetched.reason === "timeout"
              ? "timeout"
              : "origin_unreachable",
        traceId,
      };
    }

    if (fetched.status < 200 || fetched.status >= 300) {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: `Environment health endpoint returned HTTP ${fetched.status}.` as NonEmptyString,
        endpointFailure: "origin_unreachable",
        endpointStatus: fetched.status,
        traceId,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fetched.body.toString("utf8"));
    } catch {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: "Environment health response was not valid JSON." as NonEmptyString,
        endpointFailure: "invalid_response",
        traceId,
      };
    }

    const decodedResponse = decodeHealthResponse(parsedJson);
    if (decodedResponse._tag === "None") {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: "Environment health response failed schema validation." as NonEmptyString,
        endpointFailure: "invalid_response",
        traceId,
      };
    }

    const healthResponse: RelayEnvironmentHealthResponse = decodedResponse.value;
    const verified = await this.crypto.verifyEnvironmentJwt({
      token: healthResponse.proof,
      publicKeyPem: link.environment_public_key,
      typ: RELAY_HEALTH_RESPONSE_TYP,
      issuer: `t3-env:${environmentId}`,
      audience: this.config.publicUrl,
    });
    const decodedProof = verified ? decodeHealthResponseProof(verified) : null;
    if (
      !decodedProof ||
      decodedProof._tag === "None" ||
      healthResponse.environmentId !== environmentId ||
      decodedProof.value.environmentId !== environmentId ||
      decodedProof.value.requestNonce !== nonce ||
      decodedProof.value.status !== "online" ||
      decodedProof.value.checkedAt !== healthResponse.checkedAt ||
      stableStringify(decodedProof.value.descriptor) !== stableStringify(healthResponse.descriptor)
    ) {
      return {
        environmentId: environmentId as EnvironmentId,
        endpoint,
        status: "offline",
        checkedAt,
        error: "Environment health proof verification failed." as NonEmptyString,
        endpointFailure: "invalid_response",
        traceId,
      };
    }

    return {
      environmentId: environmentId as EnvironmentId,
      endpoint,
      status: "online",
      checkedAt,
      descriptor: healthResponse.descriptor,
      traceId,
    };
  }

  async connectEnvironment(
    userId: string,
    environmentId: string,
    thumbprint: string,
    request: RelayEnvironmentConnectRequest,
  ): Promise<RelayEnvironmentConnectResponse> {
    const requestedThumbprint = request.clientProofKeyThumbprint ?? request.clientKeyThumbprint;
    if (requestedThumbprint !== undefined && requestedThumbprint !== thumbprint) {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "client_proof_key_thumbprint_missing",
      });
    }

    const { link, allocation, endpoint } = this.resolveAuthorizedManagedAllocation(
      userId,
      environmentId,
    );
    if (allocation.connector_token_hash === null) {
      throw new ConnectServiceError({
        kind: "connect_not_authorized",
        reason: "managed_endpoint_allocation_not_ready",
      });
    }

    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1_000);
    const nonce = NodeCrypto.randomUUID();
    const proof = await this.crypto.signCloudMintJwt(RELAY_MINT_REQUEST_TYP, {
      iss: this.config.publicUrl,
      aud: `t3-env:${environmentId}`,
      sub: userId,
      jti: NodeCrypto.randomUUID(),
      iat: nowSec,
      exp: nowSec + RELAY_PROOF_TTL_SEC,
      environmentId,
      clientProofKeyThumbprint: thumbprint,
      cnf: { jkt: thumbprint },
      ...(request.deviceId ? { deviceId: request.deviceId } : {}),
      nonce,
      scope: ["environment:connect"],
    });

    const fetched = await this.tunnelHub.fetchThroughTunnel(
      allocation.tunnel_id,
      allocation.hostname,
      {
        method: "POST",
        path: "/api/t3-connect/mint-credential",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proof }),
        timeoutMs: 10_000,
      },
    );

    if (!fetched.ok) {
      if (fetched.reason === "timeout") {
        throw new ConnectServiceError({
          kind: "endpoint_timed_out",
          reason: "environment_endpoint_timed_out",
        });
      }
      throw new ConnectServiceError({
        kind: "endpoint_unavailable",
        reason: "endpoint_request_failed",
        endpointFailure: fetched.reason === "offline" ? "tunnel_down" : "origin_unreachable",
      });
    }

    if (fetched.status < 200 || fetched.status >= 300) {
      throw new ConnectServiceError({
        kind: "endpoint_unavailable",
        reason: "endpoint_request_failed",
        endpointFailure: "origin_unreachable",
        endpointStatus: fetched.status,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(fetched.body.toString("utf8"));
    } catch {
      throw new ConnectServiceError({
        kind: "endpoint_unavailable",
        reason: "endpoint_response_invalid",
        endpointFailure: "invalid_response",
      });
    }

    const decodedMint = decodeMintResponse(parsedJson);
    if (decodedMint._tag === "None") {
      throw new ConnectServiceError({
        kind: "endpoint_unavailable",
        reason: "endpoint_response_invalid",
        endpointFailure: "invalid_response",
      });
    }

    const mintResponse: RelayEnvironmentMintResponse = decodedMint.value;
    const verified = await this.crypto.verifyEnvironmentJwt({
      token: mintResponse.proof,
      publicKeyPem: link.environment_public_key,
      typ: RELAY_MINT_RESPONSE_TYP,
      issuer: `t3-env:${environmentId}`,
      audience: this.config.publicUrl,
    });
    const decodedProof = verified ? decodeMintResponseProof(verified) : null;
    if (
      !decodedProof ||
      decodedProof._tag === "None" ||
      decodedProof.value.environmentId !== environmentId ||
      decodedProof.value.clientProofKeyThumbprint !== thumbprint ||
      decodedProof.value.requestNonce !== nonce ||
      decodedProof.value.credential !== mintResponse.credential
    ) {
      throw new ConnectServiceError({
        kind: "endpoint_unavailable",
        reason: "endpoint_response_invalid",
        endpointFailure: "invalid_response",
      });
    }

    return {
      environmentId: environmentId as EnvironmentId,
      endpoint,
      credential: mintResponse.credential,
      expiresAt: mintResponse.expiresAt,
    };
  }
}
