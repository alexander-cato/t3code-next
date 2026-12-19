// oxlint-disable effecttsgo/node-builtin-import -- Tests the gateway against a real local TLS listener.
// oxlint-disable effecttsgo/global-fetch -- Drives the native gateway from a standard HTTP client.
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttps from "node:https";
import * as NodeTls from "node:tls";
import { expect, it } from "vite-plus/test";

import { openDesktopConnectTlsGateway } from "./DesktopConnectTls.ts";

it("routes protected HTTP and application WebSockets and closes their sockets with the window", async () => {
  using cleanup = new DisposableStack();
  const [cert, key] = await Promise.all([
    NodeFSP.readFile(
      new URL("../../../server/src/peer/fixtures/localhost-cert.pem", import.meta.url),
    ),
    NodeFSP.readFile(
      new URL("../../../server/src/peer/fixtures/localhost-key.pem", import.meta.url),
    ),
  ]);
  const origin = new URL("https://managed.example.test");
  const requests: Array<{ url: string | undefined; host: string | undefined }> = [];
  const environment = NodeHttps.createServer({ cert, key }, async (request, response) => {
    requests.push({ url: request.url, host: request.headers.host });
    if (request.url === "/redirect") {
      response.writeHead(307, { location: "https://different.example.test" }).end();
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk);
    response.end(
      JSON.stringify({
        authorization: request.headers.authorization,
        proto: request.headers["x-forwarded-proto"],
        body: Buffer.concat(body).toString(),
        leakedProof: request.headers["x-t3-desktop-tunnel"],
      }),
    );
  });
  const sockets = new NodeWS.WebSocketServer({ server: environment });
  sockets.on("connection", (socket, request) => {
    requests.push({ url: request.url, host: request.headers.host });
    socket.on("message", (data) => socket.send(`echo ${String(data)}`));
  });
  cleanup.defer(() => {
    environment.closeAllConnections();
    environment.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  });
  environment.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(environment, "listening");
  const address = environment.address();
  if (typeof address !== "object" || address === null) throw new Error("Missing TLS test server");

  const gateway = await openDesktopConnectTlsGateway(origin, async (signal) => {
    const socket = NodeTls.connect({ host: "127.0.0.1", port: address.port, ca: cert });
    signal.addEventListener("abort", () => socket.destroy(), { once: true });
    await NodeEvents.EventEmitter.once(socket, "secureConnect");
    return socket;
  });
  cleanup.defer(gateway.close);
  const headers = { [gateway.proof.name]: gateway.proof.value };
  const localUrl = `${gateway.httpOrigin}/oauth/token?channel=desktop`;
  expect((await fetch(localUrl)).status).toBe(403);
  expect(requests).toHaveLength(0);
  const response = await fetch(localUrl, {
    method: "POST",
    body: "one-time credential",
    headers: { ...headers, authorization: "DPoP app credential" },
  });
  expect(await response.json()).toEqual({
    authorization: "DPoP app credential",
    proto: "https",
    body: "one-time credential",
  });
  expect((await fetch(`${gateway.httpOrigin}/redirect`, { headers })).status).toBe(502);

  const ws = new NodeWS.WebSocket(gateway.httpOrigin.replace("http:", "ws:") + "/ws?ticket=one", {
    headers,
  });
  cleanup.defer(() => ws.terminate());
  await NodeEvents.EventEmitter.once(ws, "open");
  const message = NodeEvents.EventEmitter.once(ws, "message");
  ws.send("frame");
  expect(String((await message)[0])).toBe("echo frame");
  expect(requests).toEqual([
    { url: "/oauth/token?channel=desktop", host: origin.host },
    { url: "/redirect", host: origin.host },
    { url: "/ws?ticket=one", host: origin.host },
  ]);

  const [remote] = sockets.clients;
  if (!remote) throw new Error("Missing environment WebSocket");
  const remoteClosed = NodeEvents.EventEmitter.once(remote, "close");
  const clientClosed = NodeEvents.EventEmitter.once(ws, "close");
  gateway.close();
  await Promise.all([remoteClosed, clientClosed]);
});
