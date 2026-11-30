import type { FileDiffMetadata } from "@pierre/diffs";

export interface DiffFileOffset {
  readonly fileKey: string;
  readonly top: number;
}

// A file reached by navigation sits a pixel or two off its exact top once the viewer settles.
const POSITION_SLOP_PX = 2;

/** The file at the viewport's top edge, or -1 above the first one. Offsets are in list order. */
export function currentDiffFileIndex(
  offsets: ReadonlyArray<DiffFileOffset>,
  scrollTop: number,
): number {
  let current = -1;
  for (const [index, offset] of offsets.entries()) {
    if (offset.top > scrollTop + POSITION_SLOP_PX) break;
    current = index;
  }
  return current;
}

/**
 * The file a next/previous step lands on. Previous first returns to the top of a file scrolled
 * into, as an editor's go-to-previous-change does, before stepping to the file above.
 */
export function adjacentDiffFileKey(
  offsets: ReadonlyArray<DiffFileOffset>,
  scrollTop: number,
  direction: "next" | "previous",
): string | null {
  const current = currentDiffFileIndex(offsets, scrollTop);
  if (direction === "next") return offsets[current + 1]?.fileKey ?? null;
  const currentOffset = offsets[current];
  if (currentOffset === undefined) return null;
  if (scrollTop > currentOffset.top + POSITION_SLOP_PX) return currentOffset.fileKey;
  return offsets[current - 1]?.fileKey ?? null;
}

export type DiffScrollMarkerKind = "addition" | "deletion" | "modification";

export interface DiffScrollMarker {
  readonly fileKey: string;
  /** Fractions of the scroll height, 0 at the top. */
  readonly start: number;
  readonly end: number;
  readonly kind: DiffScrollMarkerKind;
}

export interface DiffScrollMarkerFile {
  readonly fileKey: string;
  readonly fileDiff: FileDiffMetadata;
  readonly collapsed: boolean;
  /** Undefined while the viewer has not measured the file. */
  readonly top: number | undefined;
}

function markerKind(additions: number, deletions: number): DiffScrollMarkerKind {
  if (deletions === 0) return "addition";
  if (additions === 0) return "deletion";
  return "modification";
}

/**
 * Places each hunk on the scroll track by its share of its file's rendered lines. The viewer
 * does not report line positions outside its window, so a hunk's mark is proportional, which
 * expanded context can shift by a few pixels; a collapsed file shows one mark at its header.
 */
export function diffScrollMarkers(
  files: ReadonlyArray<DiffScrollMarkerFile>,
  scrollHeight: number,
  layout: { readonly split: boolean; readonly headerHeight: number },
): DiffScrollMarker[] {
  if (scrollHeight <= 0) return [];
  const markers: DiffScrollMarker[] = [];
  const measured = files.filter(
    (file): file is DiffScrollMarkerFile & { top: number } => file.top !== undefined,
  );
  for (const [index, file] of measured.entries()) {
    const bottom = measured[index + 1]?.top ?? scrollHeight;
    const { hunks } = file.fileDiff;
    if (file.collapsed || hunks.length === 0) {
      const additions = hunks.reduce((total, hunk) => total + hunk.additionLines, 0);
      const deletions = hunks.reduce((total, hunk) => total + hunk.deletionLines, 0);
      markers.push({
        fileKey: file.fileKey,
        start: file.top / scrollHeight,
        end: Math.min(bottom, file.top + layout.headerHeight) / scrollHeight,
        kind: markerKind(additions, deletions),
      });
      continue;
    }
    const bodyTop = file.top + layout.headerHeight;
    const bodyHeight = Math.max(0, bottom - bodyTop);
    const lineCount = (hunk: (typeof hunks)[number]) =>
      layout.split ? hunk.splitLineCount : hunk.unifiedLineCount;
    const totalLines = hunks.reduce((total, hunk) => total + lineCount(hunk), 0);
    if (totalLines === 0) continue;
    let linesBefore = 0;
    for (const hunk of hunks) {
      const count = lineCount(hunk);
      markers.push({
        fileKey: file.fileKey,
        start: (bodyTop + (bodyHeight * linesBefore) / totalLines) / scrollHeight,
        end: (bodyTop + (bodyHeight * (linesBefore + count)) / totalLines) / scrollHeight,
        kind: markerKind(hunk.additionLines, hunk.deletionLines),
      });
      linesBefore += count;
    }
  }
  return markers;
}

/** Stable across scroll renders, so a caller only re-renders when the layout really moved. */
export function diffScrollMarkersSignature(markers: ReadonlyArray<DiffScrollMarker>): string {
  return markers
    .map(
      (marker) =>
        `${marker.fileKey}:${marker.kind}:${marker.start.toFixed(4)}:${marker.end.toFixed(4)}`,
    )
    .join("|");
}
