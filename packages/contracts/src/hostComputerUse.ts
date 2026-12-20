import * as Schema from "effect/Schema";

const label = Schema.String.check(Schema.isMaxLength(512));
const unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

const lines = Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 50 }));

/** Keys the macOS helper maps to US-layout virtual key codes. */
export const HostComputerUseKey = Schema.Union([
  Schema.Literals([
    "return",
    "tab",
    "escape",
    "space",
    "delete",
    "forwardDelete",
    "up",
    "down",
    "left",
    "right",
    "home",
    "end",
    "pageUp",
    "pageDown",
  ]),
  Schema.String.check(Schema.isPattern(/^[a-z0-9]$/)),
]);
export type HostComputerUseKey = typeof HostComputerUseKey.Type;

export const HostComputerUseModifier = Schema.Literals(["command", "shift", "option", "control"]);
export type HostComputerUseModifier = typeof HostComputerUseModifier.Type;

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
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: HostComputerUseKey,
    modifiers: Schema.optionalKey(
      Schema.Array(HostComputerUseModifier).check(Schema.isMaxLength(4)),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("scroll"), x: unit, y: unit, dx: lines, dy: lines }),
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
  /** The thread whose agent can use this session through CCode's computer_* tools. */
  threadId: Schema.optionalKey(Schema.String),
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
    "key",
    "scroll",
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
  /** Lets one thread's agent use the session through MCP tools. False when the user declines. */
  shareWithThread?(input: {
    sessionId: string;
    threadId: string;
    threadTitle: string;
  }): Promise<boolean>;
  /** Ends the thread's access at once and keeps the session. */
  stopSharing?(sessionId: string): Promise<void>;
  openPermissions(permission: keyof HostComputerUsePermissions): Promise<void>;
  audit(): Promise<ReadonlyArray<HostComputerUseAuditEntry>>;
}

/** Where the desktop app leaves a session's sealed grant, relative to the shared state directory. */
export const HOST_COMPUTER_USE_GRANT_PATH = "host-computer-use/agent-grant.json";

export const HostComputerUseGrant = Schema.Struct({
  /** New for every share, so an earlier share's bearer never works again. */
  shareId: Schema.String,
  threadId: Schema.String,
  socketPath: Schema.String,
  expiresAt: Schema.String,
  target: Schema.Struct({ name: label, bundleId: label, title: label }),
});
export type HostComputerUseGrant = typeof HostComputerUseGrant.Type;

const pixel = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const scrollLines = Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 50 }));

export const ComputerToolActInput = Schema.Struct({
  kind: Schema.Literals(["click", "type", "paste", "key", "scroll", "menu"]),
  x: Schema.optionalKey(pixel),
  y: Schema.optionalKey(pixel),
  text: Schema.optionalKey(
    text.annotate({ description: "type sends keys; paste replaces the field's selection." }),
  ),
  key: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "a-z, 0-9, return, tab, escape, space, delete, forwardDelete, up, down, left, right, home, end, pageUp or pageDown",
    }),
  ),
  modifiers: Schema.optionalKey(Schema.Array(HostComputerUseModifier).check(Schema.isMaxLength(4))),
  dx: Schema.optionalKey(scrollLines),
  dy: Schema.optionalKey(scrollLines),
  path: Schema.optionalKey(
    Schema.Array(label)
      .check(Schema.isMinLength(2), Schema.isMaxLength(6))
      .annotate({ description: 'Menu bar titles, e.g. ["File", "Save"].' }),
  ),
});
export type ComputerToolActInput = typeof ComputerToolActInput.Type;

export const ComputerToolResult = Schema.Struct({
  window: Schema.Struct({ app: Schema.String, title: Schema.String }),
  expiresAt: Schema.String,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/jpeg"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
});
export type ComputerToolResult = typeof ComputerToolResult.Type;

export class ComputerToolError extends Schema.TaggedError<ComputerToolError>()(
  "ComputerToolError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}
