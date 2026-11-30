// @effect-diagnostics globalFetch:off -- This is the Chromium fetch adapter supplied to the Effect HTTP client.
import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import type { DesktopConnectTlsRoute } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { msg } from "gt-react";

let desktopRoutes: Promise<ReadonlyMap<string, DesktopConnectTlsRoute>> | undefined;
let initializedRoutes: ReadonlyMap<string, DesktopConnectTlsRoute> | undefined;

function loadRoutes() {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (bridge?.getConnectTlsRoutes === undefined) return undefined;
  desktopRoutes ??= bridge
    .getConnectTlsRoutes()
    .then((routes) => (initializedRoutes = new Map(routes.map((route) => [route.origin, route]))));
  return desktopRoutes;
}

function tunnelUrl(url: URL, route: DesktopConnectTlsRoute): URL {
  const result = new URL(route.httpOrigin);
  result.pathname = url.pathname;
  result.search = url.search;
  result.hash = url.hash;
  if (url.protocol === "wss:") result.protocol = "ws:";
  return result;
}

export function desktopConnectTlsResourceUrl(value: string): string {
  const url = initializedRoutes === undefined ? null : URL.parse(value);
  const route = url && initializedRoutes?.get(url.origin);
  return route && url ? tunnelUrl(url, route).href : value;
}

export const desktopConnectTlsFetch: typeof globalThis.fetch = async (input, init) => {
  const routes = loadRoutes();
  if (routes === undefined) return globalThis.fetch(input, init);
  const url = URL.parse(input instanceof Request ? input.url : input.toString());
  const route = url && (await routes.catch(() => undefined))?.get(url.origin);
  if (!route || !url) return globalThis.fetch(input, init);

  const options: RequestInit =
    input instanceof Request ? await copyRequest(input, init) : (init ?? {});
  return globalThis.fetch(tunnelUrl(url, route), {
    ...options,
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
  });
};

async function copyRequest(input: Request, init: RequestInit | undefined): Promise<RequestInit> {
  const request = new Request(input, init);
  return {
    method: request.method,
    headers: request.headers,
    body: request.body === null ? null : await request.arrayBuffer(),
    signal: request.signal,
    mode: request.mode,
  };
}

export const desktopConnectTlsWebSocketLayer = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.promise(async () => {
    const routes = await loadRoutes()?.catch(() => undefined);
    return Socket.WebSocketConstructor.of((input, options) => {
      const url = URL.parse(input);
      const route = url?.protocol === "wss:" ? routes?.get(`https://${url.host}`) : undefined;
      const target = route && url ? tunnelUrl(url, route).href : input;
      if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
        throw new TypeError(
          "WebSocket client options are not supported by the global WebSocket constructor",
        );
      }
      return new globalThis.WebSocket(target, options);
    });
  }),
);

export const desktopPinnedTlsEnrollmentsLayer = Layer.succeed(
  ClientCapabilities.PinnedTlsEnrollments,
  Effect.tryPromise({
    try: async () => [...((await loadRoutes())?.values() ?? [])],
    catch: () => {
      const message = msg("Could not load the local T3 Connect TLS enrollment.");
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: message,
        i18nMessage: [message],
      });
    },
  }),
);
