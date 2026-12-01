import type { FileDiffMetadata, Hunk } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import {
  adjacentDiffFileKey,
  currentDiffFileIndex,
  diffScrollMarkers,
  diffScrollMarkersSignature,
} from "./diffFileNavigation";

const offsets = [
  { fileKey: "a", top: 0 },
  { fileKey: "b", top: 400 },
  { fileKey: "c", top: 900 },
];

function hunk(lines: { additions: number; deletions: number; unified: number }): Hunk {
  return {
    additionLines: lines.additions,
    deletionLines: lines.deletions,
    unifiedLineCount: lines.unified,
    splitLineCount: lines.unified,
  } as Hunk;
}

function fileDiff(hunks: Hunk[]): FileDiffMetadata {
  return { name: "file.ts", hunks } as unknown as FileDiffMetadata;
}

describe("diff file navigation", () => {
  it("finds the file at the viewport's top edge", () => {
    expect(currentDiffFileIndex(offsets, 0)).toBe(0);
    expect(currentDiffFileIndex(offsets, 390)).toBe(0);
    expect(currentDiffFileIndex(offsets, 400)).toBe(1);
    // A settled scroll lands a pixel short of the target; it still counts as that file.
    expect(currentDiffFileIndex(offsets, 899)).toBe(2);
    expect(currentDiffFileIndex([{ fileKey: "a", top: 50 }], 0)).toBe(-1);
  });

  it("steps forward and back between files", () => {
    expect(adjacentDiffFileKey(offsets, 0, "next")).toBe("b");
    expect(adjacentDiffFileKey(offsets, 400, "next")).toBe("c");
    expect(adjacentDiffFileKey(offsets, 900, "next")).toBeNull();
    expect(adjacentDiffFileKey(offsets, 900, "previous")).toBe("b");
    expect(adjacentDiffFileKey(offsets, 0, "previous")).toBeNull();
  });

  it("returns to the top of a file scrolled into before stepping above it", () => {
    expect(adjacentDiffFileKey(offsets, 600, "previous")).toBe("b");
    expect(adjacentDiffFileKey(offsets, 600, "next")).toBe("c");
  });

  it("goes to the first file from above it", () => {
    expect(adjacentDiffFileKey([{ fileKey: "a", top: 50 }], 0, "next")).toBe("a");
  });
});

describe("diff scroll markers", () => {
  const layout = { split: false, headerHeight: 32 };

  it("places each hunk by its share of the file's rendered lines", () => {
    const markers = diffScrollMarkers(
      [
        {
          fileKey: "a",
          collapsed: false,
          top: 0,
          fileDiff: fileDiff([
            hunk({ additions: 3, deletions: 0, unified: 10 }),
            hunk({ additions: 1, deletions: 2, unified: 30 }),
          ]),
        },
        {
          fileKey: "b",
          collapsed: false,
          top: 432,
          fileDiff: fileDiff([hunk({ additions: 0, deletions: 4, unified: 4 })]),
        },
      ],
      1000,
      layout,
    );
    expect(markers).toEqual([
      { fileKey: "a", kind: "addition", start: 0.032, end: 0.032 + 0.1 },
      { fileKey: "a", kind: "modification", start: 0.132, end: 0.432 },
      { fileKey: "b", kind: "deletion", start: 0.464, end: 1 },
    ]);
  });

  it("marks a collapsed file once at its header and skips unmeasured files", () => {
    const markers = diffScrollMarkers(
      [
        {
          fileKey: "a",
          collapsed: true,
          top: 0,
          fileDiff: fileDiff([hunk({ additions: 2, deletions: 0, unified: 2 })]),
        },
        {
          fileKey: "b",
          collapsed: false,
          top: undefined,
          fileDiff: fileDiff([hunk({ additions: 2, deletions: 2, unified: 4 })]),
        },
      ],
      100,
      layout,
    );
    expect(markers).toEqual([{ fileKey: "a", kind: "addition", start: 0, end: 0.32 }]);
  });

  it("produces nothing before the viewer has a height", () => {
    expect(diffScrollMarkers([], 0, layout)).toEqual([]);
  });

  it("keeps the same signature for the same layout", () => {
    const files = [
      {
        fileKey: "a",
        collapsed: false,
        top: 0,
        fileDiff: fileDiff([hunk({ additions: 1, deletions: 0, unified: 1 })]),
      },
    ];
    expect(diffScrollMarkersSignature(diffScrollMarkers(files, 500, layout))).toBe(
      diffScrollMarkersSignature(diffScrollMarkers(files, 500, layout)),
    );
    expect(diffScrollMarkersSignature(diffScrollMarkers(files, 500, layout))).not.toBe(
      diffScrollMarkersSignature(diffScrollMarkers(files, 900, layout)),
    );
  });
});
