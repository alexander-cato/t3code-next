import { preloadChunk } from "../../lib/chunkReloadGuard";

export const loadPullRequestDetailPanel = () =>
  import("../pullRequest/PullRequestDetailPanel").then((module) => ({
    default: module.PullRequestDetailPanel,
  }));

export const loadIssueDetailPanel = () =>
  import("../issue/IssueDetailPanel").then((module) => ({
    default: module.IssueDetailPanel,
  }));

export const loadThreadPullRequestsPanel = () =>
  import("../pullRequest/ThreadPullRequestsPanel").then((module) => ({
    default: module.ThreadPullRequestsPanel,
  }));

export function preloadPullRequestDetailPanel(): void {
  preloadChunk(loadPullRequestDetailPanel);
}

export function preloadIssueDetailPanel(): void {
  preloadChunk(loadIssueDetailPanel);
}

export function preloadThreadPullRequestsPanel(): void {
  preloadChunk(loadThreadPullRequestsPanel);
}
