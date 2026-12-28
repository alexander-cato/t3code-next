// oxlint-disable effecttsgo/node-builtin-import -- the desktop app serves each computer use session on a Unix socket.
import * as NodeHttp from "node:http";

import { openHostComputerUseGrant } from "@t3tools/shared/hostComputerUseGrant";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import {
  type ComputerUseShare,
  ComputerToolError,
  HOST_COMPUTER_USE_GRANT_PATH,
  HOST_COMPUTER_USE_WINDOW_HEADER,
  type ComputerToolActInput,
  type ComputerToolScreenshotInput,
  HostComputerUseRegion,
  type ComputerToolResult,
  HostComputerUseAction,
  type HostComputerUseActOutcome,
  HostComputerUseActResult,
  HostComputerUseKey,
  type HostComputerUseGrant,
} from "@t3tools/contracts/hostComputerUse";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

export class HostComputerUse extends Context.Service<
  HostComputerUse,
  {
    readonly screenshot: (
      threadId: ThreadId,
      options?: ComputerToolScreenshotInput,
    ) => Effect.Effect<ComputerToolResult, ComputerToolError>;
    /** Acts, lets the window settle, and returns a fresh screenshot so the agent can verify. */
    readonly act: (
      threadId: ThreadId,
      input: ComputerToolActInput,
    ) => Effect.Effect<ComputerToolResult, ComputerToolError>;
    /**
     * Ends the current share, or only `threadId`'s. The desktop drops its bearer at once. With a
     * `windowId`, only that window leaves the share.
     */
    readonly revoke: (threadId?: ThreadId, windowId?: string) => Effect.Effect<void>;
    /** The current share, then every change to it. */
    readonly shares: Stream.Stream<ComputerUseShare | null>;
    /** Ends each new share whose thread may not have one, which can change while the user is asked. */
    readonly endRefusedShares: Effect.Effect<void>;
  }
>()("t3/computerUse/HostComputerUse") {}

const isKey = Schema.is(HostComputerUseKey);
const encodeRegion = Schema.encodeEffect(Schema.fromJsonString(HostComputerUseRegion));
const encodeAction = Schema.encodeEffect(Schema.fromJsonString(HostComputerUseAction));
const decodeActResult = Schema.decodeUnknownEffect(Schema.fromJsonString(HostComputerUseActResult));
const SETTLE = "300 millis";
const REVOKE_RETRY = "250 millis";
const WATCH_RETRY = "1 second";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const notShared = new ComputerToolError({
  reason:
    "No computer use session is shared with this thread. Ask the user to mention a window with @ in the desktop app on their Mac, or to share one with this thread in Settings → Computer use.",
});
const ended = new ComputerToolError({
  reason:
    "The computer use session has ended. An action that was under way may still have happened. Ask the user to share the window again: mention it with @ in the desktop app on their Mac, or use Settings → Computer use.",
});

const guestLinkOpen = new ComputerToolError({
  reason:
    "This thread has an open guest link, so it cannot use a shared window. Ask the user to close the guest link and share the window again.",
});

/** A guest sees the thread's screenshots, and a limited link's agent works for another machine. */
const refusal = (
  thread: Pick<
    OrchestrationV2AppThread,
    "archivedAt" | "deletedAt" | "settledOverride" | "guestShare" | "linkOrigin"
  >,
) => {
  if (thread.guestShare) return guestLinkOpen;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled"
  ) {
    return ended;
  }
  if (thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin)) return notShared;
  return null;
};

const windowStopped = new ComputerToolError({
  reason:
    "The user stopped sharing this window. An action that was under way may still have happened. Other shared windows still work.",
});

/** Changes whenever a window joins or leaves. */
const shareKey = (share: ComputerUseShare | null) =>
  share && [share.shareId, ...share.windows.map(({ id }) => id)].join(" ");

interface OpenGrant {
  readonly grant: HostComputerUseGrant;
  readonly token: string;
}

/** The session's socket did not answer. `gone` when nothing listens on it any more. */
class SocketFailure extends Schema.TaggedError<SocketFailure>()("SocketFailure", {
  gone: Schema.Boolean,
}) {}

const socketFailure = (error: NodeJS.ErrnoException) =>
  new SocketFailure({ gone: error.code === "ENOENT" || error.code === "ECONNREFUSED" });

interface SocketResponse {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Buffer;
}

const request = (
  { grant, token }: OpenGrant,
  windowId: string | undefined,
  method: "GET" | "POST" | "DELETE",
  path: "/preview" | "/controls" | "/act" | "/share",
  body?: string,
) =>
  Effect.callback<SocketResponse, SocketFailure>((resume) => {
    const pending = NodeHttp.request(
      {
        socketPath: grant.socketPath,
        path,
        method,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          authorization: "Bearer " + token,
          ...(windowId === undefined ? {} : { [HOST_COMPUTER_USE_WINDOW_HEADER]: windowId }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.once("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks),
            }),
          ),
        );
        response.once("error", (error) => resume(Effect.fail(socketFailure(error))));
      },
    );
    pending.once("timeout", () => pending.destroy());
    pending.once("error", (error) => resume(Effect.fail(socketFailure(error))));
    pending.end(body);
    return Effect.sync(() => pending.destroy());
  });

/** A thread's call. Whatever cut it off, only a new share can continue. */
const send = (...input: Parameters<typeof request>) =>
  request(...input).pipe(Effect.catchTags({ SocketFailure: () => Effect.fail(ended) }));

const failure = (response: SocketResponse) => {
  if (response.status === 403) return ended;
  const text = response.body.toString("utf8").trim().slice(0, 512);
  if (/session has ended|no longer shared/i.test(text)) return ended;
  return new ComputerToolError({ reason: text || "The computer use action failed." });
};

const invalid = (reason: string) => Effect.fail(new ComputerToolError({ reason }));

type SharedWindow = HostComputerUseGrant["targets"][number];

/** An older desktop app shares one window without an id, so the share's own id stands for it. */
const idOf = (grant: HostComputerUseGrant, window: SharedWindow) => window.id ?? grant.shareId;
const windowIds = ({ grant }: OpenGrant) => grant.targets.map((window) => idOf(grant, window));

const describeWindow = (grant: HostComputerUseGrant, window: SharedWindow) => ({
  id: idOf(grant, window),
  app: window.name,
  title: window.title,
});

const listWindows = ({ grant }: OpenGrant) =>
  JSON.stringify(grant.targets.map((window) => describeWindow(grant, window)));

/** The window a call names. It never falls back to another one. */
const findWindow = (open: OpenGrant, named: string | undefined) => {
  const { targets } = open.grant;
  if (named === undefined) {
    return targets.length === 1
      ? Effect.succeed(targets[0])
      : invalid(
          `Several windows are shared. Call again with window set to an id: ${listWindows(open)}`,
        );
  }
  const window = targets.find((target) => idOf(open.grant, target) === named);
  return window
    ? Effect.succeed(window)
    : invalid(
        `Window ${JSON.stringify(named.slice(0, 80))} is not shared with this thread, so nothing was done. Shared now: ${listWindows(open)}`,
      );
};

interface Frame {
  readonly width: number;
  readonly height: number;
  readonly region: HostComputerUseRegion;
  readonly windowSize?: readonly [number, number];
}

const matchingControls = (controls: string, query: string) =>
  controls
    .split("\n")
    .filter(
      (line) =>
        /^(?:[a-z0-9]{5}-\d+|-) /.test(line) &&
        line
          .slice(line.indexOf(" ") + 1)
          .toLowerCase()
          .includes(query),
    )
    .join("\n");

const isRegion = Schema.is(HostComputerUseRegion);
const wholeWindow = { x: 0, y: 0, width: 1, height: 1 };
const inFrame = (frame: Frame, x: number, y: number) =>
  x >= 0 && y >= 0 && x < frame.width && y < frame.height;

const position = (frame: Frame, x: number, y: number) =>
  [
    frame.region.x + (x / frame.width) * frame.region.width,
    frame.region.y + (y / frame.height) * frame.region.height,
  ] as const;

const toNativeAction = (
  input: Omit<ComputerToolActInput, "window">,
  size: Frame | null,
): Effect.Effect<HostComputerUseAction, ComputerToolError> => {
  const modifiers = input.modifiers === undefined ? {} : { modifiers: input.modifiers };
  const hold = input.durationMs === undefined ? {} : { durationMs: input.durationMs };
  const button = input.button === undefined ? {} : { button: input.button };
  switch (input.kind) {
    case "focus":
      return Effect.succeed({ kind: "focus" });
    case "steps":
      return invalid("Provide 1–8 foreground steps.");
    case "frame": {
      if (!input.frame)
        return invalid("frame needs [x,y,width,height] as fractions of the display.");
      const [x, y, width, height] = input.frame;
      const frame = { x, y, width, height };
      return isRegion(frame)
        ? Effect.succeed({ kind: "frame", frame })
        : invalid("The frame must fit inside the display’s usable area.");
    }
    case "adjust":
      return input.element === undefined || input.value === undefined
        ? invalid("adjust needs a slider element and a value in its listed range.")
        : Effect.succeed({ kind: "adjust", element: input.element, value: input.value });
    case "type":
    case "paste":
      return input.text === undefined || input.text === ""
        ? invalid(`${input.kind} needs text.`)
        : Effect.succeed({ kind: input.kind, text: input.text });
    case "key":
      return !isKey(input.key)
        ? invalid("key needs one of the keys its description lists.")
        : Effect.succeed({
            kind: "key",
            key: input.key,
            ...modifiers,
            ...hold,
          });
    case "menu":
      return input.path === undefined
        ? invalid("menu needs a path.")
        : Effect.succeed({ kind: "menu", path: input.path });
    case "press":
    case "submit":
      return input.element === undefined
        ? invalid(`${input.kind} needs an element from the latest controls.`)
        : Effect.succeed({ kind: input.kind, element: input.element });
    case "set":
      return input.element === undefined || input.text === undefined
        ? invalid("set needs an element from the latest controls, and text.")
        : Effect.succeed({ kind: "set", element: input.element, text: input.text });
    case "click":
    case "move":
    case "drag":
    case "scroll": {
      if (input.x === undefined || input.y === undefined) {
        return invalid(
          input.kind === "drag"
            ? "drag needs x and y for its start, then points for where it goes."
            : `${input.kind} needs x and y.`,
        );
      }
      if (size === null) {
        return invalid(
          "Call computer_screenshot for this window first; x and y are pixels in its latest screenshot.",
        );
      }
      const outside = () =>
        invalid(`The point is outside the ${size.width}×${size.height} screenshot.`);
      if (!inFrame(size, input.x, input.y)) return outside();
      const [x, y] = position(size, input.x, input.y);
      const start = {
        x,
        y,
        ...modifiers,
        ...(size.windowSize ? { sourceSize: size.windowSize } : {}),
      };
      switch (input.kind) {
        case "click":
          if ((input.count ?? 1) > 1 && input.durationMs !== undefined) {
            return invalid("Only a single click can be held.");
          }
          return Effect.succeed({
            kind: "click",
            ...start,
            ...button,
            ...hold,
            ...(input.count === undefined ? {} : { count: input.count }),
          });
        case "move":
          return Effect.succeed({ kind: "move", ...start });
        case "drag":
          if (!input.points?.length) return invalid("drag needs points after x,y.");
          if (!input.points.every(([px, py]) => inFrame(size, px, py))) return outside();
          return Effect.succeed({
            kind: "drag",
            ...start,
            ...button,
            ...hold,
            points: input.points.map(([px, py]) => position(size, px, py)),
          });
        case "scroll":
          return Effect.succeed({ kind: "scroll", ...start, dx: input.dx ?? 0, dy: input.dy ?? 0 });
      }
    }
  }
};

const OUTCOMES: Record<HostComputerUseActOutcome, string> = {
  "in-front": "Sent to the window in front.",
  adjusted: "Adjusted the slider in the background.",
  "adjust-reads-differently":
    "The slider now reads differently. Check the new value before doing anything else.",
  pressed: "Pressed in the background, without bringing the window forward.",
  set: "Set the field's text in the background. Nothing was submitted.",
  "set-not-confirmed":
    "Set, not confirmed: the field's text was replaced in the background, but the app may not have noticed it yet. Nothing was submitted.",
  submitted: "Submitted the field in the background, like pressing Return in it.",
  "set-reads-differently":
    "Set the field's text in the background, but the field now reads differently. Check it.",
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mac = yield* Mac.Mac;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const scope = yield* Effect.scope;
  const grantPath = path.join(config.stateDir, HOST_COMPUTER_USE_GRANT_PATH);
  // Coordinates are pixels of a window's latest screenshot, so remember its size under the
  // window's id. An id belongs to one share only.
  const frames = new Map<string, Frame>();
  const forgetFrames = (keep: ReadonlyArray<string>) => {
    for (const id of frames.keys()) if (!keep.includes(id)) frames.delete(id);
  };

  const openGrant = Effect.gen(function* () {
    // Only a server the desktop app launched has the secret; no other can use a share.
    const secret = config.desktopBootstrapSecret;
    if (secret === undefined) return Option.none<OpenGrant>();
    const text = yield* fileSystem.readFileString(grantPath).pipe(Effect.option);
    if (Option.isNone(text)) return Option.none<OpenGrant>();
    return yield* openHostComputerUseGrant(secret, text.value).pipe(
      Effect.provideService(Mac.Mac, mac),
    );
  });

  const changed = yield* PubSub.sliding<void>(1);
  // Its grant can still be on disk, for good if the desktop app crashed.
  let endedShareId: string | null = null;

  const currentShare = openGrant.pipe(
    Effect.map((opened): ComputerUseShare | null => {
      if (Option.isNone(opened) || opened.value.grant.shareId === endedShareId) return null;
      const { shareId, threadId, targets } = opened.value.grant;
      const [first, ...rest] = targets;
      const window = ({ id, name, title }: typeof first) => ({
        ...(id === undefined ? {} : { id }),
        app: name,
        title,
      });
      return {
        shareId,
        threadId: ThreadId.make(threadId),
        windows: [window(first), ...rest.map(window)],
      };
    }),
  );

  const directory = path.dirname(grantPath);
  const grantChanges = Stream.unwrap(
    fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
      // Reading again once the watch is on catches a change made while it was starting.
      Effect.as(
        fileSystem.watch(directory, {
          onReady: () => PubSub.publishUnsafe(changed, undefined),
        }),
      ),
    ),
  ).pipe(
    Stream.as(undefined),
    Stream.ignoreCause({ log: true }),
    Stream.repeat(Schedule.spaced(WATCH_RETRY)),
  );

  const shares =
    config.desktopBootstrapSecret === undefined
      ? Stream.concat(Stream.make(null), Stream.never)
      : Stream.unwrap(
          Effect.map(PubSub.subscribe(changed), (subscription) =>
            Stream.mergeAll(
              [Stream.make(undefined), Stream.fromSubscription(subscription), grantChanges],
              {
                concurrency: "unbounded",
              },
            ),
          ),
        ).pipe(
          Stream.scoped,
          Stream.mapEffect(() => currentShare),
          Stream.changesWith((previous, next) => shareKey(previous) === shareKey(next)),
        );

  /** Calls under way, by the id of their window. */
  const running = new Map<
    string,
    { readonly threadId: ThreadId; readonly cut: Deferred.Deferred<never, ComputerToolError> }
  >();
  // The desktop runs one operation at a time anyway, and refuses more than a few at once.
  const turns = yield* Semaphore.make(1);

  /** Runs a thread's call to a window, which ending the share or the window's part interrupts. */
  const whileShared = <A>(
    threadId: ThreadId,
    windowId: string,
    call: Effect.Effect<A, ComputerToolError>,
  ) =>
    Effect.suspend(() => {
      // An action and the picture it returns must agree on one coordinate system.
      if (running.has(windowId)) {
        return invalid("Wait for the current computer use call to this window to finish.");
      }
      const cut = Deferred.makeUnsafe<never, ComputerToolError>();
      running.set(windowId, { threadId, cut });
      return Effect.raceFirst(turns.withPermits(1)(call), Deferred.await(cut)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            running.delete(windowId);
          }),
        ),
      );
    });

  const endShare = Effect.fn("HostComputerUse.endShare")(function* (
    threadId?: ThreadId,
    windowId?: string,
  ) {
    for (const [id, call] of running) {
      if (threadId !== undefined && call.threadId !== threadId) continue;
      if (windowId !== undefined && id !== windowId) continue;
      yield* Deferred.fail(call.cut, windowId === undefined ? ended : windowStopped);
    }
    const opened = yield* openGrant;
    if (Option.isNone(opened)) return;
    const open = opened.value;
    if (threadId !== undefined && open.grant.threadId !== threadId) return;
    if (windowId !== undefined && !open.grant.targets.some(({ id }) => id === windowId)) return;
    // Any answer but these leaves the share in place, so ask until the desktop has dropped it.
    while (true) {
      const answer = yield* request(open, windowId, "DELETE", "/share").pipe(
        Effect.map(({ status }) =>
          status === 403 ? "share-gone" : status === 204 ? "dropped" : null,
        ),
        Effect.catchTags({
          SocketFailure: ({ gone }) => Effect.succeed(gone ? "share-gone" : null),
        }),
      );
      if (answer !== null) {
        if (windowId === undefined || answer === "share-gone") {
          endedShareId = open.grant.shareId;
          frames.clear();
        } else {
          frames.delete(windowId);
        }
        yield* PubSub.publish(changed, undefined);
        return;
      }
      yield* Effect.sleep(REVOKE_RETRY);
    }
  });

  // Runs on past its caller, so a client that disconnects after Stop still ends the share.
  const revoke = Effect.fn("HostComputerUse.revoke")((threadId?: ThreadId, windowId?: string) =>
    endShare(threadId, windowId).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
  );

  const endRefusedShares = shares.pipe(
    Stream.runForEach((share) =>
      Effect.gen(function* () {
        if (share === null) return;
        const thread = yield* projections.findThread(share.threadId).pipe(Effect.orDie);
        // The share comes before its message, which creates a new thread or reopens a settled one.
        if (thread === null || refusal({ ...thread, settledOverride: null }) === null) return;
        yield* revoke(share.threadId);
      }),
    ),
  );

  const readGrant = Effect.fn("HostComputerUse.readGrant")(function* (threadId: ThreadId) {
    const open = yield* openGrant;
    if (Option.isNone(open) || open.value.grant.threadId !== threadId) return yield* notShared;
    const thread = yield* projections.findThread(threadId).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("checking a computer use thread failed", { threadId, cause }),
      ),
      Effect.mapError(
        () => new ComputerToolError({ reason: "This thread could not be checked. Try again." }),
      ),
    );
    const refused = thread === null ? ended : refusal(thread);
    if (refused !== null) {
      yield* revoke(threadId);
      return yield* refused;
    }
    forgetFrames(windowIds(open.value));
    return open.value;
  });

  const capture = Effect.fn("HostComputerUse.capture")(function* (
    open: OpenGrant,
    window: SharedWindow,
    region?: HostComputerUseRegion,
    query?: string,
  ) {
    const { grant } = open;
    const windowId = idOf(grant, window);
    frames.delete(windowId);
    const response = region
      ? yield* encodeRegion(region).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("encoding a window region failed", { cause }),
          ),
          Effect.mapError(() => new ComputerToolError({ reason: "Invalid zoom region." })),
          Effect.flatMap((body) => send(open, window.id, "POST", "/preview", body)),
        )
      : yield* send(open, window.id, "GET", "/preview");
    if (response.status !== 200) return yield* failure(response);
    const width = Number(response.headers["x-image-width"]);
    const height = Number(response.headers["x-image-height"]);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return yield* new ComputerToolError({
        reason: "Update the desktop app to let agents use computer use.",
      });
    }
    const listed = yield* send(open, window.id, "GET", "/controls");
    // Older desktops have no controls endpoint. Any other refusal also withholds the preview.
    if (listed.status !== 200 && listed.status !== 404) return yield* failure(listed);
    const fullWidth = Number(response.headers["x-window-width"]);
    const fullHeight = Number(response.headers["x-window-height"]);
    const inFront = response.headers["x-window-in-front"];
    frames.set(windowId, {
      width,
      height,
      region: region ?? wholeWindow,
      ...(Number.isFinite(fullWidth) &&
      fullWidth > 0 &&
      Number.isFinite(fullHeight) &&
      fullHeight > 0
        ? { windowSize: [fullWidth, fullHeight] as const }
        : {}),
    });
    const others = grant.targets.filter((other) => other !== window);
    const controls = listed.body.toString("utf8");
    return {
      ...(region
        ? {
            controls:
              "Zoomed view. Use pixels in this image. Take a full screenshot for control IDs.",
          }
        : listed.status === 200
          ? {
              controls: query
                ? matchingControls(controls, query) || "No matching controls."
                : controls,
            }
          : {}),
      window: {
        ...describeWindow(grant, window),
        ...(inFront === undefined ? {} : { inFront: inFront === "true" }),
      },
      ...(others.length === 0
        ? {}
        : { otherWindows: others.map((other) => describeWindow(grant, other)) }),
      screenshot: {
        mimeType: "image/jpeg" as const,
        data: response.body.toString("base64"),
        width,
        height,
      },
    };
  });

  const screenshot = Effect.fn("HostComputerUse.screenshot")(function* (
    threadId: ThreadId,
    options: ComputerToolScreenshotInput = {},
  ) {
    const open = yield* readGrant(threadId);
    const window = yield* findWindow(open, options.window);
    const windowId = idOf(open.grant, window);
    const { zoom, waitMs } = options;
    const query = options.query?.trim().toLowerCase();
    if (query && zoom) return yield* invalid("Query controls in a full screenshot, without zoom.");
    const look = Effect.gen(function* () {
      if (waitMs && query) {
        // Wait on the bounded native list, not a stream of images. The final capture issues fresh ids.
        frames.delete(windowId);
        const until = (yield* Clock.currentTimeMillis) + waitMs;
        while (true) {
          const listed = yield* send(open, window.id, "GET", "/controls");
          if (listed.status === 404) break;
          if (listed.status !== 200) return yield* failure(listed);
          const left = until - (yield* Clock.currentTimeMillis);
          if (left <= 0 || matchingControls(listed.body.toString("utf8"), query)) break;
          yield* Effect.sleep(Math.min(350, left));
          if ((yield* Clock.currentTimeMillis) >= until) break;
        }
      } else if (waitMs) yield* Effect.sleep(waitMs);
      if (!zoom) return yield* capture(open, window, undefined, query);
      const frame = frames.get(windowId);
      if (!frame) return yield* invalid("Take a full screenshot of this window before zooming.");
      const [left, top, width, height] = zoom;
      if (
        !inFrame(frame, left, top) ||
        width <= 0 ||
        height <= 0 ||
        left + width > frame.width ||
        top + height > frame.height
      ) {
        return yield* invalid("Zoom must fit inside this window's latest screenshot.");
      }
      const [x, y] = position(frame, left, top);
      const [right, bottom] = position(frame, left + width, top + height);
      return yield* capture(open, window, {
        x,
        y,
        width: Math.min(1, right) - x,
        height: Math.min(1, bottom) - y,
      });
    });
    return yield* whileShared(threadId, windowId, look);
  });

  const sendAction = Effect.fn("HostComputerUse.sendAction")(function* (
    open: OpenGrant,
    window: SharedWindow,
    body: string,
  ) {
    const response = yield* send(open, window.id, "POST", "/act", body);
    if (response.status !== 200) return yield* failure(response);
    const { outcome } = yield* decodeActResult(response.body.toString("utf8")).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("reading a computer use result failed", { cause }),
      ),
      Effect.mapError(
        () => new ComputerToolError({ reason: "The action was sent, but its result is unknown." }),
      ),
    );
    return OUTCOMES[outcome];
  });

  const act = Effect.fn("HostComputerUse.act")(function* (
    threadId: ThreadId,
    input: ComputerToolActInput,
  ) {
    yield* Effect.annotateCurrentSpan("computerUse.action", input.kind);
    const open = yield* readGrant(threadId);
    const window = yield* findWindow(open, input.window);
    const windowId = idOf(open.grant, window);
    const perform = Effect.gen(function* () {
      const frame = frames.get(windowId) ?? null;
      const steps = input.kind === "steps" ? input.steps : [input];
      if (!steps?.length) return yield* invalid("Provide 1–8 foreground steps.");
      if (input.kind !== "steps" && input.steps)
        return yield* invalid("Use kind steps for a list of actions.");
      // Check the whole sequence before sending anything. Every step then goes through the
      // normal desktop queue with a fresh permission, focus and window check.
      const bodies = yield* Effect.forEach(steps, (step) =>
        toNativeAction(step, frame).pipe(
          Effect.flatMap((action) =>
            encodeAction(action).pipe(
              // The cause would quote the text being typed, so only the kind is logged.
              Effect.tapError(() =>
                Effect.logWarning("encoding a computer use action failed", { kind: step.kind }),
              ),
              Effect.mapError(
                () => new ComputerToolError({ reason: "The action could not be sent." }),
              ),
            ),
          ),
        ),
      );
      frames.delete(windowId);
      let outcome = "";
      for (const [index, body] of bodies.entries()) {
        if (index > 0) {
          const next = yield* readGrant(threadId);
          if (next.grant.shareId !== open.grant.shareId) return yield* ended;
        }
        outcome = yield* sendAction(open, window, body).pipe(
          Effect.mapError((error) =>
            input.kind === "steps"
              ? new ComputerToolError({
                  reason: `Stopped at step ${index + 1} of ${bodies.length}. ${index === 0 ? "" : "Earlier steps were sent. "}Check the window before retrying. ${error.reason}`,
                })
              : error,
          ),
        );
      }
      yield* Effect.sleep(SETTLE);
      return yield* capture(open, window).pipe(
        Effect.map((result) => ({
          ...result,
          action: input.kind === "steps" ? `Sent ${bodies.length} steps in front.` : outcome,
        })),
        Effect.mapError(
          (error) =>
            new ComputerToolError({
              reason: `The ${input.kind} ${input.kind === "steps" ? "were" : "was"} done, but the window could not be captured afterward: ${error.reason}`,
            }),
        ),
      );
    });
    return yield* whileShared(threadId, windowId, perform);
  });

  return HostComputerUse.of({ screenshot, act, revoke, shares, endRefusedShares });
});

export const layer = Layer.effect(HostComputerUse, make);

/** The thread whose share this event ends, if any. */
const endsShareFor = (event: OrchestrationV2DomainEvent): ThreadId | null => {
  switch (event.type) {
    case "thread.archived":
    case "thread.deleted":
    case "thread.settled":
      return event.threadId;
    case "thread.guest-share-updated":
      return event.payload.guestShare ? event.threadId : null;
    default:
      return null;
  }
};

/** Ends a share as soon as its thread ends or opens to a guest, and whenever this server starts. */
export const layerRevocation = Layer.effectDiscard(
  Effect.gen(function* () {
    const computer = yield* HostComputerUse;
    const engine = yield* Orchestrator.OrchestratorV2;
    const follow = engine.streamDomainEvents.pipe(
      Stream.map(endsShareFor),
      Stream.filter((threadId) => threadId !== null),
      // One share that is slow to end must not hold up the next event.
      Stream.mapEffect((threadId) => computer.revoke(threadId), { concurrency: "unbounded" }),
      Stream.runDrain,
    );
    yield* forkParked(
      // Events missed while the stream was down could have ended a share, so each start ends any.
      Effect.all([computer.revoke(), follow, computer.endRefusedShares], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("following threads to end computer use shares failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 second")),
      ),
    );
  }),
);
