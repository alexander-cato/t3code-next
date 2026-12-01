import * as Schema from "effect/Schema";

const label = Schema.String.check(Schema.isMaxLength(512));
const unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

export const HostComputerUseTarget = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  windowId: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(0xffffffff)),
  bundleId: label,
  name: label,
  title: label,
});
export type HostComputerUseTarget = typeof HostComputerUseTarget.Type;

export const HostComputerUseAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("click"), x: unit, y: unit }),
  Schema.Struct({ kind: Schema.Literal("type"), text }),
  Schema.Struct({ kind: Schema.Literal("paste"), text }),
  Schema.Struct({
    kind: Schema.Literal("menu"),
    path: Schema.Array(label).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  }),
]);
export type HostComputerUseAction = typeof HostComputerUseAction.Type;

export const HostComputerUsePermissions = Schema.Struct({
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
});
export type HostComputerUsePermissions = typeof HostComputerUsePermissions.Type;

export const HostComputerUseSession = Schema.Struct({
  id: Schema.String,
  target: HostComputerUseTarget,
  expiresAt: Schema.String,
});
export type HostComputerUseSession = typeof HostComputerUseSession.Type;

export const HostComputerUseState = Schema.Struct({
  available: Schema.Boolean,
  enabled: Schema.Boolean,
  permissions: HostComputerUsePermissions,
  session: Schema.NullOr(HostComputerUseSession),
});
export type HostComputerUseState = typeof HostComputerUseState.Type;

export const HostComputerUsePreview = Schema.Struct({
  dataUrl: Schema.String.check(Schema.isPattern(/^data:image\/jpeg;base64,/)),
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type HostComputerUsePreview = typeof HostComputerUsePreview.Type;

export const HostComputerUseAuditEntry = Schema.Struct({
  at: Schema.String,
  sessionId: Schema.String,
  bundleId: Schema.String,
  windowId: Schema.Int,
  operation: Schema.Literals([
    "start",
    "stop",
    "click",
    "type",
    "paste",
    "menu",
    "preview",
    "agent-access",
  ]),
  outcome: Schema.Literals(["approved", "denied", "attempted", "completed", "failed", "stopped"]),
});
export type HostComputerUseAuditEntry = typeof HostComputerUseAuditEntry.Type;

export interface HostComputerUseBridge {
  getState(): Promise<HostComputerUseState>;
  setEnabled(enabled: boolean): Promise<HostComputerUseState>;
  listTargets(): Promise<ReadonlyArray<HostComputerUseTarget>>;
  start(target: HostComputerUseTarget): Promise<HostComputerUseSession | null>;
  act(input: { sessionId: string; action: HostComputerUseAction }): Promise<void>;
  preview(sessionId: string): Promise<HostComputerUsePreview>;
  stop(): Promise<void>;
  agentInstructions?(sessionId: string): Promise<string | null>;
  openPermissions(permission: keyof HostComputerUsePermissions): Promise<void>;
  audit(): Promise<ReadonlyArray<HostComputerUseAuditEntry>>;
}
