import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly clerkFrontendApiHostname?: string | undefined;
  readonly devServerOrigin?: string | undefined;
  readonly isDevelopment: boolean;
  readonly connectTls?: {
    readonly origins: ReadonlySet<string>;
    readonly gateways: ReadonlyMap<string, { readonly name: string; readonly value: string }>;
    readonly enrollmentUnavailable: boolean;
  };
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
  readonly webContentsId?: number | undefined;
  readonly frame?: { readonly parent: unknown } | null | undefined;
  readonly requestHeaders: Record<string, string>;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    Result.match(NetAddress.ipFromString(hostname), {
      onSuccess: NetAddress.isLoopback,
      onFailure: () => false,
    })
  );
}

function toHttpOrigin(url: URL): string {
  if (url.protocol === "ws:") {
    return `http://${url.host}`;
  }
  if (url.protocol === "wss:") {
    return `https://${url.host}`;
  }
  return url.origin;
}

export function shouldBlockDirectConnectTlsRequest(
  policy: MainWindowRequestHeaderPolicy,
  details: Pick<MainWindowRequestHeaderDetails, "url" | "webContentsId">,
): boolean {
  const transport = policy.connectTls;
  if (transport === undefined) return false;
  const url = URL.parse(details.url);
  if (url === null) return false;
  const secure = URL.parse(`https://${url.host}`);
  return (
    (secure !== null && transport.origins.has(secure.origin)) ||
    (transport.enrollmentUnavailable &&
      details.webContentsId === policy.mainWebContentsId &&
      (url.protocol === "https:" ||
        url.protocol === "wss:" ||
        !isLoopbackHostname(normalizeHostname(url.hostname))))
  );
}

function isSubframe(details: MainWindowRequestHeaderDetails): boolean {
  try {
    return details.frame != null && details.frame.parent !== null;
  } catch {
    return true;
  }
}

function hasExactDesktopOriginHeader(
  requestHeaders: Record<string, string>,
  desktopOrigin: string,
): boolean {
  let matched = false;
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "origin") continue;
    if (value !== desktopOrigin) return false;
    matched = true;
  }
  return matched;
}

function shouldPreserveOriginHeader(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  const hostname = normalizeHostname(url.hostname);
  if (
    policy.clerkFrontendApiHostname !== undefined &&
    hostname === normalizeHostname(policy.clerkFrontendApiHostname)
  ) {
    return true;
  }
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(hostname);
}

/**
 * Strips Electron's synthetic `Origin` (`t3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
 */
export function stripDesktopOriginHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): Record<string, string> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) {
    return undefined;
  }

  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || shouldPreserveOriginHeader(policy, parsedUrl)) {
    return undefined;
  }

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest">,
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  const transport = policy.connectTls;
  const protect =
    transport !== undefined && (transport.enrollmentUnavailable || transport.origins.size > 0);
  if (protect) {
    session.webRequest.onBeforeRequest(
      { urls: REMOTE_REQUEST_URL_PATTERNS },
      (details, callback) => {
        const cancel = shouldBlockDirectConnectTlsRequest(policy, details);
        callback(cancel ? { cancel: true } : {});
      },
    );
  }
  session.webRequest.onBeforeSendHeaders(
    { urls: REMOTE_REQUEST_URL_PATTERNS },
    (details, callback) => {
      const requestHeaders = stripDesktopOriginHeaders(policy, details);
      const url = URL.parse(details.url);
      const proof = url === null ? undefined : transport?.gateways.get(toHttpOrigin(url));
      // Sandboxed asset documents can load their own signed resources. RPC and
      // authenticated API traffic can only originate in the app's main frame.
      const signedAsset =
        url?.protocol === "http:" &&
        url.pathname.startsWith("/api/assets/") &&
        (details.method === "GET" || details.method === "HEAD");
      if (
        proof !== undefined &&
        details.webContentsId === policy.mainWebContentsId &&
        (!isSubframe(details) || signedAsset)
      ) {
        callback({
          requestHeaders: {
            ...(requestHeaders ?? details.requestHeaders),
            [proof.name]: proof.value,
          },
        });
        return;
      }
      callback(requestHeaders === undefined ? {} : { requestHeaders });
    },
  );
  return () => {
    if (protect) session.webRequest.onBeforeRequest(null);
    session.webRequest.onBeforeSendHeaders(null);
  };
}
