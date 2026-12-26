import { useClerk } from "@clerk/react";

import { cloudAuthProvider } from "../../cloud/publicConfig";

function useClerkStatusFailed() {
  return useClerk().status === "error";
}

// OIDC restores its session from local storage, so it has no script load that can fail.
export const useClerkLoadFailed: () => boolean =
  cloudAuthProvider() === "oidc" ? () => false : useClerkStatusFailed;

export function retryClerkLoad() {
  // Clerk never retries a failed script load. managedAuth starts it over when the
  // network returns; for any other failure a reload is the only recovery.
  window.location.reload();
}
