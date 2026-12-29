import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { DeviceHostId, DeviceId } from "./device.ts";

const Kind = Schema.Literals(["build", "display", "device", "vm"]);

export const OrchestratorResourceInput = Schema.Struct({
  action: Schema.Literals(["list", "reserve", "release"]),
  kind: Schema.optional(Kind),
  hostId: Schema.optional(DeviceHostId),
  targets: Schema.optional(Schema.Array(DeviceId).check(Schema.isBetweenLength(1, 32))),
  leaseId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  minFreeGiB: Schema.optional(Schema.Finite),
  stopFreeGiB: Schema.optional(Schema.Finite),
  keepOutput: Schema.optional(Schema.Boolean),
  /** For builds. False when nothing native is compiled; absent counts as native. */
  native: Schema.optional(Schema.Boolean),
  cleanup: Schema.optional(Schema.Boolean),
});
export type OrchestratorResourceInput = typeof OrchestratorResourceInput.Type;

const Disk = {
  minFreeGiB: Schema.Number,
  stopFreeGiB: Schema.Number,
  freeGiB: Schema.NullOr(Schema.Number),
};
const Waiting = Schema.Struct({
  leaseId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  position: Schema.Number,
  reason: Schema.String,
  ...Disk,
});
const Lease = Schema.Struct({
  leaseId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  kind: Kind,
  hostId: Schema.optionalKey(DeviceHostId),
  target: Schema.optionalKey(DeviceId),
  outputDir: Schema.optionalKey(Schema.String),
  keepOutput: Schema.optionalKey(Schema.Boolean),
  disk: Schema.optionalKey(Schema.Struct(Disk)),
  expiresAt: IsoDateTime,
});
export type OrchestratorResourceLease = typeof Lease.Type;

export const OrchestratorResourceResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("listed"),
    leases: Schema.Array(Lease),
    queue: Schema.optionalKey(Schema.Array(Waiting)),
    /** Build output folders still on disk, and why. */
    kept: Schema.optionalKey(
      Schema.Array(Schema.Struct({ outputDir: Schema.String, reason: Schema.String })),
    ),
  }),
  Schema.Struct({ status: Schema.Literal("queued"), ...Waiting.fields }),
  Schema.Struct({ status: Schema.Literal("reserved"), ...Lease.fields }),
  Schema.Struct({ status: Schema.Literal("busy"), owners: Schema.Array(ThreadId) }),
  Schema.Struct({ status: Schema.Literal("released") }),
]);
export type OrchestratorResourceResult = typeof OrchestratorResourceResult.Type;
