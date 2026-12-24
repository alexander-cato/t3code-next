// oxlint-disable effecttsgo/node-builtin-import -- stands in for the desktop app's per-session Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import { sealHostComputerUseGrant } from "@t3tools/shared/hostComputerUseGrant";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HostComputerUse from "./HostComputerUse.ts";
import { HOST_COMPUTER_USE_GRANT_PATH } from "@t3tools/contracts/hostComputerUse";
import { EventId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

const FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

const desktopSocket = Effect.acquireRelease(
  Effect.promise(async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cu-test-"));
    const socketPath = NodePath.join(directory, "agent.sock");
    /** Connections to drop unanswered, and whether actions hang, as when the desktop is busy. */
    const faults = { drop: 0, hang: false };
    const hung = Promise.withResolvers<void>();
    const requests: Array<{
      method: string | undefined;
      path: string | undefined;
      auth: string | undefined;
      body: string;
    }> = [];
    const server = NodeHttp.createServer(async (request, response) => {
      if (request.method === "DELETE" && faults.drop > 0) {
        faults.drop -= 1;
        request.socket.destroy();
        return;
      }
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({
        method: request.method,
        path: request.url,
        auth: request.headers.authorization,
        body,
      });
      if (request.url === "/act" && faults.hang) {
        hung.resolve();
        return;
      }
      if (request.url === "/preview") {
        response.writeHead(200, { "X-Image-Width": 800, "X-Image-Height": 400 });
        response.end(FRAME);
      } else {
        response.writeHead(204);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return { directory, socketPath, requests, faults, hung, server };
  }),
  ({ directory, server }) =>
    Effect.promise(async () => {
      server.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }),
);

const SECRET = "desktop-secret";

const writeGrant = (threadId: string, socketPath: string, edit = (text: string) => text) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = NodePath.join(stateDir, HOST_COMPUTER_USE_GRANT_PATH);
    const { text, token } = yield* sealHostComputerUseGrant(SECRET, {
      shareId: `share-${threadId}`,
      threadId,
      socketPath,
      expiresAt: "2999-01-01T00:00:00.000Z",
      target: { name: "TextEdit", bundleId: "com.apple.TextEdit", title: "Notes" },
    });
    assert.notInclude(text, token);
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFSP.writeFile(path, edit(text));
    });
    return token;
  });

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const createThread = Effect.fn(function* (
  threadId: ThreadId,
  state: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { thread } = McpToolAccessTestkit.idleThreadProjection(
    McpToolAccessTestkit.liveThreadShell(threadId),
  );
  yield* projections.apply({
    id: EventId.make(`thread:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: EPOCH,
    payload: { ...thread, ...state },
  });
});

const TestLayer = HostComputerUse.layer.pipe(
  Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  Layer.provideMerge(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        desktopBootstrapSecret: SECRET,
      })),
    ),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-use-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live("only the granted thread reaches the session, in screenshot pixels", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const token = yield* writeGrant("thread-granted", socket.socketPath);
    const computer = yield* HostComputerUse.HostComputerUse;

    const other = yield* computer.screenshot(ThreadId.make("thread-other")).pipe(Effect.flip);
    assert.include(other.message, "No computer use session is shared with this thread");
    assert.lengthOf(socket.requests, 0);

    const granted = ThreadId.make("thread-granted");
    yield* createThread(granted);
    const beforeLooking = yield* computer
      .act(granted, { kind: "click", x: 10, y: 10 })
      .pipe(Effect.flip);
    assert.include(beforeLooking.message, "computer_screenshot first");

    const frame = yield* computer.screenshot(granted);
    assert.deepStrictEqual(frame.screenshot, {
      mimeType: "image/jpeg",
      data: FRAME.toString("base64"),
      width: 800,
      height: 400,
    });

    yield* computer.act(granted, { kind: "click", x: 200, y: 300 });
    const click = socket.requests.find((request) => request.path === "/act");
    assert.strictEqual(click?.auth, `Bearer ${token}`);
    assert.deepStrictEqual(JSON.parse(click!.body), { kind: "click", x: 0.25, y: 0.75 });
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("refuses a grant file another process rewrote", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    yield* writeGrant("thread-granted", socket.socketPath, (text) =>
      text.replace('"threadId":"thread-granted"', '"threadId":"thread-intruder"'),
    );
    const computer = yield* HostComputerUse.HostComputerUse;
    for (const thread of ["thread-intruder", "thread-granted"]) {
      yield* computer.screenshot(ThreadId.make(thread)).pipe(Effect.flip);
    }
    assert.lengthOf(socket.requests, 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("a thread that ended, opened to a guest or came from a limited link loses its share", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const computer = yield* HostComputerUse.HostComputerUse;
    const now = yield* DateTime.now;
    const cases: Record<string, Partial<OrchestrationV2AppThread>> = {
      archived: { archivedAt: now },
      deleted: { deletedAt: now },
      settled: { settledOverride: "settled", settledAt: now },
      guest: {
        guestShare: {
          id: GuestShareId.make("guest-share"),
          host: "guest.example.test",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2999-01-01T00:00:00.000Z",
          guestName: null,
          messages: [],
        },
      },
      linked: { linkOrigin: { sessionId: "link", label: "Laptop", access: "approval-required" } },
    };
    for (const [id, thread] of Object.entries(cases)) {
      yield* createThread(ThreadId.make(id), thread);
      const token = yield* writeGrant(id, socket.socketPath);
      yield* computer.act(ThreadId.make(id), { kind: "key", key: "a" }).pipe(Effect.flip);
      assert.deepStrictEqual(socket.requests.splice(0), [
        { method: "DELETE", path: "/share", auth: `Bearer ${token}`, body: "" },
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("ending a share stops the thread's running call and outlasts a dropped request", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* createThread(thread);
    yield* writeGrant(thread, socket.socketPath);
    const computer = yield* HostComputerUse.HostComputerUse;
    socket.faults.hang = true;
    socket.faults.drop = 2;
    const call = yield* computer
      .act(thread, { kind: "type", text: "long" })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => socket.hung.promise);

    yield* computer.revoke(thread);
    assert.include((yield* Fiber.join(call)).message, "session has ended");
    assert.strictEqual(socket.faults.drop, 0);
    assert.strictEqual(socket.requests.at(-1)?.method, "DELETE");
    yield* Effect.promise(
      () => new Promise<void>((resolve) => void socket.server.close(() => resolve())),
    );
    // Nothing listens any more, so there is no share left to end.
    yield* computer.revoke(thread);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);
