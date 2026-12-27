import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  RelayDeliveryKind as RelayDeliveryKindSchema,
  type RelayDeliveryResult,
} from "@t3tools/contracts/relay";

import {
  sanitizeAgentActivityAggregateState,
  sanitizeApnsNotificationPayload,
} from "./agentActivityPayloads.ts";
import {
  expiresAtForJob,
  makeApnsDeliveryJobPayload,
  signApnsDeliveryJob,
  type ApnsDeliveryJobPayload,
  type ApnsNotificationPayload,
  type SignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";
import { type RunAlertDelivery, runAlertId } from "./runAlerts.ts";
import * as RelayConfiguration from "../Config.ts";

export class ApnsDeliveryQueueSendError extends Schema.TaggedError<ApnsDeliveryQueueSendError>()(
  "ApnsDeliveryQueueSendError",
  {
    operation: Schema.Literals(["generate-job-id", "send"]),
    jobId: Schema.NullOr(Schema.String),
    kind: RelayDeliveryKindSchema,
    userId: Schema.String,
    deviceId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to enqueue APNs ${this.kind.replaceAll("_", " ")} delivery during ${this.operation} for device ${this.deviceId}.`;
  }
}

export type ApnsDeliveryQueueError = ApnsDeliveryQueueSendError;

export class ApnsDeliveryQueueSender extends Context.Service<
  ApnsDeliveryQueueSender,
  {
    readonly send: (
      body: SignedApnsDeliveryJob,
    ) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/agentActivity/ApnsDeliveryQueue/ApnsDeliveryQueueSender") {}

type StateAlertIdentity = Pick<
  ApnsNotificationPayload,
  "environmentId" | "threadId" | "blockedRunId" | "phase" | "updatedAt"
>;

export class ApnsDeliveryQueue extends Context.Service<
  ApnsDeliveryQueue,
  {
    readonly enqueueLiveActivity: (input: {
      readonly kind: ApnsDeliveryJobPayload["kind"];
      readonly userId: string;
      readonly deviceId: string;
      readonly token: string;
      readonly bundleId?: string | null;
      readonly apsEnvironment?: "sandbox" | "production" | null;
      readonly aggregate: ApnsDeliveryJobPayload["aggregate"];
      readonly alert?: ApnsDeliveryJobPayload["alert"];
      readonly runAlert?: RunAlertDelivery;
      readonly stateAlert?: ApnsDeliveryJobPayload["stateAlert"];
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryQueueError>;
    readonly enqueuePushNotification: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly token: string;
      readonly bundleId?: string | null;
      readonly apsEnvironment?: "sandbox" | "production" | null;
      readonly notification: NonNullable<ApnsDeliveryJobPayload["notification"]>;
      readonly runAlert?: RunAlertDelivery;
    }) => Effect.Effect<RelayDeliveryResult, ApnsDeliveryQueueError>;
  }
>()("t3code-relay/agentActivity/ApnsDeliveryQueue") {}

const make = Effect.gen(function* () {
  const sender = yield* ApnsDeliveryQueueSender;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const mac = yield* Mac.Mac;

  const makeJobId = (input: {
    readonly kind: ApnsDeliveryJobPayload["kind"];
    readonly userId: string;
    readonly deviceId: string;
    readonly runAlert?: RunAlertDelivery;
    readonly stateAlert?: StateAlertIdentity | undefined;
  }) => {
    const row = input.stateAlert;
    const identity = input.runAlert
      ? runAlertId(input.runAlert)
      : row?.blockedRunId
        ? JSON.stringify(["blocked", row.environmentId, row.threadId, row.blockedRunId])
        : row
          ? JSON.stringify(["state", row.environmentId, row.threadId, row.phase, row.updatedAt])
          : undefined;
    return (
      identity
        ? // The stored id holds 64 characters, which a SHA-256 in hex fills exactly.
          digest
            .digest(
              Digest.sha256,
              new TextEncoder().encode(JSON.stringify([input.userId, input.deviceId, identity])),
            )
            .pipe(Effect.map(Hex.encode))
        : random.uuidV4()
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ApnsDeliveryQueueSendError({
            operation: "generate-job-id",
            jobId: null,
            kind: input.kind,
            userId: input.userId,
            deviceId: input.deviceId,
            cause,
          }),
      ),
    );
  };

  return ApnsDeliveryQueue.of({
    enqueueLiveActivity: Effect.fn("relay.apns_delivery_queue.enqueue_live_activity")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": input.kind,
        });
        const now = yield* DateTime.now;
        const jobId = yield* makeJobId({ ...input, kind: input.kind });
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": jobId });
        const payload = makeApnsDeliveryJobPayload({
          ...input,
          aggregate:
            input.aggregate === null ? null : sanitizeAgentActivityAggregateState(input.aggregate),
          jobId,
          createdAt: DateTime.formatIso(now),
          expiresAt: expiresAtForJob(now.epochMilliseconds),
        });
        const signed = yield* signApnsDeliveryJob({
          secret: config.apnsDeliveryJobSigningSecret,
          payload,
        }).pipe(Effect.provideService(Mac.Mac, mac));
        yield* sender.send(signed).pipe(
          Effect.mapError(
            (cause) =>
              new ApnsDeliveryQueueSendError({
                operation: "send",
                jobId,
                kind: input.kind,
                userId: input.userId,
                deviceId: input.deviceId,
                cause,
              }),
          ),
        );
        return {
          deviceId: input.deviceId,
          kind: input.kind,
          ok: true,
          queued: true,
          apnsStatus: null,
          apnsReason: null,
          apnsId: null,
        };
      },
    ),
    enqueuePushNotification: Effect.fn("relay.apns_delivery_queue.enqueue_push_notification")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.mobile.device_id": input.deviceId,
          "relay.delivery.kind": "push_notification",
          "relay.environment_id": input.notification.environmentId,
          "relay.thread_id": input.notification.threadId,
        });
        const now = yield* DateTime.now;
        const jobId = yield* makeJobId({
          ...input,
          kind: "push_notification",
          stateAlert:
            input.notification.phase && input.notification.updatedAt
              ? input.notification
              : undefined,
        });
        yield* Effect.annotateCurrentSpan({ "relay.delivery.job_id": jobId });
        const payload = makeApnsDeliveryJobPayload({
          kind: "push_notification",
          userId: input.userId,
          deviceId: input.deviceId,
          token: input.token,
          bundleId: input.bundleId,
          apsEnvironment: input.apsEnvironment,
          aggregate: null,
          notification: sanitizeApnsNotificationPayload(input.notification),
          runAlert: input.runAlert,
          jobId,
          createdAt: DateTime.formatIso(now),
          expiresAt: expiresAtForJob(now.epochMilliseconds),
        });
        const signed = yield* signApnsDeliveryJob({
          secret: config.apnsDeliveryJobSigningSecret,
          payload,
        }).pipe(Effect.provideService(Mac.Mac, mac));
        yield* sender.send(signed).pipe(
          Effect.mapError(
            (cause) =>
              new ApnsDeliveryQueueSendError({
                operation: "send",
                jobId,
                kind: "push_notification",
                userId: input.userId,
                deviceId: input.deviceId,
                cause,
              }),
          ),
        );
        return {
          deviceId: input.deviceId,
          kind: "push_notification" as const,
          ok: true,
          queued: true,
          apnsStatus: null,
          apnsReason: null,
          apnsId: null,
        };
      },
    ),
  });
});

export const layer = Layer.effect(ApnsDeliveryQueue, make);
