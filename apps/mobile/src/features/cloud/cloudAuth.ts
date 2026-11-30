import { useAuth, useUser } from "@clerk/expo";

import { getOidcSession, useOidcSnapshot } from "./oidcAuth";
import { cloudAuthProvider, resolveRelayClerkTokenOptions } from "./publicConfig";

/** The account state cloud features need, from whichever provider this build uses. */
export interface CloudAuthState {
  /** False until the provider knows whether anyone is signed in. */
  readonly isLoaded: boolean;
  /** Undefined until loaded. */
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly email: string | null;
  /** The relay bearer token: a Clerk JWT or the OIDC access token. */
  readonly getRelayToken: () => Promise<string | null>;
}

function useClerkCloudAuth(): CloudAuthState {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  return {
    isLoaded,
    isSignedIn,
    userId,
    email: user?.primaryEmailAddress?.emailAddress ?? null,
    getRelayToken: () => getToken(resolveRelayClerkTokenOptions()),
  };
}

const readOidcRelayToken = async () => (await getOidcSession()?.getAccessToken()) ?? null;

function useOidcCloudAuth(): CloudAuthState {
  const snapshot = useOidcSnapshot();
  const isLoaded = snapshot._tag !== "Loading";
  return {
    isLoaded,
    isSignedIn: isLoaded ? snapshot._tag === "SignedIn" : undefined,
    userId: snapshot._tag === "SignedIn" ? snapshot.accountId : isLoaded ? null : undefined,
    email: snapshot._tag === "SignedIn" ? (snapshot.email ?? snapshot.name) : null,
    getRelayToken: readOidcRelayToken,
  };
}

// The provider is fixed per build, so every render calls the same hook. Every mobile caller
// counts a pending Clerk session as signed in.
export const useCloudAuth: () => CloudAuthState =
  cloudAuthProvider() === "oidc" ? useOidcCloudAuth : useClerkCloudAuth;
