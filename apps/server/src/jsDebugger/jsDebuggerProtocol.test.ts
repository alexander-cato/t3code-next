import { describe, expect, it } from "vite-plus/test";

import {
  absolutePathForScriptUrl,
  breakpointUrlRegex,
  formatRemoteObject,
  inspectableScopes,
  inspectorUrlFromLine,
  isInspectorNoise,
  toFrame,
  workspaceRelativePath,
} from "./jsDebuggerProtocol.ts";

describe("inspector output", () => {
  it("finds the inspector URL in Node's banner", () => {
    expect(inspectorUrlFromLine("Debugger listening on ws://127.0.0.1:41234/2f1c-4a5b")).toBe(
      "ws://127.0.0.1:41234/2f1c-4a5b",
    );
    expect(inspectorUrlFromLine("Error: boom")).toBeNull();
  });

  it("hides the inspector handshake but keeps script output", () => {
    expect(isInspectorNoise("Debugger attached.")).toBe(true);
    expect(isInspectorNoise("Waiting for the debugger to disconnect...")).toBe(true);
    expect(isInspectorNoise("For help, see: https://nodejs.org/en/docs/inspector")).toBe(true);
    expect(
      isInspectorNoise("For help, see: https://nodejs.org/learn/getting-started/debugging"),
    ).toBe(true);
    expect(isInspectorNoise("Debugger attached. (said the script)")).toBe(false);
    expect(isInspectorNoise("TypeError: x is not a function")).toBe(false);
  });
});

describe("script locations", () => {
  it("matches a breakpoint by file URL and by plain path", () => {
    const pattern = new RegExp(
      breakpointUrlRegex("/work/a b/main.js", "file:///work/a%20b/main.js"),
    );
    expect(pattern.test("file:///work/a%20b/main.js")).toBe(true);
    expect(pattern.test("/work/a b/main.js")).toBe(true);
    expect(pattern.test("/work/a b/main.jsx")).toBe(false);
    expect(pattern.test("/work/aXb/main.js")).toBe(false);
  });

  it("maps file URLs and paths back to workspace files", () => {
    expect(absolutePathForScriptUrl("file:///work/a%20b/main.js", "/")).toBe("/work/a b/main.js");
    expect(absolutePathForScriptUrl("/work/main.js", "/")).toBe("/work/main.js");
    expect(absolutePathForScriptUrl("node:internal/main", "/")).toBeNull();
    expect(absolutePathForScriptUrl("file:///C:/work/main.js", "\\")).toBe("C:\\work\\main.js");
    expect(workspaceRelativePath("/work", "/work/src/main.js", "/")).toBe("src/main.js");
    expect(workspaceRelativePath("/work", "/workspace/main.js", "/")).toBeNull();
    expect(workspaceRelativePath("C:\\work", "C:\\work\\src\\a.js", "\\")).toBe("src/a.js");
  });

  it("reports frames one-based with their workspace path", () => {
    const frame = toFrame(
      {
        callFrameId: "1",
        functionName: "",
        url: "",
        location: { scriptId: "9", lineNumber: 4, columnNumber: 2 },
        scopeChain: [],
      },
      new Map([["9", "file:///work/main.js"]]),
      (url) => (url === "file:///work/main.js" ? "main.js" : null),
    );
    expect(frame).toEqual({
      functionName: "(anonymous)",
      relativePath: "main.js",
      url: "file:///work/main.js",
      line: 5,
      column: 3,
    });
  });
});

describe("values", () => {
  it("formats remote objects the way a console shows them", () => {
    expect(formatRemoteObject({ type: "string", value: "hi" })).toBe('"hi"');
    expect(formatRemoteObject({ type: "number", value: 3 })).toBe("3");
    expect(formatRemoteObject({ type: "number", unserializableValue: "NaN" })).toBe("NaN");
    expect(formatRemoteObject({ type: "object", subtype: "null" })).toBe("null");
    expect(formatRemoteObject({ type: "object", description: "Array(2)" })).toBe("Array(2)");
    expect(formatRemoteObject({ type: "undefined" })).toBe("undefined");
    expect(formatRemoteObject({ type: "string", value: "x".repeat(500) }).length).toBe(200);
  });

  it("leaves the global scope out of the variables view", () => {
    const scopes = inspectableScopes([
      { type: "local", object: { type: "object", objectId: "1" } },
      { type: "global", object: { type: "object", objectId: "2" } },
      { type: "closure", object: { type: "object" } },
    ]);
    expect(scopes.map((scope) => scope.type)).toEqual(["local"]);
  });
});
