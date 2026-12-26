import { normalizeOidcIssuer, oidcDiscoveryUrl, readOidcDiscovery } from "@t3tools/shared/oidc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronProtocol from "../../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

declare const __T3CODE_BUILD_OIDC_ISSUER__: string | undefined;
declare const __T3CODE_BUILD_OIDC_DESKTOP_CLIENT_ID__: string | undefined;

const OIDC_SESSION_FILE = "oidc-session.bin";
const OIDC_CALLBACK_PATH = "/oidc/callback";
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
// Exactly the fields each grant the renderer's OIDC session sends.
const TOKEN_REQUEST_FIELDS = {
  authorization_code: ["grant_type", "code", "redirect_uri", "client_id", "code_verifier"],
  refresh_token: ["grant_type", "refresh_token", "client_id"],
} as const;

const buildOidcClient = {
  issuer: normalizeOidcIssuer(
    typeof __T3CODE_BUILD_OIDC_ISSUER__ === "undefined" ? "" : __T3CODE_BUILD_OIDC_ISSUER__,
  ),
  clientId:
    (typeof __T3CODE_BUILD_OIDC_DESKTOP_CLIENT_ID__ === "undefined"
      ? ""
      : __T3CODE_BUILD_OIDC_DESKTOP_CLIENT_ID__
    ).trim() || null,
};

export class DesktopOidcSessionError extends Schema.TaggedError<DesktopOidcSessionError>()(
  "DesktopOidcSessionError",
  { detail: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const sessionPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, OIDC_SESSION_FILE);
});

export const getOidcSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_OIDC_SESSION_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.oidcSession.get")(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const encoded = yield* fileSystem
      .readFileString(yield* sessionPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (encoded === null) return null;
    if (!(yield* safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    // An unreadable session (another OS user, a reset keychain) reads as signed out.
    return yield* safeStorage
      .decryptString(Buffer.from(encoded.trim(), "base64"))
      .pipe(Effect.orElseSucceed(() => null));
  }),
});

export const setOidcSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_OIDC_SESSION_CHANNEL,
  payload: Schema.NullOr(Schema.String),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.oidcSession.set")(function* (value) {
    const fileSystem = yield* FileSystem.FileSystem;
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const file = yield* sessionPath;
    if (value === null) {
      yield* fileSystem.remove(file, { force: true }).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopOidcSessionError({
              detail: "Could not remove the CCloud session.",
              cause,
            }),
        ),
      );
      return;
    }
    // Tokens are never written in plain text; without OS encryption the session stays in memory.
    if (!(yield* safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new DesktopOidcSessionError({
        detail: "Secure storage is unavailable, so the CCloud session cannot be saved.",
      });
    }
    const encrypted = yield* safeStorage.encryptString(value).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopOidcSessionError({
            detail: "Could not encrypt the CCloud session.",
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFileString(file, Buffer.from(encrypted).toString("base64")).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopOidcSessionError({
            detail: "Could not save the CCloud session.",
            cause,
          }),
      ),
    );
  }),
});

export interface TrustedOidcClient {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
}

/** Only the baked client's own grants reach the network; the renderer picks no URL or client. */
export function isTrustedOidcTokenRequest(
  request: { readonly endpoint: string; readonly form: Readonly<Record<string, string>> },
  trusted: TrustedOidcClient,
): boolean {
  const { endpoint, form } = request;
  const grantType = form.grant_type;
  if (grantType !== "authorization_code" && grantType !== "refresh_token") return false;
  const fields: readonly string[] = TOKEN_REQUEST_FIELDS[grantType];
  const keys = Object.keys(form);
  return (
    endpoint === trusted.tokenEndpoint &&
    form.client_id === trusted.clientId &&
    keys.length === fields.length &&
    keys.every((key) => fields.includes(key) && Boolean(form[key])) &&
    (grantType !== "authorization_code" || form.redirect_uri === trusted.redirectUri)
  );
}

const unreachable = () =>
  new DesktopOidcSessionError({ detail: "Could not reach the CCloud sign-in provider." });

let trustedTokenEndpoint: string | null = null;

const discoverTrustedTokenEndpoint = Effect.fn("desktop.oidc.discoverTokenEndpoint")(function* (
  issuer: string,
) {
  if (trustedTokenEndpoint !== null) return trustedTokenEndpoint;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const document = yield* client.get(oidcDiscoveryUrl(issuer)).pipe(
    Effect.flatMap((response) => response.json),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    Effect.mapError(unreachable),
  );
  const { tokenEndpoint } = yield* Effect.try({
    try: () => readOidcDiscovery(issuer, document),
    catch: unreachable,
  });
  trustedTokenEndpoint = tokenEndpoint;
  return tokenEndpoint;
});

/**
 * Sends OIDC token requests from the main process: the renderer's custom-scheme origin
 * would otherwise depend on each provider's CORS policy for `t3code://app`.
 */
export const requestOidcToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REQUEST_OIDC_TOKEN_CHANNEL,
  payload: Schema.Struct({
    endpoint: Schema.String,
    form: Schema.Record(Schema.String, Schema.String),
  }),
  result: Schema.Struct({ status: Schema.Number, body: Schema.Unknown }),
  handler: Effect.fn("desktop.ipc.oidcSession.requestToken")(function* ({ endpoint, form }) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const { issuer, clientId } = buildOidcClient;
    if (issuer === null || clientId === null) {
      return yield* new DesktopOidcSessionError({ detail: "OIDC sign-in is not configured." });
    }
    const tokenEndpoint = yield* discoverTrustedTokenEndpoint(issuer);
    const redirectUri = `${ElectronProtocol.getDesktopOrigin(environment.isDevelopment)}${OIDC_CALLBACK_PATH}`;
    if (!isTrustedOidcTokenRequest({ endpoint, form }, { tokenEndpoint, clientId, redirectUri })) {
      return yield* new DesktopOidcSessionError({ detail: "Invalid OIDC token request." });
    }
    const client = yield* HttpClient.HttpClient;
    return yield* client
      .execute(
        HttpClientRequest.post(tokenEndpoint).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams(form),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.orElseSucceed((): unknown => null),
            Effect.map((body) => ({ status: response.status, body })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        Effect.mapError(unreachable),
      );
  }),
});
