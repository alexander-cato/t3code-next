import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Script extensions the debugger runs with Node; TypeScript relies on Node's type stripping. */
const JS_DEBUGGER_SCRIPT_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];

export function isJsDebuggerScriptPath(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return JS_DEBUGGER_SCRIPT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const JsDebuggerBreakpoints = Schema.Struct({
  relativePath: Schema.NonEmptyString,
  /** One-based line numbers. */
  lines: Schema.Array(LineNumber),
});
export type JsDebuggerBreakpoints = typeof JsDebuggerBreakpoints.Type;

export const JsDebuggerStartInput = Schema.Struct({
  /** Client-chosen id; a resubscribe with a used id reports the run as ended instead of rerunning it. */
  runId: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  relativePath: Schema.NonEmptyString,
  breakpoints: Schema.Array(JsDebuggerBreakpoints),
});
export type JsDebuggerStartInput = typeof JsDebuggerStartInput.Type;

export const JsDebuggerVariable = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  type: Schema.String,
});
export type JsDebuggerVariable = typeof JsDebuggerVariable.Type;

export const JsDebuggerScope = Schema.Struct({
  type: Schema.String,
  variables: Schema.Array(JsDebuggerVariable),
});
export type JsDebuggerScope = typeof JsDebuggerScope.Type;

export const JsDebuggerFrame = Schema.Struct({
  functionName: Schema.String,
  /** Workspace-relative path, or null for frames outside the workspace (Node internals, packages elsewhere). */
  relativePath: Schema.NullOr(Schema.String),
  url: Schema.String,
  /** One-based. */
  line: Schema.Int,
  /** One-based. */
  column: Schema.Int,
});
export type JsDebuggerFrame = typeof JsDebuggerFrame.Type;

export const JsDebuggerOutputStream = Schema.Literals(["stdout", "stderr"]);
export type JsDebuggerOutputStream = typeof JsDebuggerOutputStream.Type;

export const JsDebuggerEvent = Schema.Union([
  Schema.TaggedStruct("started", { sessionId: Schema.String, pid: Schema.Number }),
  Schema.TaggedStruct("paused", {
    reason: Schema.String,
    frames: Schema.Array(JsDebuggerFrame),
    /** Scopes of the top frame; other frames load through the `scopes` control action. */
    scopes: Schema.Array(JsDebuggerScope),
    exception: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("resumed", {}),
  Schema.TaggedStruct("output", { stream: JsDebuggerOutputStream, text: Schema.String }),
  Schema.TaggedStruct("exited", {
    code: Schema.NullOr(Schema.Number),
    /** Set when the run ended for a reason other than the script exiting. */
    reason: Schema.NullOr(Schema.String),
  }),
]);
export type JsDebuggerEvent = typeof JsDebuggerEvent.Type;

export const JsDebuggerControlAction = Schema.Union([
  Schema.TaggedStruct("continue", {}),
  Schema.TaggedStruct("pause", {}),
  Schema.TaggedStruct("stepOver", {}),
  Schema.TaggedStruct("stepInto", {}),
  Schema.TaggedStruct("stepOut", {}),
  Schema.TaggedStruct("stop", {}),
  Schema.TaggedStruct("setBreakpoints", { breakpoints: JsDebuggerBreakpoints }),
  Schema.TaggedStruct("scopes", { frameIndex: Schema.Int }),
  Schema.TaggedStruct("evaluate", {
    expression: Schema.String,
    frameIndex: Schema.NullOr(Schema.Int),
  }),
]);
export type JsDebuggerControlAction = typeof JsDebuggerControlAction.Type;

export const JsDebuggerControlInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  action: JsDebuggerControlAction,
});
export type JsDebuggerControlInput = typeof JsDebuggerControlInput.Type;

export const JsDebuggerControlResult = Schema.Struct({
  scopes: Schema.optionalKey(Schema.Array(JsDebuggerScope)),
  value: Schema.optionalKey(Schema.String),
  isError: Schema.optionalKey(Schema.Boolean),
});
export type JsDebuggerControlResult = typeof JsDebuggerControlResult.Type;

const JS_DEBUGGER_ERROR_MESSAGES = {
  unsupported_file: "Only JavaScript and TypeScript files can be debugged.",
  outside_workspace: "The file to debug must be inside the workspace.",
  spawn_failed: "Could not start Node.js. Check that `node` is installed on the server.",
  inspector_unavailable: "Node.js did not open its debugger in time.",
  session_not_found: "This debug session has ended.",
  not_paused: "The debugger is not paused.",
  protocol_error: "The Node.js debugger rejected the request.",
} as const;

export class JsDebuggerError extends Schema.TaggedError<JsDebuggerError>()("JsDebuggerError", {
  reason: Schema.Literals([
    "unsupported_file",
    "outside_workspace",
    "spawn_failed",
    "inspector_unavailable",
    "session_not_found",
    "not_paused",
    "protocol_error",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return JS_DEBUGGER_ERROR_MESSAGES[this.reason];
  }
}
