import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { describe, expect, it } from "vite-plus/test";

import {
  delegatedWorkerAttentionByParent,
  delegatedWorkerAttentionOf,
  delegatedWorkerAttentionTitle,
  sameDelegatedWorkerAttention,
} from "./delegatedWorkerAttention.ts";

const environmentId = EnvironmentId.make("env");
type Shell = Parameters<typeof delegatedWorkerAttentionOf>[0];

function worker(
  id: string,
  attention: Shell["source"]["delegatedWorkerAttention"],
  overrides: Partial<Shell> = {},
): Shell {
  return {
    environmentId,
    id: ThreadId.make(id),
    title: id,
    archivedAt: null,
    deletedAt: null,
    lineage: {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
    } as Shell["lineage"],
    latestRun: attention ? ({ runId: attention.runId } as Shell["latestRun"]) : null,
    source: { delegatedWorkerAttention: attention },
    ...overrides,
  };
}

const attention = (
  run: string,
  reason: "starting" | "stalled" | "restart_unavailable",
  since: string,
) => ({
  runId: RunId.make(run),
  reason,
  since,
});

describe("delegatedWorkerAttentionOf", () => {
  it("names the worker, its parent, and the exact run", () => {
    expect(
      delegatedWorkerAttentionOf(
        worker("w", attention("run-1", "stalled", "2026-11-29T10:00:00Z")),
      ),
    ).toEqual({
      worker: { environmentId, threadId: "w" },
      workerTitle: "w",
      parent: { environmentId, threadId: "parent" },
      runId: "run-1",
      since: "2026-11-29T10:00:00Z",
      reason: "stalled",
    });
  });

  it("drops attention that no longer applies", () => {
    const flagged = attention("run-1", "stalled", "2026-11-29T10:00:00Z");
    expect(delegatedWorkerAttentionOf(worker("w", undefined))).toBeNull();
    expect(delegatedWorkerAttentionOf(worker("w", flagged, { archivedAt: "x" }))).toBeNull();
    expect(
      delegatedWorkerAttentionOf(
        worker("w", flagged, { latestRun: { runId: RunId.make("run-2") } as Shell["latestRun"] }),
      ),
    ).toBeNull();
    expect(
      delegatedWorkerAttentionOf(
        worker("w", flagged, {
          lineage: { rootThreadId: ThreadId.make("w"), parentThreadId: null } as Shell["lineage"],
        }),
      ),
    ).toBeNull();
  });
});

describe("delegatedWorkerAttentionByParent", () => {
  it("groups workers under their parent, longest waiting first", () => {
    const grouped = delegatedWorkerAttentionByParent([
      worker("late", attention("r2", "starting", "2026-11-29T11:00:00Z")),
      worker("early", attention("r1", "restart_unavailable", "2026-11-29T09:00:00Z")),
      worker("fine", undefined),
    ]);
    expect([...grouped.keys()]).toEqual(["env:parent"]);
    expect(grouped.get("env:parent")?.map((entry) => entry.workerTitle)).toEqual(["early", "late"]);
  });

  it("reads two snapshots with the same workers and causes as unchanged", () => {
    const shells = [worker("w", attention("r1", "stalled", "2026-11-29T09:00:00Z"))];
    const first = delegatedWorkerAttentionByParent(shells).get("env:parent")!;
    const second = delegatedWorkerAttentionByParent([...shells]).get("env:parent")!;
    expect(sameDelegatedWorkerAttention(first, second)).toBe(true);
    const restarted = delegatedWorkerAttentionByParent([
      worker("w", attention("r2", "stalled", "2026-11-29T09:00:00Z")),
    ]).get("env:parent")!;
    expect(sameDelegatedWorkerAttention(first, restarted)).toBe(false);
  });
});

it("says plainly when a worker cannot be restarted", () => {
  expect(delegatedWorkerAttentionTitle("restart_unavailable")).toBe("Worker stuck");
  expect(delegatedWorkerAttentionTitle("starting")).toBe("Worker has not started");
});
