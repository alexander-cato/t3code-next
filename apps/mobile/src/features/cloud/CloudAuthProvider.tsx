import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import type { ReactNode } from "react";

import {
  clerkAccountSource,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { getOidcSession } from "./oidcAuth";
import { cloudAuthProvider, hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
const oidcSession =
  hasCloudPublicConfig() && cloudAuthProvider(cloudConfig) === "oidc" ? getOidcSession() : null;
// Build-time constant: null when this build has no Clerk cloud config.
const publishableKey =
  hasCloudPublicConfig() && cloudAuthProvider(cloudConfig) === "clerk"
    ? cloudConfig.clerk.publishableKey
    : null;

if (oidcSession) {
  cloudAccountService.attach({
    addListener: oidcSession.addListener,
    readRelayToken: oidcSession.getAccessToken,
  });
} else if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  cloudAccountService.attach(
    clerkAccountSource(
      getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache }),
    ),
  );
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      tokenCache={tokenCache}
      __experimental_resourceCache={resourceCache}
    >
      {props.children}
    </ClerkProvider>
  );
}
