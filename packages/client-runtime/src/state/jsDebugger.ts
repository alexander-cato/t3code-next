import type {
  JsDebuggerEvent,
  JsDebuggerFrame,
  JsDebuggerScope,
  JsDebuggerStartInput,
} from "@t3tools/contracts/jsDebugger";

import { WS_METHODS } from "@t3tools/contracts/rpc";

import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

/** Keeps the newest console output; a chatty script must not grow client memory without bound. */
export const JS_DEBUGGER_OUTPUT_LIMIT = 256 * 1024;

export interface JsDebuggerPause {
  readonly reason: string;
  readonly frames: ReadonlyArray<JsDebuggerFrame>;
  readonly scopes: ReadonlyArray<JsDebuggerScope>;
  readonly exception: string | null;
}

export interface JsDebuggerRunState {
  readonly status: "starting" | "running" | "paused" | "exited";
  readonly sessionId: string | null;
  readonly pause: JsDebuggerPause | null;
  readonly output: string;
  readonly exitCode: number | null;
  /** Why the run ended when the script did not exit on its own, such as `spawn_failed`. */
  readonly exitReason: string | null;
}

export const INITIAL_JS_DEBUGGER_RUN_STATE: JsDebuggerRunState = {
  status: "starting",
  sessionId: null,
  pause: null,
  output: "",
  exitCode: null,
  exitReason: null,
};

function appendOutput(output: string, text: string): string {
  const next = output + text;
  return next.length > JS_DEBUGGER_OUTPUT_LIMIT ? next.slice(-JS_DEBUGGER_OUTPUT_LIMIT) : next;
}

export function applyJsDebuggerEvent(
  state: JsDebuggerRunState,
  event: JsDebuggerEvent,
): JsDebuggerRunState {
  switch (event._tag) {
    case "started":
      return { ...state, status: "running", sessionId: event.sessionId };
    case "paused":
      return {
        ...state,
        status: "paused",
        pause: {
          reason: event.reason,
          frames: event.frames,
          scopes: event.scopes,
          exception: event.exception,
        },
      };
    case "resumed":
      return state.status === "exited" ? state : { ...state, status: "running", pause: null };
    case "output":
      return { ...state, output: appendOutput(state.output, event.text) };
    case "exited":
      return {
        ...state,
        status: "exited",
        pause: null,
        exitCode: event.code,
        exitReason: event.reason,
      };
  }
}

export function createJsDebuggerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Mounting a run starts the script; the last reader leaving stops it. */
    run: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:js-debugger:run",
      idleTtlMs: 0,
      completeWhen: (state: JsDebuggerRunState) => state.status === "exited",
      completedTtlMs: 5 * 60_000,
      subscribe: (input: JsDebuggerStartInput) =>
        subscribe(WS_METHODS.jsDebuggerStart, input).pipe(
          Stream.scan(() => INITIAL_JS_DEBUGGER_RUN_STATE, applyJsDebuggerEvent),
        ),
    }),
    control: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:js-debugger:control",
      tag: WS_METHODS.jsDebuggerControl,
    }),
  };
}
