import type { ProjectStanding } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { OrchestratorContextFile, PullRequestState } from "@t3tools/contracts";
import { msg } from "gt-react";

import { OPEN_CHAT_STATES, type OpenChatState } from "../sidebar/SidebarOrchestrators.logic";

export type ChatAttentionReason = "approval" | "question" | "plan" | "guest";

export const CHAT_ATTENTION_LABELS = {
  approval: msg("Approval", { $context: "badge: agent is waiting for user approval" }),
  question: msg("Question", { $context: "badge: agent asked the user a question" }),
  plan: msg("Plan ready", { $context: "badge: agent proposed a plan awaiting review" }),
  guest: msg("Guest message", { $context: "badge: guest message waiting for owner review" }),
} as const satisfies Record<ChatAttentionReason, unknown>;

export function chatAttentionReason(
  chat: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "interactionMode"
    | "hasActionableProposedPlan"
  >,
): ChatAttentionReason | null {
  if (chat.hasPendingApprovals || chat.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (chat.hasPendingUserInput || chat.pendingSubagentRequest === "user_input") {
    return "question";
  }
  if (chat.interactionMode === "plan" && chat.hasActionableProposedPlan) {
    return "plan";
  }
  if ((chat.pendingGuestMessageCount ?? 0) > 0) {
    return "guest";
  }
  return null;
}

export interface ChatPullRequestPill {
  readonly number: number;
  readonly state: PullRequestState | null;
  readonly isDraft: boolean;
  readonly title: string | null;
  readonly url: string;
  readonly repository: string;
  readonly host?: string;
}

export function chatPullRequestPill(
  chat: Pick<EnvironmentThreadShell, "pullRequests" | "linkedPullRequest" | "branchPullRequest">,
): ChatPullRequestPill | null {
  const current = resolveThreadCurrentPullRequestLink(chat.pullRequests ?? []);
  if (current !== null) {
    return {
      number: current.number,
      state: current.snapshot?.state ?? null,
      isDraft: current.snapshot?.isDraft ?? false,
      title: current.snapshot?.title ?? null,
      url: current.url,
      repository: current.repository,
      host: current.host,
    };
  }
  const fallback = chat.linkedPullRequest ?? chat.branchPullRequest ?? null;
  if (fallback !== null) {
    return {
      number: fallback.number,
      state: null,
      isDraft: false,
      title: null,
      url: fallback.url,
      repository: fallback.repository,
    };
  }
  return null;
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

export function canSettleOrchestratorChat(
  chat: Pick<EnvironmentThreadShell, "settledOverride">,
  state: OpenChatState,
): boolean {
  return (state === "idle" || state === "failed") && chat.settledOverride !== "settled";
}

export type OrchestratorChatsFilter = "all" | "agents" | "needs-you";

export interface OrchestratorChatEntry {
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly isAgent: boolean;
}

export interface PartitionedOrchestratorChats {
  readonly agentGroups: ReadonlyArray<{
    readonly state: OpenChatState;
    readonly entries: ReadonlyArray<OrchestratorChatEntry>;
  }>;
  readonly otherChats: ReadonlyArray<OrchestratorChatEntry>;
  readonly counts: {
    readonly all: number;
    readonly agents: number;
    readonly needsYou: number;
  };
}

export function partitionOrchestratorChats(
  chats: ProjectStanding["chats"],
  isAgent: (chat: EnvironmentThreadShell) => boolean,
  filter: OrchestratorChatsFilter,
): PartitionedOrchestratorChats {
  let allCount = 0;
  let agentsCount = 0;
  let needsYouCount = 0;

  const agentGroups: Array<{
    readonly state: OpenChatState;
    readonly entries: OrchestratorChatEntry[];
  }> = [];
  const otherChats: OrchestratorChatEntry[] = [];

  for (const state of OPEN_CHAT_STATES) {
    const stateChats = chats[state];
    const groupAgents: OrchestratorChatEntry[] = [];
    for (const chat of stateChats) {
      const owned = isAgent(chat);
      allCount += 1;
      if (owned) agentsCount += 1;
      if (state === "needs-you") needsYouCount += 1;

      if (filter === "needs-you" && state !== "needs-you") continue;
      if (owned) {
        groupAgents.push({ chat, state, isAgent: true });
      } else if (filter !== "agents") {
        otherChats.push({ chat, state, isAgent: false });
      }
    }
    if (groupAgents.length > 0) {
      agentGroups.push({ state, entries: groupAgents });
    }
  }

  return {
    agentGroups,
    otherChats,
    counts: {
      all: allCount,
      agents: agentsCount,
      needsYou: needsYouCount,
    },
  };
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
