import { preloadChunk } from "../../lib/chunkReloadGuard";
import type { RightPanelSurface } from "../../rightPanelStore";
import {
  preloadIssueDetailPanel,
  preloadPullRequestDetailPanel,
  preloadThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";

// Kept out of rightPanelSurfacePreload, which epub-preview.html also bundles: this import() there
// would split modules it shares with the app into extra startup chunks.
export const loadProjectPullRequestsPanel = () =>
  import("../pullRequest/ProjectPullRequestsPanel").then((module) => ({
    default: module.ProjectPullRequestsPanel,
  }));

export function preloadProjectPullRequestsPanel(): void {
  preloadChunk(loadProjectPullRequestsPanel);
}

export function preloadRightPanelSurface(kind: RightPanelSurface["kind"]): void {
  switch (kind) {
    case "pull-request":
      preloadPullRequestDetailPanel();
      return;
    case "issue":
      preloadIssueDetailPanel();
      return;
    case "pull-requests":
      preloadThreadPullRequestsPanel();
      return;
    case "project-pull-requests":
      preloadProjectPullRequestsPanel();
      return;
    default:
      return;
  }
}
