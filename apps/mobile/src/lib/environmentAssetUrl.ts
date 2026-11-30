import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

import { isPinnedTlsAddress } from "../native/pinnedTlsAddress";

export function resolveEnvironmentAssetUrl(base: string, path: string): string | null {
  const resolved = resolveAssetUrl(base, path);
  if (resolved === null || !isPinnedTlsAddress(base)) return resolved;
  const url = new URL(resolved);
  return url.origin === new URL(base).origin && !url.username && !url.password ? resolved : null;
}
