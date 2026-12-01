import { cn } from "~/lib/utils";

import type { DiffScrollMarker } from "./diffFileNavigation";

const MARKER_CLASS = {
  addition: "bg-diff-addition-foreground/70",
  deletion: "bg-diff-deletion-foreground/70",
  modification: "bg-warning/70",
} as const;

/**
 * Where the changes sit along the scroll track, like an editor's overview ruler. It never takes
 * pointer events, so the scrollbar under it stays draggable.
 */
export function DiffScrollMarkers({ markers }: { markers: ReadonlyArray<DiffScrollMarker> }) {
  if (markers.length === 0) return null;
  return (
    <div
      aria-hidden="true"
      data-diff-scroll-markers
      className="pointer-events-none absolute inset-y-0 end-0 z-10 w-1"
    >
      {markers.map((marker) => (
        <span
          key={`${marker.fileKey}:${marker.start}`}
          className={cn("absolute inset-x-0 min-h-0.5 rounded-full", MARKER_CLASS[marker.kind])}
          style={{
            top: `${marker.start * 100}%`,
            height: `${Math.max(0, marker.end - marker.start) * 100}%`,
          }}
        />
      ))}
    </div>
  );
}
