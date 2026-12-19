// oxlint-disable effecttsgo/node-builtin-import -- Tunnel agent connects Node WebSockets to local loopback TCP sockets.
// oxlint-disable effecttsgo/global-timers -- Reconnect backoff and WebSocket ping timers follow socket lifecycle.
import type {
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import {
  RelayTunnelMux,
  type RelayTunnelReadyInfo,
  type RelayTunnelStream,
} from "@t3tools/shared/relayTunnelMux";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import { isLoopbackEndpointOrigin, normalizeHostname } from "./linkChecks.ts";

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 30_000;
const STABLE_UPTIME_MS = 30_000;
const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const REJECTIONS_BEFORE_RECOVERY = 3;

export interface RelayTunnelClientFacts {
  readonly readyConnections: number;
  readonly hostname: string | null;
  readonly origin: string;
  readonly protocol: string | null;
}

export interface RelayTunnelClientHandle {
  readonly inspect: () => RelayTunnelClientFacts;
  readonly restart: () => void;
  readonly stop: () => void;
}

export interface ConnectRelayTunnelOptions {
  readonly relayUrl: string;
  readonly config: RelayManagedEndpointRuntimeConfig;
  readonly origin: RelayManagedEndpointOrigin;
  readonly onConnected?: (info: RelayTunnelReadyInfo) => void;
  readonly onReadinessChanged?: () => void;
  readonly onRejected?: (config: RelayManagedEndpointRuntimeConfig) => void;
  readonly onLog?: (
    level: "info" | "warn" | "debug",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
}

function tunnelWebSocketUrl(relayUrl: string): string {
  const url = new URL("/v1/tunnel/connect", relayUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
}

function originUrlString(origin: RelayManagedEndpointOrigin): string {
  const hostname = normalizeHostname(origin.localHttpHost);
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `http://${host}:${origin.localHttpPort}`;
}

function jitteredDelay(baseMs: number): number {
  const spread = Math.max(2, Math.floor(baseMs * 0.5));
  return Math.max(1, Math.round(baseMs * 0.75) + NodeCrypto.randomInt(0, spread));
}

export function connectRelayTunnel(options: ConnectRelayTunnelOptions): RelayTunnelClientHandle {
  const wsUrl = tunnelWebSocketUrl(options.relayUrl);
  const originString = originUrlString(options.origin);
  const openSockets = new Set<NodeNet.Socket>();

  let stopped = false;
  let activeWs: NodeWS.WebSocket | null = null;
  let activeMux: RelayTunnelMux | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingInterval: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptDelayMs = RECONNECT_BASE_MS;
  let connectedAtMs = 0;
  let consecutiveRejections = 0;

  let readyConnections = 0;
  let hostname: string | null = null;
  let protocol: string | null = null;

  const clearHeartbeat = () => {
    if (pingInterval !== null) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const updateReadiness = (
    nextReady: number,
    nextHostname: string | null,
    nextProtocol: string | null,
  ) => {
    const changed =
      readyConnections !== nextReady || hostname !== nextHostname || protocol !== nextProtocol;
    readyConnections = nextReady;
    hostname = nextHostname;
    protocol = nextProtocol;
    if (changed) {
      options.onReadinessChanged?.();
    }
  };

  const bridgeStream = (stream: RelayTunnelStream) => {
    // Enforce the loopback-only invariant before opening a local socket.
    if (!isLoopbackEndpointOrigin(options.origin)) {
      stream.destroy(new Error("Refusing to proxy tunnel stream to non-loopback origin"));
      return;
    }
    const localSocket = NodeNet.createConnection({
      host: normalizeHostname(options.origin.localHttpHost),
      port: options.origin.localHttpPort,
      allowHalfOpen: true,
    });
    openSockets.add(localSocket);

    const cleanup = () => {
      openSockets.delete(localSocket);
    };

    localSocket.on("data", (chunk) => {
      if (!stream.writableEnded && !stream.destroyed) {
        if (!stream.write(chunk)) {
          localSocket.pause();
        }
      }
    });
    stream.on("drain", () => {
      if (!localSocket.destroyed) {
        localSocket.resume();
      }
    });

    stream.on("data", (chunk) => {
      if (!localSocket.writableEnded && !localSocket.destroyed) {
        if (!localSocket.write(chunk)) {
          stream.pause();
        }
      }
    });
    localSocket.on("drain", () => {
      if (!stream.destroyed) {
        stream.resume();
      }
    });

    stream.on("end", () => {
      if (!localSocket.writableEnded && !localSocket.destroyed) {
        localSocket.end();
      }
    });
    localSocket.on("end", () => {
      if (!stream.writableEnded && !stream.destroyed) {
        stream.end();
      }
    });

    stream.on("error", () => {
      if (!localSocket.destroyed) localSocket.destroy();
      cleanup();
    });
    localSocket.on("error", () => {
      if (!stream.destroyed) stream.destroy();
      cleanup();
    });
    stream.on("close", () => {
      if (!localSocket.destroyed) localSocket.destroy();
      cleanup();
    });
    localSocket.on("close", () => {
      cleanup();
    });
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== null) return;
    const delay = jitteredDelay(attemptDelayMs);
    attemptDelayMs = Math.min(attemptDelayMs * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectOnce();
    }, delay);
    reconnectTimer.unref?.();
  };

  const connectOnce = () => {
    if (stopped) return;
    clearHeartbeat();

    const ws = new NodeWS.WebSocket(wsUrl, {
      followRedirects: false,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
      headers: {
        authorization: `Bearer ${options.config.connectorToken}`,
        "x-t3-tunnel-id": options.config.tunnelId ?? "",
        "x-t3-tunnel-transport": options.config.transport ?? "http",
      },
    });
    activeWs = ws;

    const mux = new RelayTunnelMux(ws, {
      role: "agent",
      onStream: bridgeStream,
      onReady: (info) => {
        if (stopped || activeWs !== ws) return;
        connectedAtMs = performance.now();
        consecutiveRejections = 0;
        updateReadiness(1, info.hostname, "websocket");
        options.onLog?.("info", "Built-in relay tunnel connected", {
          hostname: info.hostname,
          tunnelId: info.tunnelId,
        });
        options.onConnected?.(info);
      },
      onPong: () => {
        if (pongTimer !== null) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
      },
      onClose: () => {
        if (activeWs !== ws) return;
        clearHeartbeat();
        activeWs = null;
        activeMux = null;
        if (connectedAtMs > 0 && performance.now() - connectedAtMs >= STABLE_UPTIME_MS) {
          attemptDelayMs = RECONNECT_BASE_MS;
        }
        connectedAtMs = 0;
        updateReadiness(0, hostname, null);
        scheduleReconnect();
      },
    });
    activeMux = mux;

    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      if (res.statusCode === 401 || res.statusCode === 403) {
        consecutiveRejections += 1;
        options.onLog?.("warn", "Built-in relay tunnel handshake rejected", {
          status: res.statusCode,
          consecutiveRejections,
        });
        if (consecutiveRejections >= REJECTIONS_BEFORE_RECOVERY) {
          consecutiveRejections = 0;
          options.onRejected?.(options.config);
        }
      } else {
        options.onLog?.("warn", "Built-in relay tunnel unexpected HTTP response", {
          status: res.statusCode,
        });
      }
      ws.terminate();
    });

    ws.on("open", () => {
      if (stopped || activeWs !== ws) return;
      pingInterval = setInterval(() => {
        if (!mux.isOpen) return;
        mux.ping();
        if (pongTimer === null) {
          pongTimer = setTimeout(() => {
            pongTimer = null;
            options.onLog?.("warn", "Built-in relay tunnel keepalive timed out; reconnecting");
            ws.terminate();
          }, PONG_TIMEOUT_MS);
          pongTimer.unref?.();
        }
      }, PING_INTERVAL_MS);
      pingInterval.unref?.();
    });

    ws.on("error", (error) => {
      options.onLog?.("debug", "Built-in relay tunnel socket error", {
        message: error.message,
      });
    });
  };

  connectOnce();

  return {
    inspect: () => ({
      readyConnections,
      hostname,
      origin: originString,
      protocol,
    }),
    restart: () => {
      if (stopped) return;
      clearHeartbeat();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      attemptDelayMs = RECONNECT_BASE_MS;
      const ws = activeWs;
      activeWs = null;
      activeMux?.close(1000, "Restarting tunnel");
      activeMux = null;
      ws?.terminate();
      updateReadiness(0, hostname, null);
      connectOnce();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearHeartbeat();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const mux = activeMux;
      const ws = activeWs;
      activeMux = null;
      activeWs = null;
      mux?.close(1000, "Stopping tunnel");
      ws?.terminate();
      for (const socket of openSockets) {
        socket.destroy();
      }
      openSockets.clear();
      updateReadiness(0, null, null);
    },
  };
}
