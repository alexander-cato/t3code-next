import { useClerk } from "@clerk/react";

import { startOidcSignIn } from "../../cloud/oidcAuth";
import { cloudAuthProvider } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { resolveClerkSignInProps } from "./authRedirect";
import { retryClerkLoad } from "./clerkLoadFailure";

function useClerkAuthPrompt() {
  const clerk = useClerk();
  const openAuthPrompt = () => {
    if (clerk.status === "error") {
      retryClerkLoad();
      return;
    }
    clerk.openSignIn(resolveClerkSignInProps(window.location.href, isElectron));
  };
  return { openAuthPrompt };
}

const openOidcAuthPrompt = () => void startOidcSignIn();
const oidcAuthPrompt = () => ({ openAuthPrompt: openOidcAuthPrompt });

export const useT3ConnectAuthPrompt: () => { openAuthPrompt: () => void } =
  cloudAuthProvider() === "oidc" ? oidcAuthPrompt : useClerkAuthPrompt;
