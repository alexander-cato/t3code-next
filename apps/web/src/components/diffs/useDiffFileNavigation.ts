import type { CodeViewScrollTarget, FileDiffMetadata } from "@pierre/diffs";
import { useState } from "react";

import {
  adjacentDiffFileKey,
  type DiffScrollMarker,
  diffScrollMarkers,
  diffScrollMarkersSignature,
} from "./diffFileNavigation";

interface NavigationViewer {
  getScrollTop(): number;
  getScrollHeight(): number;
  getTopForItem(id: string): number | undefined;
}

interface NavigationHandle {
  getInstance(): NavigationViewer | undefined;
  scrollTo(target: CodeViewScrollTarget): void;
}

export interface DiffNavigationFile {
  readonly fileKey: string;
  readonly fileDiff: FileDiffMetadata;
  readonly collapsed: boolean;
}

// The styled viewer's sticky file header; see StyledDiffCodeView's itemMetrics.
const DIFF_HEADER_HEIGHT = 32;

/**
 * Next/previous changed file and the scroll track's change marks. `attach` is the viewer's ref
 * and `flush` its post-render handler; marks are measured at most once a frame and only re-render
 * the panel when the layout moved, so scrolling alone costs no React work.
 */
export function createDiffFileNavigation(onMarkersChange: (markers: DiffScrollMarker[]) => void) {
  let handle: NavigationHandle | null = null;
  let files: ReadonlyArray<DiffNavigationFile> = [];
  let split = false;
  let signature = "";
  let frame: number | null = null;

  const measure = () => {
    frame = null;
    const viewer = handle?.getInstance();
    if (!viewer) return;
    const markers = diffScrollMarkers(
      files.map((file) => ({ ...file, top: viewer.getTopForItem(file.fileKey) })),
      viewer.getScrollHeight(),
      { split, headerHeight: DIFF_HEADER_HEIGHT },
    );
    const next = diffScrollMarkersSignature(markers);
    if (next === signature) return;
    signature = next;
    onMarkersChange(markers);
  };
  const flush = () => {
    if (frame !== null) return;
    frame = requestAnimationFrame(measure);
  };
  const offsets = (viewer: NavigationViewer) =>
    files.flatMap((file) => {
      const top = viewer.getTopForItem(file.fileKey);
      return top === undefined ? [] : [{ fileKey: file.fileKey, top }];
    });

  return {
    update(nextFiles: ReadonlyArray<DiffNavigationFile>, nextSplit: boolean) {
      files = nextFiles;
      split = nextSplit;
    },
    attach(next: NavigationHandle | null) {
      handle = next;
      if (next === null && frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      if (next !== null) flush();
    },
    flush,
    /** Scrolls to the next or previous file and returns its key, or null at either end. */
    step(direction: "next" | "previous"): string | null {
      const viewer = handle?.getInstance();
      if (!handle || !viewer) return null;
      const fileKey = adjacentDiffFileKey(offsets(viewer), viewer.getScrollTop(), direction);
      if (fileKey !== null) handle.scrollTo({ type: "item", id: fileKey, align: "start" });
      return fileKey;
    },
  };
}

export function useDiffFileNavigation(
  files: ReadonlyArray<DiffNavigationFile>,
  split: boolean,
): {
  readonly navigation: ReturnType<typeof createDiffFileNavigation>;
  readonly markers: ReadonlyArray<DiffScrollMarker>;
} {
  const [markers, setMarkers] = useState<ReadonlyArray<DiffScrollMarker>>([]);
  const [navigation] = useState(() => createDiffFileNavigation(setMarkers));
  navigation.update(files, split);
  return { navigation, markers };
}
