// oxlint-disable effecttsgo/node-builtin-import -- the desktop app serves each computer use session on a Unix socket.
import * as NodeHttp from "node:http";

import { openHostComputerUseGrant } from "@t3tools/shared/hostComputerUseGrant";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import {
  ComputerToolError,
  HOST_COMPUTER_USE_GRANT_PATH,
  type ComputerToolActInput,
  type ComputerToolResult,
  HostComputerUseAction,
  HostComputerUseKey,
  type HostComputerUseGrant,
} from "@t3tools/contracts/hostComputerUse";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";

export class HostComputerUse extends Context.Service<
  HostComputerUse,
  {
    readonly screenshot: (
      threadId: ThreadId,
    ) => Effect.Effect<ComputerToolResult, ComputerToolError>;
    /** Acts, lets the window settle, and returns a fresh screenshot so the agent can verify. */
    readonly act: (
      threadId: ThreadId,
      input: ComputerToolActInput,
    ) => Effect.Effect<ComputerToolResult, ComputerToolError>;
    /** Ends the current share, or only `threadId`'s. The desktop drops its bearer at once. */
    readonly revoke: (threadId?: ThreadId) => Effect.Effect<void>;
  }
>()("t3/computerUse/HostComputerUse") {}

const isKey = Schema.is(HostComputerUseKey);
const encodeAction = Schema.encodeEffect(Schema.fromJsonString(HostComputerUseAction));
const SETTLE = "300 millis";
const REVOKE_RETRY = "250 millis";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const notShared = new ComputerToolError({
  reason:
    "No computer use session is shared with this thread. Ask the user to start one in Settings → Computer use on their Mac and choose Share with agent for this thread.",
});
const ended = new ComputerToolError({
  reason:
    "The computer use session has ended. Ask the user to start a new one in Settings → Computer use and share it with this thread.",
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
  method: "GET" | "POST" | "DELETE",
  path: "/preview" | "/act" | "/share",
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

const toNativeAction = (
  input: ComputerToolActInput,
  size: { readonly width: number; readonly height: number } | null,
): Effect.Effect<HostComputerUseAction, ComputerToolError> => {
  switch (input.kind) {
    case "type":
    case "paste":
      return input.text === undefined
        ? invalid(`${input.kind} needs text.`)
        : Effect.succeed({ kind: input.kind, text: input.text });
    case "key":
      return !isKey(input.key)
        ? invalid("key needs one of the keys its description lists.")
        : Effect.succeed({
            kind: "key",
            key: input.key,
            ...(input.modifiers === undefined ? {} : { modifiers: input.modifiers }),
          });
    case "menu":
      return input.path === undefined
        ? invalid("menu needs a path.")
        : Effect.succeed({ kind: "menu", path: input.path });
    case "click":
    case "scroll": {
      if (input.x === undefined || input.y === undefined) {
        return invalid(`${input.kind} needs x and y.`);
      }
      if (size === null) {
        return invalid(
          "Call computer_screenshot first; x and y are pixels in the latest screenshot.",
        );
      }
      if (input.x > size.width || input.y > size.height) {
        return invalid(`The point is outside the ${size.width}×${size.height} screenshot.`);
      }
      const x = input.x / size.width;
      const y = input.y / size.height;
      return Effect.succeed(
        input.kind === "click"
          ? { kind: "click", x, y }
          : { kind: "scroll", x, y, dx: input.dx ?? 0, dy: input.dy ?? 0 },
      );
    }
  }
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mac = yield* Mac.Mac;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const grantPath = path.join(config.stateDir, HOST_COMPUTER_USE_GRANT_PATH);
  // Coordinates are pixels of the latest screenshot, so remember its size for that share.
  let lastFrame: {
    readonly shareId: string;
    readonly width: number;
    readonly height: number;
  } | null = null;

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

  const expired = (grant: HostComputerUseGrant) =>
    Effect.map(DateTime.now, (now) => {
      const expiresAt = DateTime.make(grant.expiresAt);
      return Option.isNone(expiresAt) || DateTime.isLessThanOrEqualTo(expiresAt.value, now);
    });

  const running = new Map<ThreadId, Set<Deferred.Deferred<never, ComputerToolError>>>();

  /** Runs a thread's calls to the window, which ending its share interrupts. */
  const whileShared = <A>(threadId: ThreadId, call: Effect.Effect<A, ComputerToolError>) =>
    Effect.suspend(() => {
      const cut = Deferred.makeUnsafe<never, ComputerToolError>();
      const calls = running.get(threadId) ?? new Set();
      running.set(threadId, calls.add(cut));
      return Effect.raceFirst(call, Deferred.await(cut)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            calls.delete(cut);
            if (calls.size === 0 && running.get(threadId) === calls) running.delete(threadId);
          }),
        ),
      );
    });

  const revoke = Effect.fn("HostComputerUse.revoke")(function* (threadId?: ThreadId) {
    for (const [id, calls] of running) {
      if (threadId !== undefined && id !== threadId) continue;
      for (const cut of calls) yield* Deferred.fail(cut, ended);
    }
    const opened = yield* openGrant;
    if (Option.isNone(opened)) return;
    const open = opened.value;
    if (threadId !== undefined && open.grant.threadId !== threadId) return;
    // Any answer but these leaves the share in place, so ask until the desktop has dropped it.
    while (!(yield* expired(open.grant))) {
      const dropped = yield* request(open, "DELETE", "/share").pipe(
        Effect.map(({ status }) => status === 204 || status === 403),
        Effect.catchTags({ SocketFailure: ({ gone }) => Effect.succeed(gone) }),
      );
      if (dropped) return;
      yield* Effect.sleep(REVOKE_RETRY);
    }
  });

  const readGrant = Effect.fn("HostComputerUse.readGrant")(function* (threadId: ThreadId) {
    const open = yield* openGrant;
    if (Option.isNone(open) || open.value.grant.threadId !== threadId) return yield* notShared;
    const { grant } = open.value;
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
    if (yield* expired(grant)) return yield* ended;
    return open.value;
  });

  const capture = Effect.fn("HostComputerUse.capture")(function* (open: OpenGrant) {
    const { grant } = open;
    const response = yield* send(open, "GET", "/preview");
    if (response.status !== 200) return yield* failure(response);
    const width = Number(response.headers["x-image-width"]);
    const height = Number(response.headers["x-image-height"]);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return yield* new ComputerToolError({
        reason: "Update the desktop app to let agents use computer use.",
      });
    }
    lastFrame = { shareId: grant.shareId, width, height };
    return {
      window: { app: grant.target.name, title: grant.target.title },
      expiresAt: grant.expiresAt,
      screenshot: {
        mimeType: "image/jpeg" as const,
        data: response.body.toString("base64"),
        width,
        height,
      },
    };
  });

  const screenshot = Effect.fn("HostComputerUse.screenshot")(function* (threadId: ThreadId) {
    const open = yield* readGrant(threadId);
    return yield* whileShared(threadId, capture(open));
  });

  const act = Effect.fn("HostComputerUse.act")(function* (
    threadId: ThreadId,
    input: ComputerToolActInput,
  ) {
    yield* Effect.annotateCurrentSpan("computerUse.action", input.kind);
    const open = yield* readGrant(threadId);
    const frame = lastFrame?.shareId === open.grant.shareId ? lastFrame : null;
    const action = yield* toNativeAction(input, frame);
    const body = yield* encodeAction(action).pipe(
      // The cause would quote the text being typed, so only the kind is logged.
      Effect.tapError(() =>
        Effect.logWarning("encoding a computer use action failed", { kind: input.kind }),
      ),
      Effect.mapError(() => new ComputerToolError({ reason: "The action could not be sent." })),
    );
    const perform = Effect.gen(function* () {
      const response = yield* send(open, "POST", "/act", body);
      if (response.status !== 204) return yield* failure(response);
      yield* Effect.sleep(SETTLE);
      // The action already happened, so say so instead of inviting a retry.
      return yield* capture(open).pipe(
        Effect.mapError(
          (error) =>
            new ComputerToolError({
              reason: `The ${input.kind} was done, but the window could not be captured afterward: ${error.reason}`,
            }),
        ),
      );
    });
    return yield* whileShared(threadId, perform);
  });

  return HostComputerUse.of({ screenshot, act, revoke });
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
      Effect.all([computer.revoke(), follow], { concurrency: "unbounded", discard: true }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("following threads to end computer use shares failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 second")),
      ),
    );
  }),
);
