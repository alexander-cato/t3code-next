import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewBlameResult } from "@t3tools/contracts/review";

export type DiffBlameLineResult =
  | { readonly kind: "commit"; readonly commit: ReviewBlameResult["commits"][number] }
  | { readonly kind: "uncommitted" }
  | { readonly kind: "unknown" };

/** The commit that last changed a 1-based line, from the blame's ascending runs. */
export function blameForLine(blame: ReviewBlameResult, lineNumber: number): DiffBlameLineResult {
  const { ranges } = blame;
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle]!;
    if (lineNumber < range.start) high = middle - 1;
    else if (lineNumber >= range.start + range.count) low = middle + 1;
    else {
      if (range.commit === null) return { kind: "uncommitted" };
      const commit = blame.commits[range.commit];
      return commit === undefined ? { kind: "unknown" } : { kind: "commit", commit };
    }
  }
  return { kind: "unknown" };
}

export interface DiffBlameLine {
  readonly path: string;
  readonly lineNumber: number;
  /** The diff side the line was read from; deletions belong to the base version. */
  readonly side: "additions" | "deletions";
}

/**
 * The line a viewer pointer event names. A removed line is read from the file's previous path,
 * since the base version held it there.
 */
export function blameLineFromEvent(
  props: { readonly lineNumber: number; readonly annotationSide?: "additions" | "deletions" },
  context: {
    readonly item: { readonly type: "diff" | "file" } & { readonly fileDiff?: FileDiffMetadata };
  },
): DiffBlameLine | null {
  const fileDiff = context.item.type === "diff" ? context.item.fileDiff : undefined;
  if (fileDiff === undefined || props.lineNumber < 1) return null;
  const side = props.annotationSide === "deletions" ? "deletions" : "additions";
  const path = side === "deletions" ? (fileDiff.prevName ?? fileDiff.name) : fileDiff.name;
  return { path, lineNumber: props.lineNumber, side };
}

/** Holds the hovered line outside React, so moving across lines re-renders only the blame strip. */
export function createDiffBlameLineStore() {
  let line: DiffBlameLine | null = null;
  let pinned = false;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const same = (left: DiffBlameLine | null, right: DiffBlameLine | null) =>
    left === right ||
    (left !== null &&
      right !== null &&
      left.path === right.path &&
      left.lineNumber === right.lineNumber &&
      left.side === right.side);
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => line,
    isPinned: () => pinned,
    hover(next: DiffBlameLine | null) {
      if (pinned || same(line, next)) return;
      line = next;
      emit();
    },
    /** A click keeps the line's blame showing while the pointer moves on; clicking it again lets go. */
    pin(next: DiffBlameLine) {
      if (pinned && same(line, next)) {
        pinned = false;
      } else {
        line = next;
        pinned = true;
      }
      emit();
    },
    clear() {
      if (line === null && !pinned) return;
      line = null;
      pinned = false;
      emit();
    },
  };
}

export type DiffBlameLineStore = ReturnType<typeof createDiffBlameLineStore>;
