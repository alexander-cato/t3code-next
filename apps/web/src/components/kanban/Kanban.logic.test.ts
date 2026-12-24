import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  buildKanbanColumns,
  delegatedThreadKeys,
  delegatedThreadState,
  KANBAN_DONE_LIMIT,
  withoutDelegatedThreads,
} from "./Kanban.logic";

const environmentId = EnvironmentId.make("environment-local");
const now = "2026-11-30T18:00:00.000Z";
const completed = { latestRunId: RunId.make("run-1"), status: "completed" } as const;

function shell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  client: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  return {
    ...presentThreadShell(environmentId, {
      ...makeThreadFixture({ id: threadId }).source,
      title: id,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      ...overrides,
    }),
    ...client,
  };
}

describe("buildKanbanColumns", () => {
  it("puts work awaiting the user before running work, then review and settled threads", () => {
    const waiting = shell("waiting", completed, { hasPendingApprovals: true });
    const running = shell(
      "running",
      { latestRunId: RunId.make("run-2"), status: "running" },
      {
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-2"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: null,
          lastError: null,
          updatedAt: now,
        },
      },
    );
    const review = shell("review", completed);
    const olderDone = shell("older-done", {
      ...completed,
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-11-29T09:00:00.000Z"),
    });
    const newerDone = shell("newer-done", {
      ...completed,
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-11-30T09:00:00.000Z"),
    });
    const archivedDone = shell("archived-done", {
      ...completed,
      settledOverride: "settled",
      archivedAt: DateTime.makeUnsafe(now),
    });

    const columns = buildKanbanColumns(
      [running, olderDone, review, archivedDone, waiting, newerDone],
      now,
    );

    expect(columns.inProgress.map(({ thread, awaitingUser }) => [thread.id, awaitingUser])).toEqual(
      [
        ["waiting", true],
        ["running", false],
      ],
    );
    expect(columns.review.map((thread) => thread.id)).toEqual(["review"]);
    expect(columns.done.map((thread) => thread.id)).toEqual(["newer-done", "older-done"]);
    expect(columns.doneCount).toBe(2);
  });

  it("caps the done column but still counts every settled thread", () => {
    const settled = Array.from({ length: KANBAN_DONE_LIMIT + 5 }, (_, index) =>
      shell(`done-${index}`, { ...completed, settledOverride: "settled" }),
    );
    const columns = buildKanbanColumns(settled, now);
    expect(columns.done).toHaveLength(KANBAN_DONE_LIMIT);
    expect(columns.doneCount).toBe(KANBAN_DONE_LIMIT + 5);
  });

  it("shows a chat a to-do was delegated to on the to-do's card, not as its own card", () => {
    const delegated = shell("delegated", completed, { hasPendingApprovals: true });
    const other = shell("other", completed);
    const todos = [{ environmentId, threadId: ThreadId.make("delegated") }];

    const columns = buildKanbanColumns(
      withoutDelegatedThreads([delegated, other], delegatedThreadKeys(todos)),
      now,
    );
    expect(columns.inProgress).toEqual([]);
    expect(columns.review.map((thread) => thread.id)).toEqual(["other"]);
    expect(delegatedThreadState(delegated, false, now)).toBe("waiting");
    expect(delegatedThreadState(null, true, now)).toBe("unsent");
    expect(delegatedThreadState(null, false, now)).toBeNull();
  });
});
