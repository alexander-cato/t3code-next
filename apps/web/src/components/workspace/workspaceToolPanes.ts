import { createContext, type RefObject } from "react";

import type { RightPanelSurface } from "../../rightPanelStore";
import type { WorkspaceTool } from "../../workspacePaneTree";

export type WorkspaceToolSurface = Extract<RightPanelSurface, { kind: WorkspaceTool }>;

export function canSplitSurface(surface: RightPanelSurface): surface is WorkspaceToolSurface {
  return (
    surface.kind === "diff" ||
    surface.kind === "terminal" ||
    (surface.kind === "preview" && surface.resourceId !== null)
  );
}

export const WorkspaceToolPanesContext = createContext<{
  readonly targets: ReadonlyMap<string, HTMLDivElement>;
  readonly container: RefObject<HTMLDivElement | null>;
} | null>(null);
