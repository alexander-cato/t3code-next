import { useClerk } from "@clerk/react";

import { cloudAuthProvider } from "../../cloud/publicConfig";

function useClerkStatusFailed() {
  return useClerk().status === "error";
}

// OIDC restores its session from local storage, so it has no script load that can fail.
export const useClerkLoadFailed: () => boolean =
  cloudAuthProvider() === "oidc" ? () => false : useClerkStatusFailed;

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
