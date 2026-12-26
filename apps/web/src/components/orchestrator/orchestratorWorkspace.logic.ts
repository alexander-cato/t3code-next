import { ownThreadPullRequests } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { OrchestratorContextFile } from "@t3tools/contracts/orchestrators";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import { threadPullRequestPanelTarget } from "../pullRequest/pullRequestDetail.logic";

export interface ChatPullRequestPill {
  readonly number: number;
  readonly state: PullRequestState | null;
  readonly isDraft: boolean;
  readonly title: string | null;
  readonly target: NonNullable<ReturnType<typeof threadPullRequestPanelTarget>>;
}

export function chatPullRequestPill(
  chat: Pick<
    EnvironmentThreadShell,
    "projectId" | "pullRequests" | "branch" | "linkedPullRequest" | "branchPullRequest"
  >,
  selected?: ThreadPullRequestLink,
): ChatPullRequestPill | null {
  const own = { ...chat, pullRequests: ownThreadPullRequests(chat) };
  const target = threadPullRequestPanelTarget(
    selected === undefined ? own : { projectId: chat.projectId, pullRequests: [selected] },
  );
  if (target === null) return null;
  const snapshot = (selected ?? resolveThreadCurrentPullRequestLink(own.pullRequests))?.snapshot;
  return {
    number: target.number,
    state: snapshot?.state ?? null,
    isDraft: snapshot?.isDraft ?? false,
    title: snapshot?.title ?? null,
    target,
  };
}

export function chatActivityTimestamp(
  chat: Pick<
    EnvironmentThreadShell,
    "latestRun" | "latestUserMessageAt" | "updatedAt" | "createdAt"
  >,
): string {
  return (
    chat.latestRun?.completedAt ?? chat.latestUserMessageAt ?? chat.updatedAt ?? chat.createdAt
  );
}

const STANDARD_CONTEXT_FILES = ["notes.md", "preferences.md"] as const;
export type StandardContextFilePath = (typeof STANDARD_CONTEXT_FILES)[number];

function isStandardContextFile(path: string): path is StandardContextFilePath {
  return path === "notes.md" || path === "preferences.md";
}

export function isMarkdownContextPath(path: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

export function standardContextFileTemplate(path: StandardContextFilePath): string {
  return path === "notes.md" ? "# Notes\n\n" : "# Preferences\n\n";
}

export function missingStandardContextFiles(
  files: ReadonlyArray<Pick<OrchestratorContextFile, "path">>,
): ReadonlyArray<StandardContextFilePath> {
  const existing = new Set(files.map((file) => file.path));
  return STANDARD_CONTEXT_FILES.filter((path) => !existing.has(path));
}

export function categorizeContextFiles<T extends Pick<OrchestratorContextFile, "path">>(
  files: ReadonlyArray<T>,
): {
  readonly standard: ReadonlyArray<T>;
  readonly workflows: ReadonlyArray<T>;
  readonly other: ReadonlyArray<T>;
} {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const standard: T[] = [];
  for (const standardPath of STANDARD_CONTEXT_FILES) {
    const match = byPath.get(standardPath);
    if (match !== undefined) standard.push(match);
  }
  const workflows: T[] = [];
  const other: T[] = [];
  for (const file of files) {
    if (isStandardContextFile(file.path)) continue;
    if (file.path.startsWith("workflows/")) {
      workflows.push(file);
    } else {
      other.push(file);
    }
  }
  return { standard, workflows, other };
}
