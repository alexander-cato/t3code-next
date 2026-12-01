const suffix = ".t3-connect.invalid";

export const pinnedTlsAddress = (id: string) => `https://${id}${suffix}/`;

function isReservedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === suffix.slice(1) || host.endsWith(suffix);
}

export function pinnedTlsId(url: URL): string | undefined {
  const { hostname } = url;
  if (!isReservedHost(hostname)) return undefined;
  const id = hostname.slice(0, -suffix.length);
  if (
    !hostname.endsWith(suffix) ||
    !/^[a-f0-9]{48}$/.test(id) ||
    (url.protocol !== "https:" && url.protocol !== "wss:") ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error("Invalid pinned TLS environment address.");
  }
  return id;
}

/** Detect the reserved host even when malformed so ordinary networking never handles it. */
export function isPinnedTlsAddress(address: string): boolean {
  try {
    return isReservedHost(new URL(address).hostname);
  } catch {
    const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#\\]*)/i.exec(address.trim())?.[1];
    const host = authority?.split("@").at(-1)?.split(":")[0];
    return host !== undefined && isReservedHost(host);
  }
}
