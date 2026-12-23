// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for trace IDs and SHA-256 credential lookup.
import {
  DEFAULT_MANAGED_TUNNEL_LIMIT,
  RelayAccessTokenType,
  RelayApi,
  RelayAuthInvalidError,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayDpopClientAuth,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentAuth,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentConnectNotAuthorizedReason,
  RelayEnvironmentConnectScope,
  RelayEnvironmentEndpointTimedOutError,
  RelayEnvironmentEndpointUnavailableError,
  RelayEnvironmentEndpointUnavailableReason,
  RelayEnvironmentLinkProofExpiredError,
  RelayEnvironmentLinkProofInvalidError,
  RelayEnvironmentLinkProofInvalidReason,
  RelayEnvironmentPrincipal,
  RelayEnvironmentStatusScope,
  RelayInternalError,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NodeCrypto from "node:crypto";

import type { ConnectConfig } from "../config.ts";
import type { ConnectDatabase } from "../db.ts";
import { ConnectServiceError, type EnvironmentService } from "./EnvironmentService.ts";
import type { HookService } from "./HookService.ts";
import type { PushService } from "./PushService.ts";
import { type RelayCrypto, sha256Hex } from "./RelayCrypto.ts";

const LocalConnectUserId = Context.Reference<string | undefined>("connect/LocalConnectUserId", {
  defaultValue: () => undefined,
});

export interface RelayApiDeps {
  readonly config: ConnectConfig;
  readonly db: ConnectDatabase;
  readonly crypto: RelayCrypto;
  readonly environments: EnvironmentService;
  readonly push: PushService;
  readonly hooks: HookService;
}

function readBearerCredential(credential: Redacted.Redacted<string>): string {
  const raw = Redacted.value(credential).trimStart();
  return raw.replace(/^(?:Bearer|DPoP)\s+/iu, "");
}

function internalError(reason: "internal_error" | "upstream_unavailable" = "internal_error") {
  return new RelayInternalError({
    code: "internal_error",
    reason,
    traceId: NodeCrypto.randomUUID(),
  });
}

function authInvalidError(
  reason: "missing_bearer" | "invalid_bearer" | "invalid_dpop" | "not_authorized",
  traceId: string = NodeCrypto.randomUUID(),
) {
  return new RelayAuthInvalidError({
    code: "auth_invalid",
    reason,
    ...(reason === "invalid_dpop" ? { dpopFailureReason: "invalid_proof" as const } : {}),
    traceId,
  });
}

function mapEnvironmentLinkError(cause: unknown) {
  if (cause instanceof ConnectServiceError) {
    if (cause.kind === "link_proof_expired") {
      return new RelayEnvironmentLinkProofExpiredError({
        code: "environment_link_proof_expired",
        traceId: cause.traceId,
      });
    }
    if (cause.kind === "link_proof_invalid") {
      return new RelayEnvironmentLinkProofInvalidError({
        code: "environment_link_proof_invalid",
        reason: cause.reason as RelayEnvironmentLinkProofInvalidReason,
        traceId: cause.traceId,
      });
    }
    if (cause.kind === "auth_invalid") {
      return authInvalidError(
        cause.reason as "missing_bearer" | "invalid_bearer" | "invalid_dpop" | "not_authorized",
        cause.traceId,
      );
    }
  }
  return internalError();
}

function mapEnvironmentConnectError(cause: unknown) {
  if (cause instanceof ConnectServiceError) {
    if (cause.kind === "connect_not_authorized") {
      return new RelayEnvironmentConnectNotAuthorizedError({
        code: "environment_connect_not_authorized",
        reason: cause.reason as RelayEnvironmentConnectNotAuthorizedReason,
        traceId: cause.traceId,
      });
    }
    if (cause.kind === "endpoint_timed_out") {
      return new RelayEnvironmentEndpointTimedOutError({
        code: "environment_endpoint_timed_out",
        traceId: cause.traceId,
      });
    }
    if (cause.kind === "endpoint_unavailable") {
      return new RelayEnvironmentEndpointUnavailableError({
        code: "environment_endpoint_unavailable",
        reason: cause.reason as RelayEnvironmentEndpointUnavailableReason,
        ...(cause.endpointFailure ? { endpointFailure: cause.endpointFailure } : {}),
        ...(cause.endpointStatus !== undefined ? { endpointStatus: cause.endpointStatus } : {}),
        traceId: cause.traceId,
      });
    }
    if (cause.kind === "auth_invalid") {
      return authInvalidError(
        cause.reason as "missing_bearer" | "invalid_bearer" | "invalid_dpop" | "not_authorized",
        cause.traceId,
      );
    }
  }
  return internalError();
}

function mapServerApiError(cause: unknown) {
  if (cause instanceof ConnectServiceError && cause.kind === "connect_not_authorized") {
    return authInvalidError("not_authorized", cause.traceId);
  }
  if (cause instanceof ConnectServiceError && cause.kind === "auth_invalid") {
    return authInvalidError(
      cause.reason as "missing_bearer" | "invalid_bearer" | "invalid_dpop" | "not_authorized",
      cause.traceId,
    );
  }
  return internalError();
}

function requestPathname(urlString: string): string {
  try {
    return new URL(urlString, "http://relay.local").pathname;
  } catch {
    return urlString.split("?")[0] ?? "/";
  }
}

const requireDpopCheck = Effect.fn("RelayHttpApi.requireDpopCheck")(function* (
  deps: RelayApiDeps,
  requiredScope:
    | typeof RelayEnvironmentConnectScope
    | typeof RelayEnvironmentStatusScope
    | typeof RelayMobileRegistrationScope,
) {
  const principal = yield* RelayClientPrincipal;
  const expectedThumbprint = principal.proofKeyThumbprint;
  if (!expectedThumbprint || !principal.dpopScopes?.includes(requiredScope)) {
    return yield* authInvalidError("not_authorized");
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const expectedUrl = `${deps.config.publicUrl}${requestPathname(request.url)}`;
  const verification = yield* Effect.tryPromise({
    try: () =>
      deps.crypto.verifyDpopProof({
        proof: request.headers.dpop,
        method: request.method,
        url: expectedUrl,
        expectedThumbprint,
        expectedAccessToken: principal.token,
      }),
    catch: () => internalError(),
  });
  if (!verification.ok) {
    return yield* authInvalidError("invalid_dpop");
  }
  return {
    userId: principal.userId,
    thumbprint: verification.proof.jkt,
  };
});

export function createRelayWebHandler(deps: RelayApiDeps) {
  const layerClientAuth = Layer.effect(
    RelayClientAuth,
    Effect.sync(() => ({
      clientBearer: Effect.fn("RelayHttpApi.clientBearer")(function* <A, E>(
        httpEffect: Effect.Effect<A, E, RelayClientPrincipal>,
        { credential }: { readonly credential: Redacted.Redacted<string> },
      ) {
        const token = readBearerCredential(credential);
        if (!token) {
          return yield* authInvalidError("missing_bearer");
        }
        const principal = yield* Effect.tryPromise({
          try: () => deps.crypto.verifyClientBearerToken(token),
          catch: () => authInvalidError("invalid_bearer"),
        });
        if (!principal) {
          return yield* authInvalidError("invalid_bearer");
        }
        return yield* httpEffect.pipe(
          Effect.provideService(RelayClientPrincipal, {
            userId: principal.accountId,
            token,
          }),
          Effect.provideService(
            LocalConnectUserId,
            principal.mode === "builtin_oidc" ? principal.subject : undefined,
          ),
        );
      }),
    })),
  );

  const layerDpopClientAuth = Layer.effect(
    RelayDpopClientAuth,
    Effect.sync(() => ({
      relayDpop: Effect.fn("RelayHttpApi.relayDpop")(function* <A, E>(
        httpEffect: Effect.Effect<A, E, RelayClientPrincipal>,
        { credential }: { readonly credential: Redacted.Redacted<string> },
      ) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rawAuth = request.headers.authorization;
        if (!rawAuth || !/^DPoP\s+/iu.test(rawAuth)) {
          return yield* authInvalidError("invalid_bearer");
        }
        const token = readBearerCredential(credential);
        const verified = yield* Effect.tryPromise({
          try: () => deps.crypto.verifyDpopAccessToken(token),
          catch: () => authInvalidError("invalid_bearer"),
        });
        if (!verified) {
          return yield* authInvalidError("invalid_bearer");
        }
        const validScopes = verified.scopes.filter(
          (
            s,
          ): s is
            | typeof RelayEnvironmentConnectScope
            | typeof RelayEnvironmentStatusScope
            | typeof RelayMobileRegistrationScope =>
            s === RelayEnvironmentConnectScope ||
            s === RelayEnvironmentStatusScope ||
            s === RelayMobileRegistrationScope,
        );
        return yield* httpEffect.pipe(
          Effect.provideService(RelayClientPrincipal, {
            userId: verified.userId,
            token,
            proofKeyThumbprint: verified.jkt,
            dpopScopes: validScopes,
          }),
        );
      }),
    })),
  );

  const layerEnvironmentAuth = Layer.effect(
    RelayEnvironmentAuth,
    Effect.sync(() => ({
      environmentBearer: Effect.fn("RelayHttpApi.environmentBearer")(function* <A, E>(
        httpEffect: Effect.Effect<A, E, RelayEnvironmentPrincipal>,
        { credential }: { readonly credential: Redacted.Redacted<string> },
      ) {
        const token = readBearerCredential(credential);
        if (!token) {
          return yield* authInvalidError("missing_bearer");
        }
        const link = deps.db.getEnvironmentLinkByCredentialHash(sha256Hex(token));
        if (!link) {
          return yield* authInvalidError("not_authorized");
        }
        return yield* httpEffect.pipe(
          Effect.provideService(RelayEnvironmentPrincipal, {
            environmentId: link.environment_id,
            environmentPublicKey: link.environment_public_key,
          }),
        );
      }),
    })),
  );

  const layerHealth = HttpApiBuilder.group(RelayApi, "health", (handlers) =>
    handlers.handle("health", () => Effect.succeed({ ok: true, service: "relay" as const })),
  );

  const layerMetadata = HttpApiBuilder.group(RelayApi, "metadata", (handlers) =>
    handlers
      // This relay never rotates its mint key, so there is no manifest to follow.
      .handle("cloudMintKeys", () => Effect.succeed({ manifests: [] }))
      .handle("authorizationServer", () =>
        Effect.succeed({
          issuer: deps.config.publicUrl,
          token_endpoint: `${deps.config.publicUrl}/v1/client/dpop-token`,
          grant_types_supported: [RelayDpopTokenExchangeGrantType],
          token_endpoint_auth_methods_supported: ["none" as const],
          dpop_signing_alg_values_supported: ["ES256" as const],
          scopes_supported: [
            RelayEnvironmentConnectScope,
            RelayEnvironmentStatusScope,
            RelayMobileRegistrationScope,
          ],
          managed_endpoint_provider: "t3_relay" as const,
        }),
      )
      .handle("protectedResource", () =>
        Effect.succeed({
          resource: deps.config.publicUrl,
          authorization_servers: [deps.config.publicUrl],
          scopes_supported: [
            RelayEnvironmentConnectScope,
            RelayEnvironmentStatusScope,
            RelayMobileRegistrationScope,
          ],
          dpop_bound_access_tokens_required: true,
          dpop_signing_alg_values_supported: ["ES256" as const],
        }),
      ),
  );

  const layerToken = HttpApiBuilder.group(RelayApi, "token", (handlers) =>
    handlers.handle("exchangeDpopAccessToken", ({ headers, payload }) =>
      Effect.gen(function* () {
        if (normalizeRelayIssuer(payload.resource) !== deps.config.publicUrl) {
          return yield* authInvalidError("not_authorized");
        }
        const subjectPrincipal = yield* Effect.tryPromise({
          try: () => deps.crypto.verifyClientBearerToken(payload.subject_token),
          catch: () => internalError(),
        });
        if (!subjectPrincipal) {
          return yield* authInvalidError("invalid_bearer");
        }
        const dpopResult = yield* Effect.tryPromise({
          try: () =>
            deps.crypto.verifyDpopProof({
              proof: headers.dpop,
              method: "POST",
              url: `${deps.config.publicUrl}/v1/client/dpop-token`,
            }),
          catch: () => internalError(),
        });
        if (!dpopResult.ok) {
          return yield* authInvalidError("invalid_dpop");
        }

        const requestedScopes = payload.scope
          .split(/\s+/u)
          .map((s) => s.trim())
          .filter(
            (s) =>
              s === RelayEnvironmentConnectScope ||
              s === RelayEnvironmentStatusScope ||
              s === RelayMobileRegistrationScope,
          );
        const grantedScope = requestedScopes.join(" ");
        if (!grantedScope) {
          return yield* authInvalidError("not_authorized");
        }

        const ttlSec = 600;
        const accessToken = yield* Effect.tryPromise({
          try: () =>
            deps.crypto.signDpopAccessToken({
              userId: subjectPrincipal.accountId,
              ...(subjectPrincipal.mode === "builtin_oidc"
                ? { localUserId: subjectPrincipal.subject }
                : {}),
              jkt: dpopResult.proof.jkt,
              scope: grantedScope,
              ttlSec,
            }),
          catch: () => internalError(),
        });

        return {
          access_token: accessToken,
          issued_token_type: RelayAccessTokenType,
          token_type: "DPoP" as const,
          expires_in: ttlSec,
          scope: grantedScope,
        };
      }),
    ),
  );

  const layerClient = HttpApiBuilder.group(RelayApi, "client", (handlers) =>
    handlers
      .handle("listEnvironments", () =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.environments.listEnvironments(principal.userId);
        }),
      )
      .handle("listDevices", () =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.push.listDevicesV1(principal.userId);
        }),
      )
      .handle("listDevicesV2", () =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.push.listDevicesV2(principal.userId);
        }),
      )
      .handle("createEnvironmentLinkChallenge", ({ payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.environments.createLinkChallenge(principal.userId, payload);
        }),
      )
      .handle("linkEnvironment", ({ payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          const localUserId = yield* LocalConnectUserId;
          return yield* Effect.tryPromise({
            try: () => deps.environments.linkEnvironment(principal.userId, payload, localUserId),
            catch: mapEnvironmentLinkError,
          });
        }),
      )
      .handle("unlinkEnvironment", ({ params }) =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.environments.unlinkEnvironment(principal.userId, params.environmentId);
        }),
      )
      .handle("releaseEnvironmentTunnel", ({ params }) =>
        Effect.gen(function* () {
          const principal = yield* RelayClientPrincipal;
          return deps.environments.releaseEnvironmentTunnel(principal.userId, params.environmentId);
        }),
      )
      .handle("getT3ChatLink", () =>
        Effect.succeed({
          available: false,
          link: null,
          maxTunnelsOverride: Math.max(DEFAULT_MANAGED_TUNNEL_LIMIT, 100),
        }),
      )
      .handle("createT3ChatLinkRequest", () => Effect.fail(internalError("upstream_unavailable")))
      .handle("unlinkT3Chat", () => Effect.succeed({ ok: true }))
      // Machines join a self-hosted relay by signing in, so none ever ask to be let in.
      .handle("listHostRequests", () => Effect.succeed({ requests: [] }))
      .handle("approveHostRequest", () => Effect.fail(internalError("upstream_unavailable")))
      .handle("rejectHostRequest", () => Effect.fail(internalError("upstream_unavailable"))),
  );

  const layerHostEnrollment = HttpApiBuilder.group(RelayApi, "hostEnrollment", (handlers) =>
    handlers
      .handle("createHostRequest", () => Effect.fail(internalError("upstream_unavailable")))
      .handle("pollHostRequest", () => Effect.fail(internalError("upstream_unavailable")))
      .handle("cancelHostRequest", () => Effect.fail(internalError("upstream_unavailable")))
      .handle("linkHostRequest", () => Effect.fail(internalError("upstream_unavailable"))),
  );

  const layerDpopClient = HttpApiBuilder.group(RelayApi, "dpopClient", (handlers) =>
    handlers
      .handle("connectEnvironment", ({ params, payload }) =>
        Effect.gen(function* () {
          const { userId, thumbprint } = yield* requireDpopCheck(
            deps,
            RelayEnvironmentConnectScope,
          );
          return yield* Effect.tryPromise({
            try: () =>
              deps.environments.connectEnvironment(
                userId,
                params.environmentId,
                thumbprint,
                payload,
              ),
            catch: mapEnvironmentConnectError,
          });
        }),
      )
      .handle("getEnvironmentStatus", ({ params }) =>
        Effect.gen(function* () {
          const { userId } = yield* requireDpopCheck(deps, RelayEnvironmentStatusScope);
          return yield* Effect.tryPromise({
            try: () => deps.environments.getEnvironmentStatus(userId, params.environmentId),
            catch: mapEnvironmentConnectError,
          });
        }),
      ),
  );

  const layerMobile = HttpApiBuilder.group(RelayApi, "mobile", (handlers) =>
    handlers
      .handle("registerDevice", ({ payload }) =>
        Effect.gen(function* () {
          const { userId } = yield* requireDpopCheck(deps, RelayMobileRegistrationScope);
          return deps.push.registerDevice(userId, payload);
        }),
      )
      .handle("registerLiveActivity", ({ payload }) =>
        Effect.gen(function* () {
          const { userId } = yield* requireDpopCheck(deps, RelayMobileRegistrationScope);
          return deps.push.registerLiveActivity(userId, payload);
        }),
      )
      .handle("getAgentActivitySnapshot", () =>
        Effect.gen(function* () {
          const { userId } = yield* requireDpopCheck(deps, RelayMobileRegistrationScope);
          return deps.push.getAgentActivitySnapshot(userId);
        }),
      )
      .handle("unregisterDevice", ({ params }) =>
        Effect.gen(function* () {
          const { userId } = yield* requireDpopCheck(deps, RelayMobileRegistrationScope);
          return deps.push.unregisterDevice(userId, params.deviceId);
        }),
      ),
  );

  const layerServer = HttpApiBuilder.group(RelayApi, "server", (handlers) =>
    handlers
      .handle("registerManagedEndpointRecovery", ({ params, payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          return yield* Effect.tryPromise({
            try: () =>
              deps.environments.registerManagedEndpointRecovery(
                params.environmentId,
                principal.environmentPublicKey,
                payload,
              ),
            catch: mapServerApiError,
          });
        }),
      )
      .handle("recoverManagedEndpoint", ({ params, payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          return yield* Effect.tryPromise({
            try: () =>
              deps.environments.recoverManagedEndpoint(
                params.environmentId,
                principal.environmentPublicKey,
                payload,
              ),
            catch: mapServerApiError,
          });
        }),
      )
      .handle("mintKeyReadiness", ({ params }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          return { manifests: [] };
        }),
      )
      .handle("publishAgentActivity", ({ params, payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          return yield* Effect.tryPromise({
            try: () =>
              deps.push.publishAgentActivity(
                params.environmentId,
                principal.environmentPublicKey,
                params.threadId,
                payload,
              ),
            catch: (cause) =>
              cause instanceof ConnectServiceError && cause.kind === "auth_invalid"
                ? authInvalidError(
                    cause.reason as
                      | "missing_bearer"
                      | "invalid_bearer"
                      | "invalid_dpop"
                      | "not_authorized",
                    cause.traceId,
                  )
                : internalError(),
          });
        }),
      )
      .handle("updateLinkPreferences", ({ params, payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          deps.db.updateEnvironmentLinkPreferences(
            params.environmentId,
            payload.holdWebhooksWhileOffline,
          );
          return payload;
        }),
      )
      .handle("updateLiveActivityPreference", ({ params, payload }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          const ok = deps.db.updateEnvironmentLiveActivityPreference(
            payload.cloudUserId,
            params.environmentId,
            payload.liveActivitiesEnabled,
          );
          return { ok };
        }),
      )
      .handle("wakeHeldHooks", ({ params }) =>
        Effect.gen(function* () {
          const principal = yield* RelayEnvironmentPrincipal;
          if (principal.environmentId !== params.environmentId) {
            return yield* authInvalidError("not_authorized");
          }
          return yield* Effect.tryPromise({
            try: () => deps.hooks.wakeHeldHooks(params.environmentId),
            catch: () => internalError(),
          });
        }),
      ),
  );

  const forwardRawHook = Effect.fn("RelayHttpApi.forwardRawHook")(function* ({
    params,
    request,
  }: {
    readonly params: {
      readonly endpointKey: string;
      readonly hookId: string;
      readonly token: string;
    };
    readonly request: HttpServerRequest.HttpServerRequest;
  }) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(request.headers)) {
      if (typeof v === "string") {
        headers.set(k, v);
      }
    }
    const body =
      request.method === "GET"
        ? undefined
        : yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)));
    const webReq = new Request(
      `${deps.config.publicUrl}${request.url.startsWith("/") ? request.url : `/${request.url}`}`,
      {
        method: request.method,
        headers,
        ...(body !== undefined ? { body } : {}),
      },
    );
    const webRes = yield* Effect.promise(() => deps.hooks.forwardHook(webReq, params));
    const resBytes = new Uint8Array(yield* Effect.promise(() => webRes.arrayBuffer()));
    const resHeaders: Record<string, string> = {};
    webRes.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });
    if (resBytes.byteLength === 0) {
      return HttpServerResponse.empty({ status: webRes.status, headers: resHeaders });
    }
    return HttpServerResponse.uint8Array(resBytes, {
      status: webRes.status,
      headers: resHeaders,
    });
  });

  const layerHooks = HttpApiBuilder.group(RelayApi, "hooks", (handlers) =>
    handlers
      .handleRaw("forwardPost", forwardRawHook)
      .handleRaw("forwardPut", forwardRawHook)
      .handleRaw("forwardPatch", forwardRawHook)
      .handleRaw("forwardGet", forwardRawHook),
  );

  const layerMobileTelemetry = HttpApiBuilder.group(RelayApi, "mobileTelemetry", (handlers) =>
    handlers.handleRaw("ingest", () => Effect.succeed(HttpServerResponse.empty({ status: 204 }))),
  );

  const layerAccountWebhooks = HttpApiBuilder.group(RelayApi, "accountWebhooks", (handlers) =>
    handlers.handleRaw("clerk", () => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
  );

  const apiLayer = HttpApiBuilder.layer(RelayApi).pipe(
    Layer.provide([
      layerHealth,
      layerMetadata,
      layerToken,
      layerClient,
      layerHostEnrollment,
      layerDpopClient,
      layerMobile,
      layerServer,
      layerHooks,
      layerMobileTelemetry,
      layerAccountWebhooks,
    ]),
    Layer.provide([layerClientAuth, layerDpopClientAuth, layerEnvironmentAuth]),
    Layer.provide(HttpServer.layerServices),
  );

  return HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
}
