import { describe, expect, it } from "vite-plus/test";

import type { GhosttyCell, GhosttySnapshot } from "@t3tools/terminal-ghostty/core";
import { renderGhosttySnapshot } from "@t3tools/terminal-ghostty/renderer";

const background = { r: 255, g: 255, b: 255 };

const blank: GhosttyCell = {
  text: "",
  wide: 0,
  foreground: { r: 0, g: 0, b: 0 },
  background,
  hasBackground: false,
  bold: false,
  italic: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  underline: false,
  selected: false,
};

/** Counts device pixels that are not the terminal background. */
function pixelsOffBackground(context: CanvasRenderingContext2D): number {
  const { data } = context.getImageData(0, 0, context.canvas.width, context.canvas.height);
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index] !== 255 || data[index + 1] !== 255 || data[index + 2] !== 255) count += 1;
  }
  return count;
}

/** A 40 by 60 CSS pixel canvas drawn at the given device pixel ratio. */
function scaledContext(scale: number): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(40 * scale);
  canvas.height = Math.round(60 * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("2D canvas unavailable");
  context.setTransform(scale, 0, 0, scale, 0, 0);
  return context;
}

const layout = {
  metrics: { width: 7.8, height: 17, baseline: 13 },
  fontSize: 13,
  fontFamily: "monospace",
  padding: 4,
  originY: 4,
};

describe.each([1.25, 2.2])("renderGhosttySnapshot at a %sx device pixel ratio", (scale) => {
  it.each([
    ["bar", 0],
    ["block", 1],
  ])("erases a %s cursor completely when it blinks off", (_name, cursorStyle) => {
    const context = scaledContext(scale);
    const snapshot: GhosttySnapshot = {
      cols: 3,
      rows: 3,
      foreground: { r: 0, g: 0, b: 0 },
      background,
      reverseVideo: false,
      cursor: { r: 0, g: 0, b: 0 },
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      cursorBlinking: true,
      cursorStyle,
      dirtyRows: new Set(),
      rowData: [0, 1, 2].map(() => ({
        cells: [blank, blank, blank],
        text: "",
        isWrapContinuation: false,
        wrapsToNext: false,
      })),
    };
    const options = { ...layout, context, snapshot };

    renderGhosttySnapshot({ ...options, forceFull: true, cursorOn: true });
    expect(pixelsOffBackground(context)).toBeGreaterThan(0);

    renderGhosttySnapshot({ ...options, forceFull: false, cursorOn: false, previousCursorY: 1 });
    expect(pixelsOffBackground(context)).toBe(0);
  });

  it.each([false, true])(
    "keeps reverse-video cursor and selection visible when cell inverse is %s",
    (inverse) => {
      const context = scaledContext(scale);
      const cell = inverse
        ? { ...blank, foreground: background, background: blank.foreground, hasBackground: true }
        : blank;
      const snapshot: GhosttySnapshot = {
        cols: 3,
        rows: 1,
        foreground: blank.foreground,
        background,
        reverseVideo: true,
        cursor: background,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: true,
        cursorBlinking: false,
        cursorStyle: 1,
        dirtyRows: new Set([0]),
        rowData: [
          {
            cells: [{ ...cell, text: "X" }, { ...cell, selected: true }, cell],
            text: "X",
            isWrapContinuation: false,
            wrapsToNext: false,
          },
        ],
      };
      const pixelAt = (x: number) =>
        Array.from(context.getImageData(Math.floor(x * scale), Math.floor(18 * scale), 1, 1).data);
      renderGhosttySnapshot({
        ...layout,
        context,
        snapshot,
        forceFull: true,
        cursorOn: true,
        selectionBackground: "rgba(255, 255, 255, 0.2)",
        transparentBackground: true,
      });
      expect(pixelAt(6)).toEqual(inverse ? [255, 255, 255, 255] : [0, 0, 0, 255]);
      expect(pixelAt(15)).toEqual(inverse ? [51, 51, 51, 255] : [204, 204, 204, 255]);
      expect(pixelAt(23)).toEqual(inverse ? [0, 0, 0, 255] : [255, 255, 255, 255]);
    },
  );

  it("clears default background cells to transparent while keeping explicit ANSI fills", () => {
    const context = scaledContext(scale);
    const explicitFill = { r: 24, g: 92, b: 180 };
    const snapshot = (cursorVisible: boolean): GhosttySnapshot => ({
      cols: 3,
      rows: 2,
      foreground: { r: 0, g: 0, b: 0 },
      background,
      reverseVideo: false,
      cursor: { r: 0, g: 0, b: 0 },
      cursorX: 0,
      cursorY: 1,
      cursorVisible,
      cursorBlinking: true,
      cursorStyle: 1,
      dirtyRows: new Set([1]),
      rowData: [
        {
          cells: [
            blank,
            { ...blank, hasBackground: true },
            { ...blank, background: explicitFill, hasBackground: true },
          ],
          text: "",
          isWrapContinuation: false,
          wrapsToNext: false,
        },
        {
          cells: [blank, blank, blank],
          text: "",
          isWrapContinuation: false,
          wrapsToNext: false,
        },
      ],
    });
    const pixelAt = (cssX: number, cssY: number) => {
      const transform = context.getTransform();
      return Array.from(
        context.getImageData(Math.floor(cssX * transform.a), Math.floor(cssY * transform.d), 1, 1)
          .data,
      );
    };

    renderGhosttySnapshot({
      ...layout,
      context,
      snapshot: snapshot(true),
      forceFull: true,
      cursorOn: true,
      transparentBackground: true,
    });
    // Padding and default-background cells stay transparent; explicit cell background paints opaque.
    expect(pixelAt(1, 1)[3]).toBe(0);
    expect(pixelAt(6, 12)[3]).toBe(0);
    expect(pixelAt(15, 12)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(23, 12)).toEqual([explicitFill.r, explicitFill.g, explicitFill.b, 255]);
    // Block cursor paints opaque on row 1, col 0.
    expect(pixelAt(6, 28)[3]).toBe(255);

    // Dirty-row redraw clears the previous cursor back to transparent.
    renderGhosttySnapshot({
      ...layout,
      context,
      snapshot: snapshot(false),
      forceFull: false,
      cursorOn: false,
      previousCursorY: 1,
      transparentBackground: true,
    });
    expect(pixelAt(6, 28)[3]).toBe(0);
    expect(pixelAt(15, 12)).toEqual([255, 255, 255, 255]);
  });
});
