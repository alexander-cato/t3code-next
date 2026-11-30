import { describe, expect, it } from "vite-plus/test";

import {
  findTerminalMatches,
  initialTerminalMatchIndex,
  stepTerminalMatchIndex,
  TERMINAL_FIND_MATCH_LIMIT,
} from "./find";

describe("findTerminalMatches", () => {
  it("finds case-insensitive matches with screen rows and inclusive columns", () => {
    expect(findTerminalMatches(["Error: x", "", "no error, ERROR"], 10, "error")).toEqual([
      { row: 10, startColumn: 0, endColumn: 4 },
      { row: 12, startColumn: 3, endColumn: 7 },
      { row: 12, startColumn: 10, endColumn: 14 },
    ]);
  });

  it("treats the query as plain text", () => {
    expect(findTerminalMatches(["a.b axb (a.b)"], 0, "(a.b)")).toEqual([
      { row: 0, startColumn: 8, endColumn: 12 },
    ]);
    expect(findTerminalMatches(["a-b [x]"], 0, "[x]")).toHaveLength(1);
  });

  it("counts code points, not UTF-16 units, for columns", () => {
    expect(findTerminalMatches(["🙂 ok"], 0, "ok")).toEqual([
      { row: 0, startColumn: 2, endColumn: 3 },
    ]);
  });

  it("finds nothing for an empty query", () => {
    expect(findTerminalMatches(["anything"], 0, "")).toEqual([]);
  });

  it("stops at the match limit", () => {
    const line = "a".repeat(TERMINAL_FIND_MATCH_LIMIT + 5);
    expect(findTerminalMatches([line], 0, "a")).toHaveLength(TERMINAL_FIND_MATCH_LIMIT);
  });
});

describe("terminal find navigation", () => {
  const matches = findTerminalMatches(["x", "", "x x", "x"], 0, "x");

  it("steps forward and backward from a match, wrapping around", () => {
    expect(stepTerminalMatchIndex(matches, matches[1]!, 1)).toBe(2);
    expect(stepTerminalMatchIndex(matches, matches[3]!, 1)).toBe(0);
    expect(stepTerminalMatchIndex(matches, matches[0]!, -1)).toBe(3);
    expect(stepTerminalMatchIndex(matches, matches[2]!, -1)).toBe(1);
  });

  it("steps from a match that output has since moved", () => {
    expect(stepTerminalMatchIndex(matches, { row: 1, startColumn: 0, endColumn: 0 }, 1)).toBe(1);
    expect(stepTerminalMatchIndex(matches, { row: 1, startColumn: 0, endColumn: 0 }, -1)).toBe(0);
  });

  it("starts at the first match in view, else the nearest above", () => {
    expect(initialTerminalMatchIndex(matches, 2)).toBe(1);
    expect(initialTerminalMatchIndex(matches, 9)).toBe(3);
    expect(initialTerminalMatchIndex([], 0)).toBe(-1);
  });
});
