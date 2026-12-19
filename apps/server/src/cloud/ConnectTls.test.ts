// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Exercises real TLS sockets and an HTTPS carrier.
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { expect, it } from "vite-plus/test";

import * as ConnectTls from "./ConnectTls.ts";

const edge = {
  cert: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-cert.pem", import.meta.url)),
  key: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-key.pem", import.meta.url)),
};

function createTestIdentity(directory: string, name: string) {
  const key = NodePath.join(directory, `${name}.key`);
  const cert = NodePath.join(directory, `${name}.pem`);
  NodeChildProcess.execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${name}`,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  return { key: NodeFS.readFileSync(key), cert: NodeFS.readFileSync(cert) };
}

async function testListener(server: NodeNet.Server, cleanup: DisposableStack) {
  cleanup.defer(() => {
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing listener address");
  return address.port;
}

it("keeps application bytes out of the carrier and rejects untrusted peers and legacy TLS", async () => {
  using cleanup = new DisposableStack();
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-tls-tunnel-test-"));
  cleanup.defer(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
  const environment = createTestIdentity(directory, "environment");
  const device = createTestIdentity(directory, "device");
  const stranger = createTestIdentity(directory, "stranger");
  let requests = 0;
  const app = NodeHttp.createServer((request, response) => {
    requests += 1;
    response.setHeader("connection", "close");
    response.end(`reply to ${request.headers.authorization}`);
  });
  const appSockets = new NodeWS.WebSocketServer({ server: app });
  appSockets.on("connection", (socket) => {
    socket.on("message", (message) => socket.send(`echo: ${message}`));
  });
  cleanup.defer(() => {
    for (const socket of appSockets.clients) socket.terminate();
    appSockets.close();
  });
  const environmentPort = await testListener(app, cleanup);
  const ingress = await ConnectTls.listenForTunnel({
    port: 0,
    environmentPort,
    identity: environment,
    clientCa: device.cert,
  });
  cleanup.defer(ingress.close);

  const observed: Buffer[] = [];
  const carrier = new NodeWS.WebSocketServer({ noServer: true });
  const proxy = NodeHttps.createServer(edge, (_request, response) => {
    response.writeHead(200).end("Legacy plaintext route");
  });
  proxy.on("upgrade", (request, socket, head) => {
    carrier.handleUpgrade(request, socket, head, (incoming) => {
      const outbound = new NodeWS.WebSocket(
        `ws://127.0.0.1:${ingress.port}${request.url}`,
        incoming.protocol,
      );
      const forward = NodeWS.createWebSocketStream(outbound);
      const reverse = NodeWS.createWebSocketStream(incoming);
      forward.on("data", (chunk: Buffer) => observed.push(chunk));
      reverse.on("data", (chunk: Buffer) => observed.push(chunk));
      forward.on("error", () => reverse.destroy());
      reverse.on("error", () => forward.destroy());
      forward.on("close", () => reverse.destroy());
      reverse.on("close", () => forward.destroy());
      forward.pipe(reverse);
      reverse.pipe(forward);
    });
  });
  cleanup.defer(() => {
    for (const socket of carrier.clients) socket.terminate();
    carrier.close();
  });
  const proxyPort = await testListener(proxy, cleanup);
  const endpoint = `https://127.0.0.1:${proxyPort}`;
  const localRequest = (port: number) =>
    fetch(`http://127.0.0.1:${port}/api/example`, {
      headers: { authorization: "Bearer fixture-private-token" },
    });

  for (const [pin, identity] of [
    [environment.cert, stranger],
    [stranger.cert, device],
  ] as const) {
    const client = await ConnectTls.openTunnel({
      endpoint,
      port: 0,
      identity,
      environmentCertificate: pin,
      carrierCa: edge.cert,
    });
    cleanup.defer(client.close);
    await expect(localRequest(client.port)).rejects.toThrow();
  }
  await expect(
    ConnectTls.openTunnel({
      endpoint: endpoint.replace("https:", "http:"),
      port: 0,
      identity: device,
      environmentCertificate: environment.cert,
    }),
  ).rejects.toThrow("HTTPS origin");

  const legacyCarrier = new NodeWS.WebSocket(
    `wss://127.0.0.1:${proxyPort}/api/t3-connect/tls`,
    "t3-connect-tls-v1",
    { ca: edge.cert },
  );
  cleanup.defer(() => legacyCarrier.terminate());
  await NodeEvents.EventEmitter.once(legacyCarrier, "open");
  const legacy = NodeTls.connect({
    socket: NodeWS.createWebSocketStream(legacyCarrier),
    ...device,
    ca: environment.cert,
    maxVersion: "TLSv1.2",
  });
  cleanup.defer(() => legacy.destroy());
  await expect(NodeEvents.EventEmitter.once(legacy, "secureConnect")).rejects.toThrow();
  expect((await localRequest(ingress.port)).status).toBe(426);
  expect(requests).toBe(0);

  const client = await ConnectTls.openTunnel({
    endpoint,
    port: 0,
    identity: device,
    environmentCertificate: environment.cert,
    carrierCa: edge.cert,
  });
  cleanup.defer(client.close);
  const response = await localRequest(client.port);
  expect(await response.text()).toBe("reply to Bearer fixture-private-token");
  expect(requests).toBe(1);
  const appSocket = new NodeWS.WebSocket(`ws://127.0.0.1:${client.port}/ws`);
  cleanup.defer(() => appSocket.terminate());
  await NodeEvents.EventEmitter.once(appSocket, "open");
  const echo = NodeEvents.EventEmitter.once(appSocket, "message");
  appSocket.send("fixture-private-message");
  const [data] = await echo;
  expect(String(data)).toBe("echo: fixture-private-message");
  expect(observed.length).toBeGreaterThan(0);
  const ciphertext = Buffer.concat(observed);
  expect(ciphertext.includes("fixture-private-token")).toBe(false);
  expect(ciphertext.includes("fixture-private-message")).toBe(false);
});
