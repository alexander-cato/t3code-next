import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createOidcSession,
  OIDC_CALLBACK_PATH,
  type OidcSession,
} from "@t3tools/client-runtime/relay";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { fetch as expoFetch } from "expo/fetch";
import { getMessages, msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Alert } from "react-native";

import { resolveOidcClientConfig } from "./publicConfig";

const TOKENS_STORAGE_KEY = "t3code.cloud.oidc-session";

/** `<scheme>://oidc/callback`; each app variant registers its own scheme with the provider. */
export function oidcRedirectUri(): string | null {
  const scheme = Constants.expoConfig?.scheme;
  const value = Array.isArray(scheme) ? scheme[0] : scheme;
  return value ? `${value}:/${OIDC_CALLBACK_PATH}` : null;
}

let session: OidcSession | null | undefined;
// Set by sign-out so the next sign-in can choose another account instead of the provider's session.
let forceLogin = false;

export function getOidcSession(): OidcSession | null {
  if (session !== undefined) return session;
  const config = resolveOidcClientConfig();
  const redirectUri = oidcRedirectUri();
  session =
    config && redirectUri
      ? createOidcSession(
          { ...config, redirectUri },
          {
            randomBytes: Crypto.getRandomBytes,
            sha256: async (data) =>
              new Uint8Array(
                await Crypto.digest(
                  Crypto.CryptoDigestAlgorithm.SHA256,
                  data as Uint8Array<ArrayBuffer>,
                ),
              ),
            requestToken: async (endpoint, form) => {
              const response = await expoFetch(endpoint, {
                method: "POST",
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                  accept: "application/json",
                },
                body: new URLSearchParams(form).toString(),
                redirect: "error",
              });
              return { status: response.status, body: await response.json().catch(() => null) };
            },
            loadTokens: () => SecureStore.getItemAsync(TOKENS_STORAGE_KEY),
            saveTokens: (value) =>
              value === null
                ? SecureStore.deleteItemAsync(TOKENS_STORAGE_KEY)
                : SecureStore.setItemAsync(TOKENS_STORAGE_KEY, value, {
                    // Lock-screen activities refresh the relay token while the device is locked.
                    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
                  }),
          },
        )
      : null;
  return session;
}

const SIGNED_OUT = { _tag: "SignedOut" } as const;
const readSignedOut = () => SIGNED_OUT;
const noSubscription = () => () => undefined;

export function useOidcSnapshot() {
  const current = getOidcSession();
  return useSyncExternalStore(
    current?.subscribe ?? noSubscription,
    current?.getSnapshot ?? readSignedOut,
  );
}

export async function startOidcSignIn(options?: { readonly switchAccount?: boolean }) {
  const current = getOidcSession();
  if (current === null) return;
  try {
    const { url, pending } = await current.beginSignIn({
      forceLogin: forceLogin || options?.switchAccount === true,
    });
    const result = await WebBrowser.openAuthSessionAsync(url, current.config.redirectUri);
    if (result.type !== "success") return;
    await current.completeSignIn(result.url, pending);
    forceLogin = false;
  } catch (cause) {
    const m = await getMessages();
    Alert.alert(
      m(msg("Could not sign in to T3 Connect")),
      thrownErrorMessage(cause, m) ?? m(msg("Try again.")),
    );
  }
}

export async function signOutOidc(): Promise<void> {
  forceLogin = true;
  await getOidcSession()?.signOut();
}
