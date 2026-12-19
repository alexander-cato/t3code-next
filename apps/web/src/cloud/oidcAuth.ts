import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createOidcSession,
  OIDC_CALLBACK_PATH,
  OidcPendingAuthorizationSchema,
  type OidcPendingAuthorization,
  type OidcSession,
  type OidcSessionPlatform,
} from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { resolveOidcClientConfig } from "./publicConfig";

const TOKENS_STORAGE_KEY = "t3code:oidc-session:v1";
const PENDING_STORAGE_KEY = "t3code:oidc-pending:v1";
// Set by sign-out so the next sign-in can pick another account instead of the IdP's session.
const FORCE_LOGIN_STORAGE_KEY = "t3code:oidc-force-login:v1";
const decodePending = Schema.decodeUnknownOption(
  Schema.fromJsonString(OidcPendingAuthorizationSchema),
);

function readLocalStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function browserTokenStorage(): Pick<
  OidcSessionPlatform,
  "loadTokens" | "saveTokens" | "subscribeStorage"
> {
  return {
    loadTokens: async () => readLocalStorage(TOKENS_STORAGE_KEY),
    saveTokens: async (value) => {
      if (value === null) window.localStorage.removeItem(TOKENS_STORAGE_KEY);
      else window.localStorage.setItem(TOKENS_STORAGE_KEY, value);
    },
    subscribeStorage: (onChange) => {
      const listener = (event: StorageEvent) => {
        if (event.key === TOKENS_STORAGE_KEY || event.key === null) onChange();
      };
      window.addEventListener("storage", listener);
      return () => window.removeEventListener("storage", listener);
    },
  };
}

async function fetchToken(endpoint: string, form: Readonly<Record<string, string>>) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
    redirect: "error",
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function makePlatform(): OidcSessionPlatform {
  const bridge = window.desktopBridge;
  const desktop =
    bridge?.getOidcSession && bridge.setOidcSession && bridge.requestOidcToken
      ? {
          // The main process encrypts tokens with the OS keychain and sends token requests,
          // which an IdP would otherwise judge by the app's custom-scheme origin.
          loadTokens: bridge.getOidcSession,
          saveTokens: bridge.setOidcSession,
          requestToken: bridge.requestOidcToken,
        }
      : null;
  return {
    randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
    sha256: async (data) =>
      new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>)),
    requestToken: desktop?.requestToken ?? fetchToken,
    ...(desktop ?? browserTokenStorage()),
  };
}

let session: OidcSession | null | undefined;

export function getOidcSession(): OidcSession | null {
  if (session !== undefined) return session;
  const config = resolveOidcClientConfig();
  session = config
    ? createOidcSession(
        { ...config, redirectUri: `${window.location.origin}${OIDC_CALLBACK_PATH}` },
        makePlatform(),
      )
    : null;
  return session;
}

const SIGNED_OUT = { _tag: "SignedOut" } as const;
const noSubscription = () => () => undefined;

export function useOidcSnapshot() {
  const current = getOidcSession();
  return useSyncExternalStore(
    current?.subscribe ?? noSubscription,
    current?.getSnapshot ?? (() => SIGNED_OUT),
  );
}

async function reportSignInFailure(cause: unknown) {
  // main.tsx loads this module before anything renders, so the toast UI loads only on a failure.
  const [m, { toastManager }] = await Promise.all([
    getMessages(),
    import("../components/ui/toast"),
  ]);
  toastManager.add({
    type: "error",
    title: m(msg("Could not sign in to T3 Connect")),
    description: thrownErrorMessage(cause, m) ?? m(msg("Try again.")),
  });
}

function sameOriginHref(value: string | null): string {
  const url = value === null ? null : URL.parse(value, window.location.href);
  return url !== null && url.origin === window.location.origin ? url.href : "/";
}

let capturedCallback: {
  readonly url: string;
  readonly pending: OidcPendingAuthorization | null;
} | null = null;

/**
 * Runs before the router starts, so the callback URL never reaches a route. Its code
 * and state leave the address bar at once; the exchange runs once the auth shell mounts.
 */
export function captureOidcCallback(): void {
  if (window.location.pathname !== OIDC_CALLBACK_PATH) return;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(PENDING_STORAGE_KEY);
    window.sessionStorage.removeItem(PENDING_STORAGE_KEY);
  } catch {
    // Without the pending record the exchange reports an expired sign-in.
  }
  const decoded = raw === null ? null : decodePending(raw);
  const pending = decoded?._tag === "Some" ? decoded.value : null;
  capturedCallback = { url: window.location.href, pending };
  window.history.replaceState(null, "", sameOriginHref(pending?.returnTo ?? null));
}

export async function completeCapturedOidcCallback(): Promise<void> {
  const callback = capturedCallback;
  capturedCallback = null;
  const current = getOidcSession();
  if (callback === null || current === null) return;
  try {
    await current.completeSignIn(callback.url, callback.pending);
    window.localStorage.removeItem(FORCE_LOGIN_STORAGE_KEY);
  } catch (cause) {
    void reportSignInFailure(cause);
  }
}

export async function startOidcSignIn(options?: { readonly switchAccount?: boolean }) {
  const current = getOidcSession();
  if (current === null) return;
  try {
    const { url, pending } = await current.beginSignIn({
      returnTo: window.location.href,
      forceLogin:
        options?.switchAccount === true || readLocalStorage(FORCE_LOGIN_STORAGE_KEY) !== null,
    });
    window.sessionStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(pending));
    if (window.desktopBridge) {
      await window.desktopBridge.openExternal(url);
    } else {
      window.location.assign(url);
    }
  } catch (cause) {
    void reportSignInFailure(cause);
  }
}

export async function signOutOidc(): Promise<void> {
  try {
    window.localStorage.setItem(FORCE_LOGIN_STORAGE_KEY, "1");
  } catch {
    // The next sign-in may then reuse the provider's session.
  }
  await getOidcSession()?.signOut();
}
