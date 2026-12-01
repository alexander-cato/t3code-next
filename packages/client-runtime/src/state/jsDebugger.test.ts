import { describe, expect, it } from "@effect/vitest";

import {
  applyJsDebuggerEvent,
  INITIAL_JS_DEBUGGER_RUN_STATE,
  JS_DEBUGGER_OUTPUT_LIMIT,
  type JsDebuggerRunState,
} from "./jsDebugger.ts";

const frame = {
  functionName: "main",
  relativePath: "main.js",
  url: "file:///work/main.js",
  line: 3,
  column: 1,
};

describe("applyJsDebuggerEvent", () => {
  it("follows a run from start through a pause to exit", () => {
    let state: JsDebuggerRunState = INITIAL_JS_DEBUGGER_RUN_STATE;
    state = applyJsDebuggerEvent(state, { _tag: "started", sessionId: "run-1", pid: 42 });
    expect(state).toMatchObject({ status: "running", sessionId: "run-1" });

    state = applyJsDebuggerEvent(state, {
      _tag: "paused",
      reason: "other",
      frames: [frame],
      scopes: [],
      exception: null,
    });
    expect(state.status).toBe("paused");
    expect(state.pause?.frames).toEqual([frame]);

    state = applyJsDebuggerEvent(state, { _tag: "resumed" });
    expect(state).toMatchObject({ status: "running", pause: null });

    state = applyJsDebuggerEvent(state, { _tag: "output", stream: "stdout", text: "hi\n" });
    state = applyJsDebuggerEvent(state, { _tag: "exited", code: 0, reason: null });
    expect(state).toMatchObject({ status: "exited", output: "hi\n", exitCode: 0 });

    expect(applyJsDebuggerEvent(state, { _tag: "resumed" })).toBe(state);
  });

  it("keeps only the newest output", () => {
    const state = applyJsDebuggerEvent(
      { ...INITIAL_JS_DEBUGGER_RUN_STATE, output: "a".repeat(JS_DEBUGGER_OUTPUT_LIMIT) },
      { _tag: "output", stream: "stderr", text: "tail" },
    );
    expect(state.output.length).toBe(JS_DEBUGGER_OUTPUT_LIMIT);
    expect(state.output.endsWith("tail")).toBe(true);
  });

  it("carries the reason a run could not start", () => {
    const state = applyJsDebuggerEvent(INITIAL_JS_DEBUGGER_RUN_STATE, {
      _tag: "exited",
      code: null,
      reason: "spawn_failed",
    });
    expect(state).toMatchObject({ status: "exited", exitReason: "spawn_failed" });
  });
});
