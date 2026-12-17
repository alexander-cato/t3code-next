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
  cleanup: Schema.optional(Schema.Boolean),
});
export type OrchestratorResourceInput = typeof OrchestratorResourceInput.Type;

const Lease = Schema.Struct({
  leaseId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  kind: Kind,
  hostId: Schema.optionalKey(DeviceHostId),
  target: Schema.optionalKey(DeviceId),
  expiresAt: IsoDateTime,
});
export type OrchestratorResourceLease = typeof Lease.Type;

export const OrchestratorResourceResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("listed"), leases: Schema.Array(Lease) }),
  Schema.Struct({ status: Schema.Literal("reserved"), ...Lease.fields }),
  Schema.Struct({ status: Schema.Literal("busy"), owners: Schema.Array(ThreadId) }),
  Schema.Struct({ status: Schema.Literal("released") }),
]);
export type OrchestratorResourceResult = typeof OrchestratorResourceResult.Type;
