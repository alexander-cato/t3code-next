import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewBlameResult } from "@t3tools/contracts/review";
import { describe, expect, it, vi } from "vite-plus/test";

import { blameForLine, blameLineFromEvent, createDiffBlameLineStore } from "./diffBlame.logic";

const commit = (sha: string) => ({
  sha,
  author: "Ada",
  authoredAt: "2026-11-01T00:00:00Z",
  summary: `Commit ${sha}`,
});

const blame: ReviewBlameResult = {
  commits: [commit("a".repeat(40)), commit("b".repeat(40))],
  ranges: [
    { start: 1, count: 2, commit: 0 },
    { start: 3, count: 1, commit: null },
    { start: 4, count: 5, commit: 1 },
  ],
  truncated: false,
};

describe("blameForLine", () => {
  it("finds the run holding a line", () => {
    expect(blameForLine(blame, 1)).toEqual({ kind: "commit", commit: blame.commits[0] });
    expect(blameForLine(blame, 2)).toEqual({ kind: "commit", commit: blame.commits[0] });
    expect(blameForLine(blame, 3)).toEqual({ kind: "uncommitted" });
    expect(blameForLine(blame, 8)).toEqual({ kind: "commit", commit: blame.commits[1] });
  });

  it("reports lines past a truncated blame as unknown", () => {
    expect(blameForLine(blame, 9)).toEqual({ kind: "unknown" });
    expect(blameForLine({ commits: [], ranges: [], truncated: true }, 1)).toEqual({
      kind: "unknown",
    });
  });
});

describe("blameLineFromEvent", () => {
  const fileDiff = { name: "src/new.ts", prevName: "src/old.ts" } as FileDiffMetadata;

  it("reads a removed line from the file's previous path", () => {
    expect(
      blameLineFromEvent(
        { lineNumber: 4, annotationSide: "deletions" },
        { item: { type: "diff", fileDiff } },
      ),
    ).toEqual({ path: "src/old.ts", lineNumber: 4, side: "deletions" });
    expect(
      blameLineFromEvent(
        { lineNumber: 4, annotationSide: "additions" },
        { item: { type: "diff", fileDiff } },
      ),
    ).toEqual({ path: "src/new.ts", lineNumber: 4, side: "additions" });
  });

  it("ignores file items and header rows", () => {
    expect(blameLineFromEvent({ lineNumber: 1 }, { item: { type: "file" } })).toBeNull();
    expect(blameLineFromEvent({ lineNumber: 0 }, { item: { type: "diff", fileDiff } })).toBeNull();
  });
});

describe("createDiffBlameLineStore", () => {
  const line = { path: "a.ts", lineNumber: 1, side: "additions" as const };
  const other = { path: "a.ts", lineNumber: 2, side: "additions" as const };

  it("notifies only when the hovered line changes", () => {
    const store = createDiffBlameLineStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.hover(line);
    store.hover({ ...line });
    expect(listener).toHaveBeenCalledTimes(1);
    store.hover(other);
    expect(store.get()).toEqual(other);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps a clicked line until it is clicked again", () => {
    const store = createDiffBlameLineStore();
    store.pin(line);
    store.hover(other);
    expect(store.get()).toEqual(line);
    expect(store.isPinned()).toBe(true);
    store.pin({ ...line });
    expect(store.isPinned()).toBe(false);
    store.hover(other);
    expect(store.get()).toEqual(other);
  });

  it("clears a pinned line", () => {
    const store = createDiffBlameLineStore();
    store.pin(line);
    store.clear();
    expect(store.get()).toBeNull();
    expect(store.isPinned()).toBe(false);
  });
});
