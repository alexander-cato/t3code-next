import { describe, expect, it } from "vite-plus/test";

import { isSaveShortcut } from "./fileEditorShortcuts";

const keys = { key: "s", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

describe("isSaveShortcut", () => {
  it("uses Cmd on macOS and Ctrl elsewhere", () => {
    expect(isSaveShortcut({ ...keys, metaKey: true }, "MacIntel")).toBe(true);
    expect(isSaveShortcut({ ...keys, ctrlKey: true }, "MacIntel")).toBe(false);
    expect(isSaveShortcut({ ...keys, ctrlKey: true }, "Win32")).toBe(true);
    expect(isSaveShortcut({ ...keys, metaKey: true }, "Linux x86_64")).toBe(false);
  });

  it("leaves Save As and other letters alone", () => {
    expect(isSaveShortcut({ ...keys, metaKey: true, shiftKey: true }, "MacIntel")).toBe(false);
    expect(isSaveShortcut({ ...keys, key: "S", metaKey: true }, "MacIntel")).toBe(true);
    expect(isSaveShortcut({ ...keys, key: "d", metaKey: true }, "MacIntel")).toBe(false);
  });
});
