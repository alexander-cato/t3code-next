import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { expiredSideChatActivityAt } from "./SideChatExpiryService.ts";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

const parent = ThreadId.make("thread:parent");
const createdAt = DateTime.makeUnsafe("2026-11-29T10:00:00.000Z");
const createdMs = DateTime.toEpochMillis(createdAt);

const sideChat = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(ThreadId.make("thread:side"), { activeRunId: null }),
  status: "completed",
  createdAt,
  lineage: {
    rootThreadId: parent,
    parentThreadId: parent,
    relationshipToParent: null,
    sideChat: true,
  },
  ...overrides,
});

describe("expiredSideChatActivityAt", () => {
  it("expires an idle side chat once its last activity is older than the window", () => {
    const thread = sideChat();
    expect(expiredSideChatActivityAt(thread, createdMs + 29 * 60_000, 30)).toBeNull();
    expect(expiredSideChatActivityAt(thread, createdMs + 30 * 60_000, 30)).toBe(createdMs);
  });

  it("measures from the latest message or run", () => {
    const completedAt = DateTime.makeUnsafe("2026-11-29T11:00:00.000Z");
    const thread = sideChat({ latestRunCompletedAt: completedAt });
    expect(expiredSideChatActivityAt(thread, createdMs + 60 * 60_000, 30)).toBeNull();
    expect(expiredSideChatActivityAt(thread, createdMs + 90 * 60_000, 30)).toBe(
      DateTime.toEpochMillis(completedAt),
    );
  });

  it("keeps main threads, archived side chats, and side chats that are still working", () => {
    const later = createdMs + 24 * 60 * 60_000;
    expect(
      expiredSideChatActivityAt(
        sideChat({
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        }),
        later,
        30,
      ),
    ).toBeNull();
    expect(expiredSideChatActivityAt(sideChat({ archivedAt: createdAt }), later, 30)).toBeNull();
    expect(expiredSideChatActivityAt(sideChat({ status: "running" }), later, 30)).toBeNull();
    expect(
      expiredSideChatActivityAt(
        sideChat({ activeRunId: RunId.make("run:1"), activityRunStatus: "running" }),
        later,
        30,
      ),
    ).toBeNull();
  });
});
