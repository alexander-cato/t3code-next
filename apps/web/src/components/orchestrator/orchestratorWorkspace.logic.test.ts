import type { ProjectStanding } from "@t3tools/client-runtime/orchestrator-presentation";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  canSettleOrchestratorChat,
  categorizeContextFiles,
  chatActivityTimestamp,
  chatAttentionReason,
  chatPullRequestPill,
  isMarkdownContextPath,
  missingStandardContextFiles,
  partitionOrchestratorChats,
} from "./orchestratorWorkspace.logic";

describe("orchestratorWorkspace.logic", () => {
  it("resolves chat attention reason in priority order", () => {
    expect(
      chatAttentionReason(
        makeThreadFixture({
          hasPendingApprovals: true,
          hasPendingUserInput: true,
          hasActionableProposedPlan: true,
          interactionMode: "plan",
          pendingGuestMessageCount: 2,
        }),
      ),
    ).toBe("approval");

    expect(
      chatAttentionReason(
        makeThreadFixture({
          pendingSubagentRequest: "approval",
          hasPendingUserInput: true,
        }),
      ),
    ).toBe("approval");

    expect(
      chatAttentionReason(
        makeThreadFixture({
          hasPendingUserInput: true,
          hasActionableProposedPlan: true,
          interactionMode: "plan",
        }),
      ),
    ).toBe("question");

    expect(
      chatAttentionReason(
        makeThreadFixture({
          pendingSubagentRequest: "user_input",
        }),
      ),
    ).toBe("question");

    expect(
      chatAttentionReason(
        makeThreadFixture({
          interactionMode: "plan",
          hasActionableProposedPlan: true,
        }),
      ),
    ).toBe("plan");

    expect(
      chatAttentionReason(
        makeThreadFixture({
          interactionMode: "default",
          hasActionableProposedPlan: true,
        }),
      ),
    ).toBeNull();

    expect(
      chatAttentionReason(
        makeThreadFixture({
          pendingGuestMessageCount: 1,
        }),
      ),
    ).toBe("guest");

    expect(chatAttentionReason(makeThreadFixture())).toBeNull();
  });

  it("extracts pull request pill from pullRequests snapshot or legacy links", () => {
    const withSnapshot = makeThreadFixture({
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
          source: "created",
          linkedAt: "2026-12-08T10:00:00.000Z",
          snapshot: {
            state: "open",
            title: "Upgrade orchestrator workspace",
            headBranch: "fork-work/orchestrator-workspace-ui",
            baseBranch: "main",
            isDraft: true,
            updatedAt: "2026-12-08T10:05:00.000Z",
            syncedAt: "2026-12-08T10:05:00.000Z",
          },
          stack: null,
        },
      ],
    });
    expect(chatPullRequestPill(withSnapshot)).toEqual({
      number: 42,
      state: "open",
      isDraft: true,
      title: "Upgrade orchestrator workspace",
      url: "https://github.com/acme/app/pull/42",
      repository: "acme/app",
      host: "github.com",
    });

    const withLinked = makeThreadFixture({
      linkedPullRequest: {
        projectId: ProjectId.make("project-1"),
        repository: "acme/app",
        number: 77,
        url: "https://github.com/acme/app/pull/77",
      },
    });
    expect(chatPullRequestPill(withLinked)).toEqual({
      number: 77,
      state: null,
      isDraft: false,
      title: null,
      url: "https://github.com/acme/app/pull/77",
      repository: "acme/app",
    });

    const withBranch = makeThreadFixture({
      branchPullRequest: {
        projectId: ProjectId.make("project-1"),
        repository: "acme/app",
        number: 99,
        url: "https://github.com/acme/app/pull/99",
      },
    });
    expect(chatPullRequestPill(withBranch)?.number).toBe(99);
    expect(chatPullRequestPill(makeThreadFixture())).toBeNull();
  });

  it("partitions orchestrator agents vs other project chats across filters", () => {
    const agentWaiting = makeThreadFixture({ id: ThreadId.make("a-wait"), title: "Agent waiting" });
    const agentIdle = makeThreadFixture({ id: ThreadId.make("a-idle"), title: "Agent idle" });
    const otherWaiting = makeThreadFixture({ id: ThreadId.make("o-wait"), title: "Other waiting" });
    const otherIdle = makeThreadFixture({ id: ThreadId.make("o-idle"), title: "Other idle" });

    const chats: ProjectStanding["chats"] = {
      "needs-you": [agentWaiting, otherWaiting],
      failed: [],
      working: [],
      idle: [agentIdle, otherIdle],
    };
    const isAgent = (chat: { readonly id: ThreadId }) => chat.id.startsWith("a-");

    const all = partitionOrchestratorChats(chats, isAgent, "all");
    expect(all.counts).toEqual({ all: 4, agents: 2, needsYou: 2 });
    expect(
      all.agentGroups.map((group) => [group.state, group.entries.map((e) => e.chat.id)]),
    ).toEqual([
      ["needs-you", ["a-wait"]],
      ["idle", ["a-idle"]],
    ]);
    expect(all.otherChats.map((entry) => [entry.state, entry.chat.id])).toEqual([
      ["needs-you", "o-wait"],
      ["idle", "o-idle"],
    ]);

    const agentsOnly = partitionOrchestratorChats(chats, isAgent, "agents");
    expect(agentsOnly.agentGroups).toHaveLength(2);
    expect(agentsOnly.otherChats).toHaveLength(0);

    const needsYouOnly = partitionOrchestratorChats(chats, isAgent, "needs-you");
    expect(needsYouOnly.agentGroups.map((g) => g.state)).toEqual(["needs-you"]);
    expect(needsYouOnly.otherChats.map((entry) => entry.chat.id)).toEqual(["o-wait"]);
  });

  it("determines settle eligibility and activity timestamps", () => {
    const unsettled = makeThreadFixture({ settledOverride: null });
    const settled = makeThreadFixture({ settledOverride: "settled" });
    expect(canSettleOrchestratorChat(unsettled, "idle")).toBe(true);
    expect(canSettleOrchestratorChat(unsettled, "failed")).toBe(true);
    expect(canSettleOrchestratorChat(unsettled, "working")).toBe(false);
    expect(canSettleOrchestratorChat(unsettled, "needs-you")).toBe(false);
    expect(canSettleOrchestratorChat(settled, "idle")).toBe(false);

    expect(
      chatActivityTimestamp(
        makeThreadFixture({
          createdAt: "2026-12-08T01:00:00.000Z",
          updatedAt: "2026-12-08T02:00:00.000Z",
          latestUserMessageAt: "2026-12-08T03:00:00.000Z",
          latestRun: {
            runId: RunId.make("run-1"),
            status: "completed",
            requestedAt: "2026-12-08T03:00:00.000Z",
            startedAt: "2026-12-08T03:00:01.000Z",
            completedAt: "2026-12-08T04:00:00.000Z",
            assistantMessageId: null,
          },
        }),
      ),
    ).toBe("2026-12-08T04:00:00.000Z");
  });

  it("categorizes orchestrator context files and identifies markdown and missing standard files", () => {
    const files = [
      { path: "custom.txt", updatedAt: "2026-12-08T01:00:00.000Z" },
      { path: "workflows/verify.md", updatedAt: "2026-12-08T02:00:00.000Z" },
      { path: "notes.md", updatedAt: "2026-12-08T03:00:00.000Z" },
    ];
    const categorized = categorizeContextFiles(files);
    expect(categorized.standard.map((f) => f.path)).toEqual(["notes.md"]);
    expect(categorized.workflows.map((f) => f.path)).toEqual(["workflows/verify.md"]);
    expect(categorized.other.map((f) => f.path)).toEqual(["custom.txt"]);
    expect(missingStandardContextFiles(files)).toEqual(["preferences.md"]);
    expect(isMarkdownContextPath("notes.md")).toBe(true);
    expect(isMarkdownContextPath("README.MDX")).toBe(true);
    expect(isMarkdownContextPath("config.json")).toBe(false);
  });
});
