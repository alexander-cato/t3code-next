// oxlint-disable effecttsgo/node-builtin-import -- Tests verify binary stream multiplexing with Node streams and HTTP.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "@effect/vitest";

import {
  RelayTunnelMux,
  type RelayTunnelReadyInfo,
  type RelayTunnelStream,
  type RelayTunnelWebSocketLike,
} from "./relayTunnelMux.ts";

class InMemoryWebSocket extends NodeEvents.EventEmitter implements RelayTunnelWebSocketLike {
  readyState = 1;
  peer: InMemoryWebSocket | null = null;

  send(data: Uint8Array | Buffer): void {
    if (this.readyState !== 1 || !this.peer || this.peer.readyState !== 1) return;
    const copy = Buffer.from(data);
    queueMicrotask(() => {
      if (this.peer && this.peer.readyState === 1) {
        this.peer.emit("message", copy);
      }
    });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const reasonBuf = Buffer.from(reason);
    queueMicrotask(() => {
      this.emit("close", code, reasonBuf);
      if (this.peer && this.peer.readyState !== 3) {
        this.peer.readyState = 3;
        this.peer.emit("close", code, reasonBuf);
      }
    });
  }

  terminate(): void {
    this.close(1006, "terminated");
  }
}

function createMuxPair() {
  const serverWs = new InMemoryWebSocket();
  const agentWs = new InMemoryWebSocket();
  serverWs.peer = agentWs;
  agentWs.peer = serverWs;
  return { serverWs, agentWs };
}

function readAll(stream: NodeStream.Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

describe("RelayTunnelMux", () => {
  it("delivers READY, PING/PONG, and concurrent bidirectional streams with half-close FIN", async () => {
    const { serverWs, agentWs } = createMuxPair();
    let resolveReady!: (info: RelayTunnelReadyInfo) => void;
    const agentReady = new Promise<RelayTunnelReadyInfo>((resolve) => {
      resolveReady = resolve;
    });
    const agentMux = new RelayTunnelMux(agentWs, {
      role: "agent",
      onReady: resolveReady,
      onStream: (stream) => {
        void readAll(stream).then((reqBody) => {
          stream.end(Buffer.concat([Buffer.from("reply:"), reqBody]));
        });
      },
    });
    const pongPromise = new Promise<void>((resolve) => {
      const serverMux = new RelayTunnelMux(serverWs, {
        role: "server",
        onPong: resolve,
      });
      serverMux.sendReady({ hostname: "env-1234.connect.example.test", tunnelId: "tun-1" });
      serverMux.ping();

      void (async () => {
        const s1 = serverMux.openStream()!;
        const s2 = serverMux.openStream()!;
        expect(s1.streamId).toBe(1);
        expect(s2.streamId).toBe(3);

        s1.end("alpha");
        s2.end("beta");

        const [r1, r2] = await Promise.all([readAll(s1), readAll(s2)]);
        expect(r1.toString("utf8")).toBe("reply:alpha");
        expect(r2.toString("utf8")).toBe("reply:beta");
        serverMux.close();
        agentMux.close();
      })();
    });

    expect(await agentReady).toEqual({
      hostname: "env-1234.connect.example.test",
      tunnelId: "tun-1",
    });
    await pongPromise;
  });

  it("transfers multi-megabyte payloads across flow-control windows without stalling", async () => {
    const { serverWs, agentWs } = createMuxPair();
    const payload = Buffer.alloc(1.5 * 1024 * 1024, 0xab);

    const agentMux = new RelayTunnelMux(agentWs, {
      role: "agent",
      onStream: (stream) => {
        stream.pipe(stream);
      },
    });
    const serverMux = new RelayTunnelMux(serverWs, { role: "server" });
    const stream = serverMux.openStream()!;
    const receivedPromise = readAll(stream);
    stream.end(payload);
    const received = await receivedPromise;

    expect(received.byteLength).toBe(payload.byteLength);
    expect(received.equals(payload)).toBe(true);
    serverMux.close();
    agentMux.close();
  });

  it("supports HTTP/1.1 requests and responses via node:http over a mux stream", async () => {
    const { serverWs, agentWs } = createMuxPair();
    const httpServer = NodeHttp.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
    });
    try {
      const agentMux = new RelayTunnelMux(agentWs, {
        role: "agent",
        onStream: (stream) => {
          httpServer.emit("connection", stream);
        },
      });
      const serverMux = new RelayTunnelMux(serverWs, { role: "server" });

      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            method: "POST",
            path: "/hello?x=1",
            headers: {
              host: "env-abc.connect.test",
              "content-length": "5",
              connection: "close",
            },
            createConnection: () => serverMux.openStream()! as unknown as import("node:net").Socket,
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end("world");
      });

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        method: "POST",
        url: "/hello?x=1",
        host: "env-abc.connect.test",
        body: "world",
      });
      serverMux.close();
      agentMux.close();
    } finally {
      httpServer.close();
    }
  });

  it("propagates RST and transport closure to active streams", async () => {
    const { serverWs, agentWs } = createMuxPair();
    let agentStream: RelayTunnelStream | null = null;
    let resolveOpened!: () => void;
    const streamOpened = new Promise<void>((resolve) => {
      resolveOpened = resolve;
    });
    const agentMux = new RelayTunnelMux(agentWs, {
      role: "agent",
      onStream: (stream) => {
        agentStream = stream;
        resolveOpened();
      },
    });

    const serverMux = new RelayTunnelMux(serverWs, { role: "server" });
    const clientStream = serverMux.openStream()!;
    await streamOpened;

    const agentErr = new Promise<Error>((resolve) => agentStream!.once("error", resolve));
    const clientErr = new Promise<Error>((resolve) => clientStream.once("error", resolve));
    clientStream.destroy(new Error("boom"));

    await expect(agentErr).resolves.toBeInstanceOf(Error);
    await expect(clientErr).resolves.toBeInstanceOf(Error);
    serverMux.close();
    agentMux.close();
  });
});
