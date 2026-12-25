import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import {
  connectorFetch,
  readConnectorJson,
  upstreamFailed,
  withConnectorSession,
} from "./ConnectorHttp.ts";
import {
  McpConnectorConfig,
  McpConnectorError,
  type McpConnectorStatus,
  type McpToolDescriptor,
} from "@t3tools/contracts/mcpConnectors";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const REGISTRY_KEY = "mcp-connector-registry";
const MAX_CONNECTORS = 32;
const SIGN_IN_TTL = 10 * 60_000;
const TOKEN_EXPIRY_MARGIN = 30_000;
const Token = Schema.Struct({
  access: Schema.String,
  refresh: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Number),
});
type Token = typeof Token.Type;

const TokenResponse = Schema.Struct({
  access_token: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._~+/-]+=*$/)),
  token_type: Schema.String,
  expires_in: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
  refresh_token: Schema.optionalKey(Schema.String),
});
const RegistryEntry = Schema.Struct({
  config: McpConnectorConfig,
  token: Schema.optionalKey(Token),
});
type RegistryEntry = typeof RegistryEntry.Type;

interface PendingSignIn {
  readonly sessionId: string;
  readonly state: string;
  readonly verifier: string;
  readonly expiresAt: number;
}

type ConnectorEffect<A> = Effect.Effect<A, McpConnectorError>;
type ToolDescriptor = typeof McpToolDescriptor.Type;
type ToolResult = { readonly name: string; readonly tools: ReadonlyArray<ToolDescriptor> };

export class McpConnectors extends Context.Service<
  McpConnectors,
  {
    readonly list: ConnectorEffect<ReadonlyArray<McpConnectorStatus>>;
    readonly save: (config: McpConnectorConfig) => ConnectorEffect<McpConnectorStatus>;
    readonly remove: (name: string) => ConnectorEffect<{ readonly remoteRevoked: boolean }>;
    readonly revoke: (name: string) => ConnectorEffect<{ readonly remoteRevoked: boolean }>;
    readonly start: (
      name: string,
      sessionId: string,
    ) => ConnectorEffect<{
      readonly authorizationUrl: string;
      readonly expiresAt: number;
    }>;
    readonly complete: (
      name: string,
      sessionId: string,
      callbackUrl: string,
    ) => ConnectorEffect<McpConnectorStatus>;
    readonly available: (provider: ProviderInstanceId) => ConnectorEffect<ReadonlyArray<string>>;
    readonly listTools: (name: string, provider: ProviderInstanceId) => ConnectorEffect<ToolResult>;
    readonly callTool: (
      name: string,
      provider: ProviderInstanceId,
      tool: string,
      args: Schema.JsonObject,
    ) => ConnectorEffect<{ readonly result: Schema.Json }>;
  }
>()("t3/mcpConnectors/McpConnectors") {}

const isConnectorError = Schema.is(McpConnectorError);

const invalidConfig = (message: string) =>
  new McpConnectorError({ code: "invalid_config", message });
const missing = () => new McpConnectorError({ code: "not_found", message: "Connector not found." });
const denied = () =>
  new McpConnectorError({
    code: "denied",
    message: "This provider account has no grant for that connector tool.",
  });
const notConnected = () =>
  new McpConnectorError({
    code: "not_connected",
    message: "Sign in to this connector in Settings.",
  });
const authorizationFailed = () =>
  new McpConnectorError({
    code: "authorization_failed",
    message: "The connector sign-in could not be verified. Start sign-in again.",
  });
const storageFailed = () =>
  new McpConnectorError({
    code: "storage_failed",
    message: "The connector registry could not be read or saved.",
  });

const parseUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

const checkUrl = (value: string, field: string, opaqueRedirect = false) => {
  const url = parseUrl(value);
  const loopback =
    opaqueRedirect &&
    url?.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !loopback) ||
    url.username ||
    url.password ||
    url.href.includes("#") ||
    url.href.includes("?")
  ) {
    throw invalidConfig(
      `${field} must be an HTTPS URL without credentials, a query or a fragment.`,
    );
  }
  return url.href;
};

const canonicalConfig = (config: McpConnectorConfig): McpConnectorConfig => {
  const accounts = new Set<ProviderInstanceId>();
  for (const grant of config.grants) {
    if (accounts.has(grant.providerInstanceId))
      throw invalidConfig("Each provider account can only be selected once.");
    accounts.add(grant.providerInstanceId);
  }
  const { oauth } = config;
  return {
    ...config,
    endpoint: checkUrl(config.endpoint, "Connector URL"),
    oauth: {
      ...oauth,
      authorizationUrl: checkUrl(oauth.authorizationUrl, "Authorization URL"),
      tokenUrl: checkUrl(oauth.tokenUrl, "Token URL"),
      redirectUri: checkUrl(oauth.redirectUri, "Redirect URI", true),
      ...(oauth.revocationUrl === undefined
        ? {}
        : { revocationUrl: checkUrl(oauth.revocationUrl, "Revocation URL") }),
    },
    grants: config.grants.map((grant) => ({ ...grant, tools: [...new Set(grant.tools)].sort() })),
  };
};

const sameAuthorization = (a: McpConnectorConfig, b: McpConnectorConfig) =>
  a.endpoint === b.endpoint &&
  a.oauth.authorizationUrl === b.oauth.authorizationUrl &&
  a.oauth.tokenUrl === b.oauth.tokenUrl &&
  a.oauth.revocationUrl === b.oauth.revocationUrl &&
  a.oauth.clientId === b.oauth.clientId &&
  a.oauth.redirectUri === b.oauth.redirectUri &&
  a.oauth.scope === b.oauth.scope;

const status = ({ config, token }: RegistryEntry, now: number): McpConnectorStatus => ({
  config,
  status:
    token === undefined
      ? "disconnected"
      : token.expiresAt !== undefined && token.expiresAt <= now
        ? "expired"
        : "connected",
});

const exchangeToken = (
  config: McpConnectorConfig,
  params: Record<string, string>,
  now: number,
  previousRefresh?: string,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await connectorFetch(
        config.oauth.tokenUrl,
        {
          method: "POST",
          body: new URLSearchParams({
            client_id: config.oauth.clientId,
            resource: config.endpoint,
            ...params,
          }),
        },
        signal,
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw authorizationFailed();
      }
      return await readConnectorJson(response);
    },
    catch: authorizationFailed,
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TokenResponse)),
    Effect.mapError(authorizationFailed),
    Effect.flatMap((result) => {
      if (result.token_type.toLowerCase() !== "bearer") return Effect.fail(authorizationFailed());
      const refresh = result.refresh_token ?? previousRefresh;
      return Effect.succeed({
        access: result.access_token,
        ...(refresh === undefined ? {} : { refresh }),
        ...(result.expires_in === undefined ? {} : { expiresAt: now + result.expires_in * 1000 }),
      });
    }),
  );

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digester = yield* Digest.Digest;
  const mutex = yield* Semaphore.make(1);
  const pending = new Map<string, PendingSignIn>();
  const active = new Map<string, Set<AbortController>>();
  const decodeRegistry = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Array(RegistryEntry)),
  );

  const read = secrets.get(REGISTRY_KEY).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? decodeRegistry(new TextDecoder().decode(value.value))
        : Effect.succeed([] satisfies ReadonlyArray<RegistryEntry>),
    ),
    Effect.map((entries) => new Map(entries.map((entry) => [entry.config.name, entry]))),
    Effect.mapError(storageFailed),
  );
  const persist = (entries: ReadonlyMap<string, RegistryEntry>) =>
    secrets
      .set(REGISTRY_KEY, new TextEncoder().encode(JSON.stringify([...entries.values()])))
      .pipe(Effect.mapError(storageFailed), Effect.uninterruptible);

  const invalidate = (name: string) => {
    pending.delete(name);
    for (const controller of active.get(name) ?? []) controller.abort();
  };

  const list = mutex.withPermits(1)(
    Effect.gen(function* () {
      const entries = yield* read;
      const now = yield* Clock.currentTimeMillis;
      return [...entries.values()]
        .map((entry) => status(entry, now))
        .sort((a, b) => a.config.name.localeCompare(b.config.name));
    }),
  );

  const save = Effect.fn("McpConnectors.save")(function* (input: McpConnectorConfig) {
    const config = yield* Effect.try({
      try: () => canonicalConfig(input),
      catch: (error) =>
        isConnectorError(error) ? error : invalidConfig("Invalid connector configuration."),
    });
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* read;
        const previous = entries.get(config.name);
        if (!previous && entries.size >= MAX_CONNECTORS)
          return yield* invalidConfig("The connector registry is full.");
        if (previous?.token !== undefined && !sameAuthorization(config, previous.config)) {
          return yield* invalidConfig(
            "Disconnect before changing the connector's OAuth or endpoint settings.",
          );
        }
        const entry = { ...previous, config };
        yield* persist(entries.set(config.name, entry));
        invalidate(config.name);
        return status(entry, yield* Clock.currentTimeMillis);
      }).pipe(Effect.uninterruptible),
    );
  });

  const disconnect = (name: string, remove: boolean) =>
    mutex
      .withPermits(1)(
        Effect.gen(function* () {
          const entries = yield* read;
          const entry = entries.get(name);
          if (!entry) return yield* missing();
          if (remove) entries.delete(name);
          else entries.set(name, { config: entry.config });
          yield* persist(entries);
          invalidate(name);
          return entry;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.flatMap(({ config, token }) =>
          Effect.gen(function* () {
            const url = config.oauth.revocationUrl;
            if (!url || !token) return { remoteRevoked: false };
            const revoke = (value: string, hint: string) =>
              Effect.tryPromise({
                try: async (signal) => {
                  const response = await connectorFetch(
                    url,
                    {
                      method: "POST",
                      body: new URLSearchParams({
                        client_id: config.oauth.clientId,
                        token: value,
                        token_type_hint: hint,
                      }),
                    },
                    signal,
                  );
                  void response.body?.cancel().catch(() => {});
                  return response.ok;
                },
                catch: upstreamFailed,
              }).pipe(Effect.orElseSucceed(() => false));
            const outcomes = yield* Effect.all(
              [
                revoke(token.access, "access_token"),
                ...(token.refresh ? [revoke(token.refresh, "refresh_token")] : []),
              ],
              { concurrency: 2 },
            );
            return { remoteRevoked: outcomes.every(Boolean) };
          }),
        ),
      );

  const start = Effect.fn("McpConnectors.start")(function* (name: string, sessionId: string) {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const entry = (yield* read).get(name);
        if (!entry) return yield* missing();
        if (entry.token !== undefined)
          return yield* invalidConfig("Disconnect before starting a new sign-in.");
        const state = base64UrlEncode(yield* random.randomBytes(32));
        const verifier = base64UrlEncode(yield* random.randomBytes(32));
        const challenge = yield* digester
          .digest(Digest.sha256, new TextEncoder().encode(verifier))
          .pipe(Effect.mapError(authorizationFailed));
        const expiresAt = (yield* Clock.currentTimeMillis) + SIGN_IN_TTL;
        const { oauth, endpoint } = entry.config;
        const url = new URL(oauth.authorizationUrl);
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: oauth.clientId,
          redirect_uri: oauth.redirectUri,
          resource: endpoint,
          state,
          code_challenge: base64UrlEncode(challenge),
          code_challenge_method: "S256",
          ...(oauth.scope === undefined ? {} : { scope: oauth.scope }),
        }).toString();
        pending.set(name, { sessionId, state, verifier, expiresAt });
        return { authorizationUrl: url.href, expiresAt };
      }),
    );
  });

  const complete = Effect.fn("McpConnectors.complete")(function* (
    name: string,
    sessionId: string,
    callbackUrl: string,
  ) {
    return yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* read;
        const entry = entries.get(name);
        const request = pending.get(name);
        const now = yield* Clock.currentTimeMillis;
        if (!entry || !request || request.sessionId !== sessionId || request.expiresAt <= now) {
          return yield* authorizationFailed();
        }

        const callback = parseUrl(callbackUrl);
        const state = callback?.searchParams.getAll("state");
        const codes = callback?.searchParams.getAll("code");
        if (
          !callback ||
          callback.hash ||
          callback.searchParams.has("error") ||
          state?.length !== 1 ||
          codes?.length !== 1 ||
          !codes[0]
        ) {
          return yield* authorizationFailed();
        }
        callback.search = "";
        if (
          callback.href !== entry.config.oauth.redirectUri ||
          state[0]?.length !== request.state.length ||
          !timingSafeEqualBase64Url(state[0], request.state)
        ) {
          return yield* authorizationFailed();
        }
        pending.delete(name);
        const token = yield* exchangeToken(
          entry.config,
          {
            grant_type: "authorization_code",
            code: codes[0],
            redirect_uri: entry.config.oauth.redirectUri,
            code_verifier: request.verifier,
          },
          now,
        );
        const signedIn = { config: entry.config, token };
        yield* persist(entries.set(name, signedIn));
        return status(signedIn, now);
      }),
    );
  });

  const useTool = <A>(
    name: string,
    provider: ProviderInstanceId,
    tool: string | undefined,
    use: (
      endpoint: string,
      token: string,
      allowed: ReadonlySet<string>,
      signal: AbortSignal,
    ) => Promise<A>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Revocation cancels requests from other fibers.
        const controller = new AbortController();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            controller.abort();
            const leases = active.get(name);
            leases?.delete(controller);
            if (leases?.size === 0) active.delete(name);
          }),
        );
        const { entry, allowed, token } = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const entries = yield* read;
            const entry = entries.get(name);
            const granted = entry?.config.grants.find(
              (grant) => grant.providerInstanceId === provider,
            );
            if (
              !entry ||
              !granted ||
              granted.tools.length === 0 ||
              (tool !== undefined && !granted.tools.includes(tool))
            ) {
              return yield* denied();
            }
            const allowed = new Set(granted.tools);
            let token = entry.token;
            if (!token) return yield* notConnected();
            const now = yield* Clock.currentTimeMillis;
            if (
              token.expiresAt !== undefined &&
              token.expiresAt <= now + TOKEN_EXPIRY_MARGIN &&
              token.refresh !== undefined
            ) {
              token = yield* exchangeToken(
                entry.config,
                {
                  grant_type: "refresh_token",
                  refresh_token: token.refresh,
                },
                now,
                token.refresh,
              );
              yield* persist(entries.set(name, { config: entry.config, token }));
            }
            if (token.expiresAt !== undefined && token.expiresAt <= now)
              return yield* notConnected();
            const leases = active.get(name) ?? new Set<AbortController>();
            leases.add(controller);
            active.set(name, leases);
            return { entry, allowed, token };
          }),
        );
        return yield* Effect.tryPromise({
          try: (signal) =>
            use(
              entry.config.endpoint,
              token.access,
              allowed,
              AbortSignal.any([signal, controller.signal]),
            ),
          catch: (error) => (isConnectorError(error) ? error : upstreamFailed()),
        });
      }),
    );

  return McpConnectors.of({
    list,
    save,
    remove: Effect.fn("McpConnectors.remove")((name: string) => disconnect(name, true)),
    revoke: Effect.fn("McpConnectors.revoke")((name: string) => disconnect(name, false)),
    start,
    complete,
    available: Effect.fn("McpConnectors.available")((provider: ProviderInstanceId) =>
      list.pipe(
        Effect.map((entries) =>
          entries
            .filter(({ config }) =>
              config.grants.some(
                (grant) => grant.providerInstanceId === provider && grant.tools.length > 0,
              ),
            )
            .map(({ config }) => config.name),
        ),
      ),
    ),
    listTools: Effect.fn("McpConnectors.listTools")((name: string, provider: ProviderInstanceId) =>
      useTool(name, provider, undefined, (endpoint, token, allowed, signal) =>
        withConnectorSession(endpoint, token, signal, async (session) => ({
          name,
          tools: await session.list(allowed),
        })),
      ),
    ),
    callTool: Effect.fn("McpConnectors.callTool")(
      (name: string, provider: ProviderInstanceId, tool: string, args: Schema.JsonObject) =>
        useTool(name, provider, tool, (endpoint, token, _allowed, signal) =>
          withConnectorSession(endpoint, token, signal, async (session) => ({
            result: await session.call(tool, args),
          })),
        ),
    ),
  });
});

export const layer = Layer.effect(McpConnectors, make);
