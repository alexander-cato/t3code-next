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
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HostComputerUse from "./HostComputerUse.ts";
import {
  type ComputerUseShare,
  type HostComputerUseGrant,
  HOST_COMPUTER_USE_GRANT_PATH,
} from "@t3tools/contracts/hostComputerUse";
import { EventId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

const FRAME = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

const desktopSocket = Effect.acquireRelease(
  Effect.promise(async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cu-test-"));
    const socketPath = NodePath.join(directory, "agent.sock");
    /** Connections to drop unanswered, and whether actions hang, as when the desktop is busy. */
    const faults = { drop: 0, hang: false, lockOnLook: false, refuseKey: false };
    const frameHeaders: Record<string, string> = {};
    const hung = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    const requests: Array<{
      method: string | undefined;
      path: string | undefined;
      auth: string | undefined;
      window: string | undefined;
      body: string;
    }> = [];
    const server = NodeHttp.createServer(async (request, response) => {
      if (request.method === "DELETE" && faults.drop > 0) {
        faults.drop -= 1;
        dropped.resolve();
        request.socket.destroy();
        return;
      }
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({
        method: request.method,
        path: request.url,
        auth: request.headers.authorization,
        window: request.headers["x-window-id"]?.toString(),
        body,
      });
      if (request.method === "DELETE") ended.resolve();
      if (request.url === "/act" && faults.hang) {
        hung.resolve();
        return;
      }
      if (request.url === "/preview") {
        response.writeHead(200, { "X-Image-Width": 800, "X-Image-Height": 400, ...frameHeaders });
        response.end(FRAME);
      } else if (request.url === "/controls") {
        if (faults.lockOnLook) {
          response.writeHead(409);
          response.end("The Mac's screen is locked.");
          return;
        }
        response.end('abcde-1 button "Save" at 40,20');
      } else if (request.url === "/act") {
        const { kind } = JSON.parse(body);
        if (kind === "key" && faults.refuseKey) {
          response.writeHead(409);
          response.end("The approved window is no longer in front.");
          return;
        }
        response.end(JSON.stringify({ outcome: kind === "press" ? "pressed" : "in-front" }));
      } else {
        response.writeHead(204);
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return { directory, socketPath, requests, faults, frameHeaders, hung, dropped, ended, server };
  }),
  ({ directory, server }) =>
    Effect.promise(async () => {
      server.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }),
);

const SECRET = "desktop-secret";

const NOTES = { id: "w-notes", name: "TextEdit", bundleId: "com.apple.TextEdit", title: "Notes" };
const MAIL = { id: "w-mail", name: "Mail", bundleId: "com.apple.mail", title: "Inbox" };

const writeGrant = (
  threadId: string,
  socketPath: string,
  edit = (text: string) => text,
  targets: HostComputerUseGrant["targets"] = [NOTES],
) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = NodePath.join(stateDir, HOST_COMPUTER_USE_GRANT_PATH);
    const { text, token } = yield* sealHostComputerUseGrant(SECRET, {
      shareId: `share-${threadId}`,
      threadId,
      socketPath,
      targets,
    });
    assert.notInclude(text, token);
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      // Match the desktop grant replacement so the watcher never observes a partial write.
      await NodeFSP.writeFile(path + ".staged", edit(text));
      await NodeFSP.rename(path + ".staged", path);
    });
    return token;
  });

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const GUEST_SHARE = {
  id: GuestShareId.make("guest-share"),
  host: "guest.example.test",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2999-01-01T00:00:00.000Z",
  guestName: null,
  messages: [],
};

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

it.live("withholds a buffered preview when the Mac locks while reading controls", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const granted = ThreadId.make("thread-granted");
    yield* writeGrant(granted, socket.socketPath);
    yield* createThread(granted);
    const computer = yield* HostComputerUse.HostComputerUse;
    yield* computer.screenshot(granted);
    socket.faults.lockOnLook = true;
    const refused = yield* computer.screenshot(granted).pipe(Effect.flip);
    assert.include(refused.message, "screen is locked");
    const click = yield* computer
      .act(granted, { window: "w-notes", kind: "click", x: 1, y: 1 })
      .pipe(Effect.flip);
    assert.include(click.message, "computer_screenshot for this window first");
    const pressed = yield* computer
      .act(granted, { window: "w-notes", kind: "key", key: "tab" })
      .pipe(Effect.flip);
    assert.include(pressed.message, "key was done");
    assert.include(pressed.message, "screen is locked");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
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
      .act(granted, { window: "w-notes", kind: "click", x: 10, y: 10 })
      .pipe(Effect.flip);
    assert.include(beforeLooking.message, "computer_screenshot for this window first");

    const frame = yield* computer.screenshot(granted);
    assert.deepStrictEqual(frame.screenshot, {
      mimeType: "image/jpeg",
      data: FRAME.toString("base64"),
      width: 800,
      height: 400,
    });

    const clicked = yield* computer.act(granted, {
      window: "w-notes",
      kind: "click",
      x: 200,
      y: 300,
    });
    assert.include(clicked.action, "in front");
    const click = socket.requests.find((request) => request.path === "/act");
    assert.strictEqual(click?.auth, `Bearer ${token}`);
    assert.deepStrictEqual(JSON.parse(click!.body), { kind: "click", x: 0.25, y: 0.75 });

    const [, element] = /^(\S+) button/.exec(frame.controls ?? "") ?? [];
    const pressed = yield* computer.act(granted, {
      window: "w-notes",
      kind: "press",
      element: element!,
    });
    assert.include(pressed.action, "background");
    assert.deepStrictEqual(
      JSON.parse(socket.requests.findLast(({ path }) => path === "/act")!.body),
      {
        kind: "press",
        element: "abcde-1",
      },
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("uses zoomed image pixels for every point of a drag, then returns to the full window", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* writeGrant(thread, socket.socketPath);
    yield* createThread(thread);
    const computer = yield* HostComputerUse.HostComputerUse;
    yield* computer.screenshot(thread);
    yield* computer.screenshot(thread, { zoom: [200, 100, 400, 200] });
    const zoom = socket.requests.find((req) => req.method === "POST" && req.path === "/preview");
    assert.deepStrictEqual(JSON.parse(zoom!.body), { x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
    const drag = { kind: "drag", x: 0, y: 0, modifiers: ["shift"], durationMs: 600 } as const;
    yield* computer
      .act(thread, {
        window: "w-notes",
        ...drag,
        points: [
          [400, 200],
          [800, 0],
        ],
      })
      .pipe(Effect.flip);
    assert.isFalse(socket.requests.some((req) => req.path === "/act"));
    yield* computer.act(thread, {
      window: "w-notes",
      ...drag,
      points: [
        [400, 200],
        [600, 300],
      ],
    });
    yield* computer.act(thread, { window: "w-notes", kind: "click", button: "right", x: 0, y: 0 });
    assert.deepStrictEqual(
      socket.requests.filter((req) => req.path === "/act").map((req) => JSON.parse(req.body)),
      [
        {
          ...drag,
          x: 0.25,
          y: 0.25,
          points: [
            [0.5, 0.5],
            [0.625, 0.625],
          ],
        },
        { kind: "click", button: "right", x: 0, y: 0 },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("checks the entire sequence before acting and stops on the first desktop refusal", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* writeGrant(thread, socket.socketPath);
    yield* createThread(thread);
    const computer = yield* HostComputerUse.HostComputerUse;
    socket.frameHeaders["X-Window-Width"] = "1600";
    socket.frameHeaders["X-Window-Height"] = "800";
    socket.frameHeaders["X-Window-In-Front"] = "true";
    const frame = yield* computer.screenshot(thread, { query: "sAVe", waitMs: 5000 });
    assert.isTrue(frame.window.inFront);
    assert.include(frame.controls, "Save");
    assert.strictEqual(socket.requests.filter((r) => r.path === "/preview").length, 1);
    const click = { kind: "click", x: 400, y: 100 } as const;
    const key = { kind: "key", key: "tab" } as const;
    const acts = () =>
      socket.requests.filter((r) => r.path === "/act").map((r) => JSON.parse(r.body));
    yield* computer
      .act(thread, { window: "w-notes", kind: "frame", frame: [0.5, 0, 0.7, 1] })
      .pipe(Effect.flip);
    yield* computer
      .act(thread, {
        window: "w-notes",
        kind: "steps",
        steps: [click, { kind: "key", key: "invalid" }],
      })
      .pipe(Effect.flip);
    assert.deepStrictEqual(acts(), []);
    socket.faults.refuseKey = true;
    const refused = yield* computer
      .act(thread, { window: "w-notes", kind: "steps", steps: [click, key, click] })
      .pipe(Effect.flip);
    assert.include(refused.message, "step 2 of 3");
    assert.include(refused.message, "no longer in front");
    assert.deepStrictEqual(acts(), [
      { kind: "click", x: 0.5, y: 0.25, sourceSize: [1600, 800] },
      key,
    ]);
    yield* computer.act(thread, { window: "w-notes", ...click }).pipe(Effect.flip);
    assert.lengthOf(acts(), 2);
    socket.faults.refuseKey = false;
    const done = yield* computer.act(thread, {
      window: "w-notes",
      kind: "steps",
      steps: [key, key],
    });
    assert.include(done.action, "2 steps");
    assert.strictEqual(socket.requests.filter((r) => r.path === "/preview").length, 2);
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
        guestShare: GUEST_SHARE,
      },
      linked: { linkOrigin: { sessionId: "link", label: "Laptop", access: "approval-required" } },
    };
    for (const [id, thread] of Object.entries(cases)) {
      yield* createThread(ThreadId.make(id), thread);
      const token = yield* writeGrant(id, socket.socketPath);
      yield* computer
        .act(ThreadId.make(id), { window: "w-notes", kind: "key", key: "a" })
        .pipe(Effect.flip);
      assert.deepStrictEqual(socket.requests.splice(0), [
        {
          method: "DELETE",
          path: "/share",
          auth: `Bearer ${token}`,
          window: undefined,
          body: "",
        },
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
      .act(thread, { window: "w-notes", kind: "type", text: "long" })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => socket.hung.promise);
    const overlapping = yield* computer.screenshot(thread).pipe(Effect.flip);
    assert.include(overlapping.message, "Wait for the current");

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

it.live("a client that disconnects after Stop still ends the share", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* writeGrant(thread, socket.socketPath);
    const computer = yield* HostComputerUse.HostComputerUse;
    socket.faults.drop = 1;
    const stop = yield* computer.revoke(thread).pipe(Effect.forkChild);
    yield* Effect.promise(() => socket.dropped.promise);
    yield* Fiber.interrupt(stop);
    yield* Effect.promise(() => socket.ended.promise);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live(
  "a thread that opened to a guest while the user was asked loses its new share at once",
  () =>
    Effect.gen(function* () {
      const socket = yield* desktopSocket;
      const computer = yield* HostComputerUse.HostComputerUse;
      const seen = yield* Queue.unbounded<ComputerUseShare | null>();
      yield* computer.shares.pipe(
        Stream.runForEach((share) => Queue.offer(seen, share)),
        Effect.forkScoped,
      );
      yield* computer.endRefusedShares.pipe(Effect.forkScoped);
      assert.isNull(yield* Queue.take(seen));

      // Their message is still on its way. It creates the one and reopens the other.
      const now = yield* DateTime.now;
      yield* createThread(ThreadId.make("settled"), { settledOverride: "settled", settledAt: now });
      for (const id of ["not-created-yet", "settled"]) {
        yield* writeGrant(id, socket.socketPath);
        assert.strictEqual((yield* Queue.take(seen))?.threadId, id);
      }
      yield* createThread(ThreadId.make("guest"), { guestShare: GUEST_SHARE });
      const token = yield* writeGrant("guest", socket.socketPath);
      yield* Effect.promise(() => socket.ended.promise);
      assert.deepStrictEqual(
        socket.requests.map(({ method, auth }) => ({ method, auth })),
        [{ method: "DELETE", auth: `Bearer ${token}` }],
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("every client sees a share start and end, and can end it", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    const computer = yield* HostComputerUse.HostComputerUse;
    const seen = yield* Queue.unbounded<ComputerUseShare | null>();
    yield* computer.shares.pipe(
      Stream.runForEach((share) => Queue.offer(seen, share)),
      Effect.forkScoped,
    );
    assert.isNull(yield* Queue.take(seen));

    yield* writeGrant(thread, socket.socketPath);
    assert.deepStrictEqual(yield* Queue.take(seen), {
      shareId: "share-thread-granted",
      threadId: thread,
      windows: [{ id: "w-notes", app: "TextEdit", title: "Notes" }],
    });

    yield* computer.revoke(ThreadId.make("thread-other"));
    assert.lengthOf(socket.requests, 0);
    // The grant stays on disk, as it does when the desktop app crashed.
    yield* computer.revoke(thread);
    assert.isNull(yield* Queue.take(seen));
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("keeps each window's coordinates, calls and stops apart", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* createThread(thread);
    const computer = yield* HostComputerUse.HostComputerUse;
    const seen = yield* Queue.unbounded<ComputerUseShare | null>();
    yield* computer.shares.pipe(
      Stream.runForEach((share) => Queue.offer(seen, share)),
      Effect.forkScoped,
    );
    assert.isNull(yield* Queue.take(seen));
    const share = (...targets: HostComputerUseGrant["targets"]) =>
      writeGrant(thread, socket.socketPath, undefined, targets);
    const token = yield* share(NOTES);
    assert.lengthOf((yield* Queue.take(seen))!.windows, 1);
    yield* computer.screenshot(thread);
    // The bearer outlives a change to the list, and clients hear of the change.
    assert.strictEqual(yield* share(NOTES, MAIL), token);
    assert.lengthOf((yield* Queue.take(seen))!.windows, 2);

    const unnamed = yield* computer.screenshot(thread).pipe(Effect.flip);
    assert.include(unnamed.message, "w-notes");
    assert.include(unnamed.message, "Inbox");
    const click = { kind: "click", x: 200, y: 100 } as const;
    // Only the first window has a screenshot these pixels could belong to.
    const blind = yield* computer.act(thread, { window: "w-mail", ...click }).pipe(Effect.flip);
    assert.include(blind.message, "computer_screenshot for this window first");
    const unknown = yield* computer.act(thread, { window: "Mail", ...click }).pipe(Effect.flip);
    assert.include(unknown.message, "nothing was done");
    assert.isFalse(socket.requests.some(({ path }) => path === "/act"));

    const [mail, notes] = yield* Effect.all(
      [
        computer.screenshot(thread, { window: "w-mail" }),
        computer.screenshot(thread, { window: "w-notes" }),
      ],
      { concurrency: "unbounded" },
    );
    assert.strictEqual(mail.window.id, "w-mail");
    assert.deepStrictEqual(notes.otherWindows, [{ id: "w-mail", app: "Mail", title: "Inbox" }]);
    yield* computer.act(thread, { window: "w-mail", ...click });
    assert.strictEqual(socket.requests.findLast(({ path }) => path === "/act")?.window, "w-mail");

    // Stopping one window cuts its call and leaves the other's coordinates alone.
    socket.faults.hang = true;
    const call = yield* computer
      .act(thread, { window: "w-mail", kind: "type", text: "long" })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => socket.hung.promise);
    yield* computer.revoke(thread, "w-mail");
    assert.include((yield* Fiber.join(call)).message, "stopped sharing this window");
    assert.deepInclude(socket.requests.at(-1), { method: "DELETE", window: "w-mail" });
    socket.faults.hang = false;
    yield* share(NOTES);
    const stopped = yield* computer.act(thread, { window: "w-mail", ...click }).pipe(Effect.flip);
    assert.include(stopped.message, "nothing was done");
    yield* computer.act(thread, { window: "w-notes", ...click });
    // Its screenshot went with it, even if the same id were listed again.
    yield* share(NOTES, MAIL);
    yield* computer.act(thread, { window: "w-mail", ...click }).pipe(Effect.flip);
    assert.strictEqual(socket.requests.findLast(({ path }) => path === "/act")?.window, "w-notes");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.live("works with an older desktop app, whose one window has no id", () =>
  Effect.gen(function* () {
    const socket = yield* desktopSocket;
    const thread = ThreadId.make("thread-granted");
    yield* createThread(thread);
    const { id: _, ...unnamed } = NOTES;
    yield* writeGrant(thread, socket.socketPath, undefined, [unnamed]);
    const computer = yield* HostComputerUse.HostComputerUse;
    const { window } = yield* computer.screenshot(thread);
    yield* computer.act(thread, { window: window.id, kind: "click", x: 1, y: 1 });
    assert.isTrue(socket.requests.every((request) => request.window === undefined));
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);
