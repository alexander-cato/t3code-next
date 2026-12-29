import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/** How long a session lasts while no chat has it. A chat's share has no time limit. */
export const HOST_COMPUTER_USE_UNSHARED_MINUTES = 5;

const label = Schema.String.check(Schema.isMaxLength(512));
const unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));

/** Names one control in the latest look at a window. It means nothing in any other look. */
export const HostComputerUseElement = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]{5}-[0-9]{1,4}$/),
);
const fieldText = Schema.String.check(Schema.isMaxLength(4096));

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
  Schema.String.check(Schema.isPattern(/^(?:[a-z0-9\x60\-=[\]\\;',./]|f(?:[1-9]|1[0-9]|20))$/)),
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

const modifiers = Schema.optionalKey(
  Schema.Array(HostComputerUseModifier).check(Schema.isMaxLength(4)),
);
const button = Schema.optionalKey(Schema.Literals(["left", "right", "middle"]));
const count = Schema.optionalKey(Schema.Literals([1, 2, 3]));
const durationMs = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3000 })),
);
const gesturePoints = (coordinate: typeof Schema.Finite) =>
  Schema.Array(Schema.Tuple([coordinate, coordinate])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
  );

export const HostComputerUseRegion = Schema.Struct({
  x: unit,
  y: unit,
  width: unit,
  height: unit,
}).check(
  Schema.makeFilter(
    ({ x, y, width, height }) => width > 0 && height > 0 && x + width <= 1 && y + height <= 1,
  ),
);
export type HostComputerUseRegion = typeof HostComputerUseRegion.Type;

const dimension = Schema.Finite.check(Schema.isGreaterThan(0));
const windowSize = Schema.Tuple([dimension, dimension]);
const pointer = {
  x: unit,
  y: unit,
  modifiers,
  /** Full window size in points when the agent saw it, even for a zoomed image. */
  sourceSize: Schema.optionalKey(windowSize),
};

export const HostComputerUseAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("focus") }),
  Schema.Struct({ kind: Schema.Literal("frame"), frame: HostComputerUseRegion }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    ...pointer,
    button,
    count,
    durationMs,
  }),
  Schema.Struct({ kind: Schema.Literal("move"), ...pointer }),
  Schema.Struct({
    kind: Schema.Literal("drag"),
    ...pointer,
    points: gesturePoints(unit),
    button,
    durationMs,
  }),
  Schema.Struct({ kind: Schema.Literal("type"), text }),
  Schema.Struct({ kind: Schema.Literal("paste"), text }),
  Schema.Struct({
    kind: Schema.Literal("menu"),
    path: Schema.Array(label).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: HostComputerUseKey,
    modifiers,
    durationMs,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    ...pointer,
    dx: lines,
    dy: lines,
  }),
  /** These act on one control and leave the window where it is. The others need it in front. */
  Schema.Struct({
    kind: Schema.Literal("adjust"),
    element: HostComputerUseElement,
    value: Schema.Finite,
  }),
  Schema.Struct({ kind: Schema.Literal("press"), element: HostComputerUseElement }),
  Schema.Struct({
    kind: Schema.Literal("set"),
    element: HostComputerUseElement,
    text: fieldText,
  }),
  /** Confirms a field like Return, which can send or submit. `set` never does. */
  Schema.Struct({ kind: Schema.Literal("submit"), element: HostComputerUseElement }),
]);
export type HostComputerUseAction = typeof HostComputerUseAction.Type;

/** What happened, so an agent never takes a background action for one in front or the reverse. */
export const HostComputerUseActOutcome = Schema.Literals([
  "in-front",
  "pressed",
  "adjusted",
  "adjust-reads-differently",
  "set",
  /** Written, but the app may not notice it until the field is submitted. */
  "set-not-confirmed",
  "set-reads-differently",
  "submitted",
]);
export type HostComputerUseActOutcome = typeof HostComputerUseActOutcome.Type;

export const HostComputerUseActResult = Schema.Struct({ outcome: HostComputerUseActOutcome });
export type HostComputerUseActResult = typeof HostComputerUseActResult.Type;

export const HostComputerUsePermissions = Schema.Struct({
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
});
export type HostComputerUsePermissions = typeof HostComputerUsePermissions.Type;

/** Names one shared window for as long as it is shared. Never reused, so an old id reaches nothing. */
const sharedWindowId = Schema.optionalKey(Schema.String);

export const HostComputerUseSession = Schema.Struct({
  id: Schema.String,
  targets: Schema.NonEmptyArray(
    HostComputerUseTarget.mapFields((fields) => ({ ...fields, id: sharedWindowId })),
  ),
  /** Only while no thread has the session. A thread's share lasts until someone or something ends it. */
  expiresAt: Schema.optionalKey(Schema.String),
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

/** Names one listed window until a message mentioning it is sent. It may ask for access, never grant it. */
export const HostComputerUseMentionId = Schema.String.check(
  Schema.isPattern(/^window_[a-z0-9-]{1,100}$/),
);

/** An open app with its windows, front to back, for the `@` menu. Never leaves this Mac. */
export const HostComputerUseMentionApp = Schema.Struct({
  name: label,
  icon: Schema.optionalKey(Schema.String),
  windows: Schema.Array(Schema.Struct({ mentionId: HostComputerUseMentionId, title: label })),
});
export type HostComputerUseMentionApp = typeof HostComputerUseMentionApp.Type;

export const HostComputerUseShareResult = Schema.Struct({
  status: Schema.Literals([
    "shared",
    /** This window was already shared with this thread, so nobody was asked. */
    "already-shared",
    "declined",
    /** CCode was not in front, so the user could not be asked. */
    "not-asked",
    /** The window is closed, minimized or on another Space. */
    "window-gone",
    /** Nothing was picked under this id, or its message was already sent. */
    "not-picked",
    /** Only from an older desktop app, whose session holds one window. */
    "too-many",
    "off",
    "permissions",
  ]),
  /** The mentions behind the refusal, when it is about some windows and not the whole message. */
  failed: Schema.optionalKey(Schema.Array(HostComputerUseMentionId)),
});
export type HostComputerUseShareResult = typeof HostComputerUseShareResult.Type;

export const HostComputerUsePreview = Schema.Struct({
  dataUrl: Schema.String.check(Schema.isPattern(/^data:image\/jpeg;base64,/)),
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
  windowSize: Schema.optionalKey(windowSize),
  inFront: Schema.optionalKey(Schema.Boolean),
  /** The agent's last position for the desktop live view. Never the user's pointer. */
  pointer: Schema.optionalKey(Schema.Struct({ x: unit, y: unit })),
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
    "focus",
    "frame",
    "click",
    "move",
    "drag",
    "adjust",
    "type",
    "paste",
    "menu",
    "key",
    "scroll",
    "press",
    "set",
    "submit",
    "look",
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
  /**
   * Without a `windowId`, `act` and `preview` work only while the session never had a second window.
   * An agent's tools differ: a screenshot without a window works whenever one is left, and an action
   * always names its window.
   */
  act(input: {
    sessionId: string;
    windowId?: string | undefined;
    action: HostComputerUseAction;
  }): Promise<void>;
  preview(sessionId: string, windowId?: string): Promise<HostComputerUsePreview>;
  stop(): Promise<void>;
  /** Ends access to one window and keeps the others. The last one ends the session. */
  stopWindow?(input: { sessionId: string; windowId: string }): Promise<void>;
  agentInstructions?(sessionId: string, windowId?: string): Promise<string | null>;
  /** Lets one thread's agent use the session through MCP tools. False when the user declines. */
  shareWithThread?(input: {
    sessionId: string;
    threadId: string;
    threadTitle: string;
  }): Promise<boolean>;
  /** Ends the thread's access at once and keeps the session. */
  stopSharing?(sessionId: string): Promise<void>;
  listMentionApps?(): Promise<ReadonlyArray<HostComputerUseMentionApp>>;
  /**
   * Asks once for every window mentioned, then shares them all with the thread or none. Windows the
   * thread already has stay shared. A session another thread has ends.
   */
  shareMentions?(input: {
    mentionIds: ReadonlyArray<string>;
    threadId: string;
    threadTitle: string;
  }): Promise<HostComputerUseShareResult>;
  /** The message was not sent: ends access to the windows it added, and lets it ask again. */
  cancelMentions?(mentionIds: ReadonlyArray<string>): Promise<void>;
  /** The message was sent without sharing, so its ids must not ask later. */
  dropMentions?(mentionIds: ReadonlyArray<string>): Promise<void>;
  onSessionChange?(listener: (session: HostComputerUseSession | null) => void): () => void;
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
  targets: Schema.NonEmptyArray(
    Schema.Struct({ id: Schema.String, name: label, bundleId: label, title: label }),
  ),
});
export type HostComputerUseGrant = typeof HostComputerUseGrant.Type;

/** The header naming the window a request on the session's socket is for. */
export const HOST_COMPUTER_USE_WINDOW_HEADER = "x-window-id";

/** What every client shows in the thread that has a share. */
export const ComputerUseShare = Schema.Struct({
  shareId: Schema.String,
  threadId: ThreadId,
  windows: Schema.NonEmptyArray(
    /** Without an `id`, a window can only be stopped with the whole share. */
    Schema.Struct({ id: sharedWindowId, app: Schema.String, title: Schema.String }),
  ),
});
export type ComputerUseShare = typeof ComputerUseShare.Type;

/** The server checks it against the window's latest screenshot, which also refuses a negative one. */
const pixel = Schema.Finite;
export const ComputerToolScreenshotInput = Schema.Struct({
  window: Schema.optionalKey(Schema.String),
  zoom: Schema.optionalKey(Schema.Tuple([pixel, pixel, pixel, pixel])),
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5000 }))),
  query: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
});
export type ComputerToolScreenshotInput = typeof ComputerToolScreenshotInput.Type;

const foregroundKinds = ["click", "move", "drag", "type", "paste", "key", "scroll"] as const;
const foregroundFields = {
  x: Schema.optionalKey(pixel),
  y: Schema.optionalKey(pixel),
  button,
  count,
  durationMs,
  points: Schema.optionalKey(gesturePoints(pixel)),
  text: Schema.optionalKey(fieldText),
  modifiers,
  dx: Schema.optionalKey(lines),
  dy: Schema.optionalKey(lines),
};
const step = Schema.Struct({
  kind: Schema.Literals(foregroundKinds),
  ...foregroundFields,
  key: Schema.optionalKey(Schema.String),
});

export const ComputerToolActInput = Schema.Struct({
  window: Schema.String,
  kind: Schema.Literals([
    ...foregroundKinds,
    "focus",
    "frame",
    "steps",
    "adjust",
    "menu",
    "press",
    "set",
    "submit",
  ]),
  ...foregroundFields,
  frame: Schema.optionalKey(Schema.Tuple([unit, unit, unit, unit])),
  steps: Schema.optionalKey(Schema.Array(step).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  value: Schema.optionalKey(Schema.Finite),
  element: Schema.optionalKey(HostComputerUseElement),
  key: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "a-z, 0-9, US punctuation (use shift), f1-f20, return, tab, escape, space, delete, forwardDelete, up, down, left, right, home, end, pageUp or pageDown",
    }),
  ),
  path: Schema.optionalKey(
    Schema.Array(label)
      .check(Schema.isMinLength(2), Schema.isMaxLength(6))
      .annotate({ description: 'Menu bar titles, e.g. ["File", "Save"].' }),
  ),
});
export type ComputerToolActInput = typeof ComputerToolActInput.Type;

export const ComputerToolResult = Schema.Struct({
  window: Schema.Struct({
    id: Schema.String,
    app: Schema.String,
    title: Schema.String,
    inFront: Schema.optionalKey(Schema.Boolean),
  }),
  /** The thread's other shared windows, while it has any. */
  otherWindows: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, app: Schema.String, title: Schema.String })),
  ),
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/jpeg"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
  /** What the action did and where, in words for the agent. */
  action: Schema.optionalKey(Schema.String),
  /** The window's controls, one per line, or why there are none to use in the background. */
  controls: Schema.optionalKey(Schema.String),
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
