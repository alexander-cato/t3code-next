import {
  HostComputerUseAction,
  HostComputerUseAuditEntry,
  HostComputerUseMentionApp,
  HostComputerUseMentionId,
  HostComputerUsePreview,
  HostComputerUseSession,
  HostComputerUseShareResult,
  HostComputerUseState,
  HostComputerUseTarget,
} from "@t3tools/contracts/hostComputerUse";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as MacHostComputerUse from "../../computerUse/MacHostComputerUse.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { HOST_COMPUTER_USE_CHANNEL } from "../channels.ts";

class HostComputerUseError extends Schema.TaggedError<
  HostComputerUseError,
  { readonly brand: unique symbol }
>()("HostComputerUseError", { message: Schema.String }) {}

const ThreadId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const ThreadTitle = Schema.String.check(Schema.isMaxLength(512));
const MentionIds = Schema.Array(HostComputerUseMentionId);
const WindowId = Schema.optional(Schema.String);

const Request = Schema.Union([
  Schema.Struct({ operation: Schema.Literal("getState") }),
  Schema.Struct({ operation: Schema.Literal("setEnabled"), enabled: Schema.Boolean }),
  Schema.Struct({ operation: Schema.Literal("listTargets") }),
  Schema.Struct({ operation: Schema.Literal("start"), target: HostComputerUseTarget }),
  Schema.Struct({
    operation: Schema.Literal("act"),
    sessionId: Schema.String,
    windowId: WindowId,
    action: HostComputerUseAction,
  }),
  Schema.Struct({
    operation: Schema.Literal("preview"),
    sessionId: Schema.String,
    windowId: WindowId,
  }),
  Schema.Struct({
    operation: Schema.Literal("stopWindow"),
    sessionId: Schema.String,
    windowId: Schema.String,
  }),
  Schema.Struct({ operation: Schema.Literal("stop") }),
  Schema.Struct({ operation: Schema.Literal("audit") }),
  Schema.Struct({
    operation: Schema.Literal("agentInstructions"),
    sessionId: Schema.String,
    windowId: WindowId,
  }),
  Schema.Struct({
    operation: Schema.Literal("shareWithThread"),
    sessionId: Schema.String,
    threadId: ThreadId,
    threadTitle: ThreadTitle,
  }),
  Schema.Struct({ operation: Schema.Literal("listMentionApps") }),
  Schema.Struct({
    operation: Schema.Literal("shareMentions"),
    mentionIds: MentionIds,
    threadId: ThreadId,
    threadTitle: ThreadTitle,
  }),
  Schema.Struct({
    operation: Schema.Literals(["cancelMentions", "dropMentions"]),
    mentionIds: MentionIds,
  }),
  Schema.Struct({ operation: Schema.Literal("stopSharing"), sessionId: Schema.String }),
  Schema.Struct({
    operation: Schema.Literal("openPermissions"),
    permission: Schema.Literals(["accessibility", "screenRecording"]),
  }),
]);

const Result = Schema.Union([
  HostComputerUseState,
  Schema.Array(HostComputerUseTarget),
  Schema.Array(HostComputerUseMentionApp),
  HostComputerUseShareResult,
  Schema.NullOr(HostComputerUseSession),
  HostComputerUsePreview,
  Schema.Array(HostComputerUseAuditEntry),
  Schema.String,
  Schema.Boolean,
  Schema.Void,
]);

export const install = Effect.fn("desktop.ipc.hostComputerUse.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const service = yield* MacHostComputerUse.make();
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: HOST_COMPUTER_USE_CHANNEL,
      payload: Request,
      result: Result,
      handler: (request) =>
        Effect.tryPromise({
          try: async () => {
            switch (request.operation) {
              case "getState":
                return service.getState();
              case "setEnabled":
                return service.setEnabled(request.enabled);
              case "listTargets":
                return service.listTargets();
              case "start":
                return service.start(request.target);
              case "act":
                return service.act(request);
              case "preview":
                return service.preview(request.sessionId, request.windowId);
              case "stopWindow":
                return service.stopWindow?.(request);
              case "stop":
                return service.stop();
              case "agentInstructions":
                return (
                  (await service.agentInstructions?.(request.sessionId, request.windowId)) ?? null
                );
              case "shareWithThread":
                return (await service.shareWithThread?.(request)) ?? false;
              case "stopSharing":
                return service.stopSharing?.(request.sessionId);
              case "listMentionApps":
                return (await service.listMentionApps?.()) ?? [];
              case "shareMentions":
                return (await service.shareMentions?.(request)) ?? { status: "off" as const };
              case "cancelMentions":
                return service.cancelMentions?.(request.mentionIds);
              case "dropMentions":
                return service.dropMentions?.(request.mentionIds);
              case "audit":
                return service.audit();
              case "openPermissions":
                return service.openPermissions(request.permission);
            }
          },
          catch: (error) =>
            new HostComputerUseError({
              message: error instanceof Error ? error.message : "Host computer use failed.",
            }),
        }),
    }),
  );
});
