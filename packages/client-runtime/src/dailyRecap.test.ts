import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildDailyRecap } from "./dailyRecap.ts";
import { inboxBucket, partitionInbox } from "./state/inboxBuckets.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("environment-1");
const now = "2026-11-29T18:00:00.000Z";
const utcDay = (iso: string) => iso.slice(0, 10);

function shell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  client: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const at = DateTime.makeUnsafe("2026-11-29T09:00:00.000Z");
  return {
    ...presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      title: id,
      createdAt: at,
      updatedAt: at,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
      ...overrides,
    }),
    ...client,
  };
}

const completed = { latestRunId: RunId.make("run:1"), status: "completed" } as const;

describe("inboxBucket", () => {
  it("sorts listed threads into waiting, running and review, and leaves the rest out", () => {
    const waiting = shell("waiting", completed, { hasPendingApprovals: true });
    const running = shell(
      "running",
      { latestRunId: RunId.make("run:2"), status: "running" },
      {
        runtime: {
          status: "running",
          activeRunId: RunId.make("run:2"),
          providerInstanceId: v2ThreadShell.providerInstanceId,
          providerName: null,
          lastError: null,
          updatedAt: now,
        },
      },
    );
    const review = shell("review", completed);
    const settled = shell("settled", { ...completed, settledOverride: "settled" });
    const archived = shell("archived", { ...completed, archivedAt: DateTime.makeUnsafe(now) });
    const sideChat = shell("side", {
      ...completed,
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: null,
        sideChat: true,
      },
    });
    const snoozed = shell("snoozed", completed, { snoozedUntil: "2026-11-30T09:00:00.000Z" });
    const idle = shell("idle");

    expect([waiting, running, review].map((thread) => inboxBucket(thread, now))).toEqual([
      "waiting",
      "running",
      "review",
    ]);
    for (const thread of [settled, archived, sideChat, snoozed, idle]) {
      expect(inboxBucket(thread, now)).toBeNull();
    }
    const buckets = partitionInbox([idle, review, waiting, running], now);
    expect(buckets.waiting.map((thread) => thread.id)).toEqual(["waiting"]);
    expect(buckets.running.map((thread) => thread.id)).toEqual(["running"]);
    expect(buckets.review.map((thread) => thread.id)).toEqual(["review"]);
  });
});

describe("buildDailyRecap", () => {
  it("lists the day's threads by project with wiki links, status and the latest answer", () => {
    const answer = {
      id: "message:1" as never,
      role: "assistant" as const,
      text: "Shipped the fix\nand the test.",
      updatedAt: DateTime.makeUnsafe("2026-11-29T10:00:00.000Z"),
    };
    const recap = buildDailyRecap({
      day: "2026-11-29",
      dayOf: utcDay,
      projectName: (thread) => (thread.id === "beta" ? "Beta" : "Alpha"),
      threads: [
        shell("Fix [login]", { ...completed, latestVisibleMessage: answer }),
        shell("beta", completed, { hasPendingUserInput: true }),
        shell("yesterday", {
          createdAt: DateTime.makeUnsafe("2026-11-28T09:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-11-28T09:00:00.000Z"),
        }),
      ],
    });
    expect(recap.threadCount).toBe(2);
    expect(recap.title).toBe("Recap for 2026-11-29");
    expect(recap.markdown).toBe(
      [
        "# Recap for 2026-11-29",
        "2 threads: 1 done, 1 waiting on you, 0 still running, 0 failed.",
        "## Alpha\n\n- [[Fix login]]: Done\n  > Shipped the fix and the test.",
        "## Beta\n\n- [[beta]]: Waiting on you",
      ].join("\n\n"),
    );
  });
});
