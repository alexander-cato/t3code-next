import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import { discoverOidc, oidcAccountId } from "@t3tools/shared/oidc";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import type { CloudAccountSource } from "./cloudAccountService.ts";

export const OIDC_CALLBACK_PATH = "/oidc/callback";
const PENDING_AUTHORIZATION_TTL_MS = 10 * 60_000;
// Refresh this long before expiry so a token never expires on its way to the relay.
const ACCESS_TOKEN_EXPIRY_SKEW_MS = 60_000;

export class OidcSessionError extends Schema.TaggedError<OidcSessionError>()("OidcSessionError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface OidcClientConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
}

export interface OidcPendingAuthorization {
  readonly state: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly returnTo: string | null;
  readonly createdAtMillis: number;
}

export interface OidcTokenResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface OidcSessionPlatform {
  readonly randomBytes: (length: number) => Uint8Array;
  readonly sha256: (data: Uint8Array) => Promise<Uint8Array>;
  /** Form-encoded POST to the token endpoint; the desktop sends it from the main process. */
  readonly requestToken: (
    endpoint: string,
    form: Readonly<Record<string, string>>,
  ) => Promise<OidcTokenResponse>;
  readonly loadTokens: () => Promise<string | null>;
  readonly saveTokens: (value: string | null) => Promise<void>;
  /** Reloads stored tokens when another tab or window changes them. */
  readonly subscribeStorage?: (onChange: () => void) => () => void;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

// Tokens carry the issuer and client they came from, so a provider change never refreshes them.
const StoredTokens = Schema.Struct({
  issuer: Schema.String,
  clientId: Schema.String,
  accountId: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.NullOr(Schema.String),
  expiresAtMillis: Schema.Number,
  email: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
});
type StoredTokens = typeof StoredTokens.Type;
const decodeStoredTokens = Schema.decodeUnknownOption(Schema.fromJsonString(StoredTokens));

export const OidcPendingAuthorizationSchema = Schema.Struct({
  state: Schema.String,
  codeVerifier: Schema.String,
  redirectUri: Schema.String,
  returnTo: Schema.NullOr(Schema.String),
  createdAtMillis: Schema.Number,
});

export type OidcSessionSnapshot =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "SignedOut" }
  | {
      readonly _tag: "SignedIn";
      readonly accountId: string;
      readonly email: string | null;
      readonly name: string | null;
    };

export interface OidcSession extends CloudAccountSource {
  readonly config: OidcClientConfig;
  readonly getSnapshot: () => OidcSessionSnapshot;
  readonly subscribe: (onChange: () => void) => () => void;
  readonly beginSignIn: (input?: {
    readonly returnTo?: string | null;
    /** Asks the provider to authenticate again instead of reusing its own session. */
    readonly forceLogin?: boolean;
  }) => Promise<{ readonly url: string; readonly pending: OidcPendingAuthorization }>;
  readonly completeSignIn: (
    callbackUrl: string,
    pending: OidcPendingAuthorization | null,
  ) => Promise<void>;
  /** A valid access token for the relay, refreshed when needed; null when signed out. */
  readonly getAccessToken: () => Promise<string | null>;
  readonly signOut: () => Promise<void>;
}

function sessionError(text: MarkedText, cause?: unknown): OidcSessionError {
  return new OidcSessionError({ ...translatableMessage(...text), cause });
}

function readString(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const field = Reflect.get(value, key);
  return typeof field === "string" && field.length > 0 ? field : null;
}

function readJwtClaims(token: string): Record<string, unknown> | null {
  const encoded = token.split(".")[1];
  if (!encoded) return null;
  const decoded = Base64Url.decodeString(encoded);
  if (decoded._tag === "Failure") return null;
  try {
    const claims: unknown = JSON.parse(decoded.success);
    return typeof claims === "object" && claims !== null
      ? (claims as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** True when the token endpoint says the grant can never succeed again. */
function isRejectedGrant(response: OidcTokenResponse): boolean {
  const error = readString(response.body, "error");
  return response.status >= 400 && response.status < 500 && error !== null;
}

// `URL.parse` is missing from some React Native engines.
function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isOidcCallbackUrl(value: string, redirectUri: string): boolean {
  const url = parseUrl(value);
  const expected = parseUrl(redirectUri);
  return (
    url !== null &&
    expected !== null &&
    url.protocol === expected.protocol &&
    url.host === expected.host &&
    url.pathname === expected.pathname
  );
}

export function createOidcSession(
  config: OidcClientConfig,
  platform: OidcSessionPlatform,
): OidcSession {
  const now = platform.now ?? Date.now;
  let tokens: StoredTokens | null = null;
  let snapshot: OidcSessionSnapshot = { _tag: "Loading" };
  let discovery: ReturnType<typeof discoverOidc> | null = null;
  let refreshing: Promise<string | null> | null = null;
  const listeners = new Set<() => void>();

  const discover = () => {
    discovery ??= discoverOidc(config.issuer, platform.fetch).catch((cause: unknown) => {
      discovery = null;
      throw sessionError([msg("Could not reach the T3 Connect sign-in provider.")], cause);
    });
    return discovery;
  };

  const setTokens = (next: StoredTokens | null) => {
    tokens = next;
    const previous = snapshot;
    snapshot = next
      ? { _tag: "SignedIn", accountId: next.accountId, email: next.email, name: next.name }
      : { _tag: "SignedOut" };
    const unchanged =
      previous._tag === snapshot._tag &&
      (snapshot._tag !== "SignedIn" ||
        (previous._tag === "SignedIn" &&
          previous.accountId === snapshot.accountId &&
          previous.email === snapshot.email &&
          previous.name === snapshot.name));
    if (unchanged) {
      snapshot = previous;
      return;
    }
    for (const listener of listeners) listener();
  };

  const persist = async (next: StoredTokens | null) => {
    await platform.saveTokens(next === null ? null : JSON.stringify(next));
    setTokens(next);
  };

  const readStored = async (): Promise<StoredTokens | null> => {
    const raw = await platform.loadTokens().catch(() => null);
    if (raw === null) return null;
    const decoded = decodeStoredTokens(raw);
    if (
      decoded._tag === "Some" &&
      decoded.value.issuer === config.issuer &&
      decoded.value.clientId === config.clientId
    ) {
      return decoded.value;
    }
    // Unscoped, corrupt, or another provider's tokens are never sent anywhere.
    await platform.saveTokens(null).catch(() => undefined);
    return null;
  };

  const tokensFromResponse = (
    response: OidcTokenResponse,
    previous: StoredTokens | null,
  ): StoredTokens => {
    const body = response.body;
    const accessToken = readString(body, "access_token");
    const tokenType = readString(body, "token_type");
    if (response.status !== 200 || !accessToken || tokenType?.toLowerCase() !== "bearer") {
      throw sessionError([msg("The T3 Connect sign-in provider did not issue an access token.")]);
    }
    const accountId = oidcAccountId(accessToken, config.issuer);
    if (!accountId) {
      throw sessionError([
        msg("The T3 Connect sign-in provider issued an access token T3 Connect cannot use."),
      ]);
    }
    const expiresIn =
      typeof body === "object" && body !== null ? Reflect.get(body, "expires_in") : undefined;
    const exp = readJwtClaims(accessToken)?.exp;
    const expiresAtMillis =
      typeof expiresIn === "number" && expiresIn > 0
        ? now() + expiresIn * 1_000
        : typeof exp === "number"
          ? exp * 1_000
          : now();
    // The ID token is only read for display; the relay verifies the access token itself.
    const idToken = readString(body, "id_token");
    const identity = idToken ? readJwtClaims(idToken) : null;
    const sameAccount = previous?.accountId === accountId ? previous : null;
    return {
      issuer: config.issuer,
      clientId: config.clientId,
      accountId,
      accessToken,
      refreshToken: readString(body, "refresh_token") ?? sameAccount?.refreshToken ?? null,
      expiresAtMillis,
      email: readString(identity, "email") ?? sameAccount?.email ?? null,
      name: readString(identity, "name") ?? sameAccount?.name ?? null,
    };
  };

  const refresh = async (current: StoredTokens): Promise<string | null> => {
    if (!current.refreshToken) {
      await persist(null);
      return null;
    }
    const { tokenEndpoint } = await discover();
    const response = await platform
      .requestToken(tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
        client_id: config.clientId,
      })
      .catch((cause: unknown) => {
        throw sessionError([msg("Could not refresh the T3 Connect session.")], cause);
      });
    if (isRejectedGrant(response)) {
      // Another tab may have rotated the refresh token first; adopt its result.
      const latest = await readStored();
      if (latest && latest.refreshToken !== current.refreshToken) {
        setTokens(latest);
        return latest.expiresAtMillis > now() + ACCESS_TOKEN_EXPIRY_SKEW_MS
          ? latest.accessToken
          : null;
      }
      await persist(null);
      return null;
    }
    const next = tokensFromResponse(response, current);
    if (next.accountId !== current.accountId) {
      await persist(null);
      return null;
    }
    await persist(next);
    return next.accessToken;
  };

  void readStored().then((stored) => {
    if (snapshot._tag === "Loading") setTokens(stored);
  });
  platform.subscribeStorage?.(() => {
    void readStored().then(setTokens);
  });

  return {
    config,
    getSnapshot: () => snapshot,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    addListener: (listener) => {
      const emit = () => {
        if (snapshot._tag === "Loading") return;
        // A local token store is authoritative, so the client id marks every emission confirmed.
        listener({
          client: { id: "oidc" },
          user: snapshot._tag === "SignedIn" ? { id: snapshot.accountId } : null,
        });
      };
      listeners.add(emit);
      emit();
      return () => listeners.delete(emit);
    },
    beginSignIn: async (input) => {
      const { authorizationEndpoint } = await discover();
      const codeVerifier = Base64Url.encode(platform.randomBytes(32));
      const challenge = Base64Url.encode(
        await platform.sha256(new TextEncoder().encode(codeVerifier)),
      );
      const pending: OidcPendingAuthorization = {
        state: Base64Url.encode(platform.randomBytes(16)),
        codeVerifier,
        redirectUri: config.redirectUri,
        returnTo: input?.returnTo ?? null,
        createdAtMillis: now(),
      };
      const url = new URL(authorizationEndpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("scope", CONNECT_OAUTH_SCOPES.join(" "));
      url.searchParams.set("state", pending.state);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      if (input?.forceLogin) url.searchParams.set("prompt", "login");
      return { url: url.toString(), pending };
    },
    completeSignIn: async (callbackUrl, pending) => {
      const url = parseUrl(callbackUrl);
      if (
        url === null ||
        pending === null ||
        pending.redirectUri !== config.redirectUri ||
        !isOidcCallbackUrl(callbackUrl, config.redirectUri) ||
        now() - pending.createdAtMillis > PENDING_AUTHORIZATION_TTL_MS ||
        url.searchParams.get("state") !== pending.state
      ) {
        throw sessionError([msg("This T3 Connect sign-in expired. Sign in again.")]);
      }
      const issuer = url.searchParams.get("iss");
      if (issuer !== null && issuer !== config.issuer) {
        throw sessionError([msg("This T3 Connect sign-in came from an unexpected provider.")]);
      }
      if (url.searchParams.has("error")) {
        throw sessionError([msg("T3 Connect sign-in was not completed.")]);
      }
      const code = url.searchParams.get("code");
      if (!code) throw sessionError([msg("T3 Connect sign-in was not completed.")]);
      const { tokenEndpoint } = await discover();
      const response = await platform
        .requestToken(tokenEndpoint, {
          grant_type: "authorization_code",
          code,
          redirect_uri: config.redirectUri,
          client_id: config.clientId,
          code_verifier: pending.codeVerifier,
        })
        .catch((cause: unknown) => {
          throw sessionError([msg("Could not reach the T3 Connect sign-in provider.")], cause);
        });
      await persist(tokensFromResponse(response, tokens));
    },
    getAccessToken: async () => {
      const current = tokens;
      if (current === null) return null;
      if (current.expiresAtMillis > now() + ACCESS_TOKEN_EXPIRY_SKEW_MS) {
        return current.accessToken;
      }
      refreshing ??= refresh(current).finally(() => {
        refreshing = null;
      });
      return await refreshing;
    },
    signOut: async () => {
      // Drop the session before storage settles so nothing reads the old account meanwhile.
      setTokens(null);
      await platform.saveTokens(null);
    },
  };
}
