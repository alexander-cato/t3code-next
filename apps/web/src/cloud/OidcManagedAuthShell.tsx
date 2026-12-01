import type { ReactNode } from "react";

import { OidcManagedRelayAuthProvider } from "./managedAuth";

/** The OIDC counterpart of the Clerk shells; it takes the same props so startup can swap them. */
export default function OidcManagedAuthShell({
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  return <OidcManagedRelayAuthProvider>{children}</OidcManagedRelayAuthProvider>;
}
