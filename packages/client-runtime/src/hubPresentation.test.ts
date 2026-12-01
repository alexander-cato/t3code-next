import type { HubTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupHubTasks,
  hubBusyWorkerCount,
  hubFileNameFrom,
  hubTaskActions,
  hubTaskGroupNextCursor,
  isHubFileName,
  unseenHubTasks,
} from "./hubPresentation.ts";

function task(key: string, state: HubTask["state"], overrides: Partial<HubTask> = {}): HubTask {
  return {
    key,
    title: key,
    prompt: "Do the thing",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    state,
    workerThreadId: `worker-${key}`,
    runId: null,
    recoveryAttempts: 0,
    statusDetail: null,
    updatedAt: "2026-11-29T10:00:00.000Z",
    ...overrides,
  } as HubTask;
}

describe("groupHubTasks", () => {
  it("puts work that needs the user first and skips empty groups", () => {
    const groups = groupHubTasks([
      task("done", "completed"),
      task("todo", "todo"),
      task("blocked", "waiting_on_user"),
      task("running", "working"),
      task("starting", "dispatching"),
    ]);
    expect(groups.map((group) => group.id)).toEqual(["waiting", "working", "todo", "done"]);
    expect(groups[1]?.tasks.map((entry) => entry.key).toSorted()).toEqual(["running", "starting"]);
  });

  it("runs queued work oldest first and shows finished work newest first", () => {
    const groups = groupHubTasks([
      task("q-new", "queued", { updatedAt: "2026-11-29T10:05:00.000Z" }),
      task("q-old", "queued", { updatedAt: "2026-11-29T10:01:00.000Z" }),
      task("d-old", "failed", { updatedAt: "2026-11-29T10:01:00.000Z" }),
      task("d-new", "cancelled", { updatedAt: "2026-11-29T10:05:00.000Z" }),
    ]);
    expect(groups.find((group) => group.id === "queued")?.tasks.map((t) => t.key)).toEqual([
      "q-old",
      "q-new",
    ]);
    expect(groups.find((group) => group.id === "done")?.tasks.map((t) => t.key)).toEqual([
      "d-new",
      "d-old",
    ]);
  });
});

describe("hubTaskActions", () => {
  it("lets a to-do be queued, edited or cancelled", () => {
    expect(hubTaskActions(task("a", "todo"))).toEqual({
      queue: true,
      retry: false,
      stop: false,
      edit: true,
      cancel: true,
      openWorker: false,
    });
  });

  it("offers Retry and Stop for a stalled task, with or without a confirmed run", () => {
    expect(hubTaskActions(task("a", "waiting_on_user")).retry).toBe(true);
    const withRun = hubTaskActions(task("a", "waiting_on_user", { runId: "run-1" as never }));
    expect(withRun.retry).toBe(false);
    expect(withRun.openWorker).toBe(true);
    expect(
      hubTaskActions(task("a", "waiting_on_user", { runId: "run-1" as never, stalled: true })),
    ).toMatchObject({ retry: true, stop: true, openWorker: true });
    expect(hubTaskActions(task("a", "waiting_on_user", { stalled: false }))).toMatchObject({
      retry: false,
      stop: false,
    });
  });

  it("offers the worker chat only once a run exists", () => {
    expect(hubTaskActions(task("a", "dispatching")).openWorker).toBe(false);
    expect(hubTaskActions(task("a", "working", { runId: "run-1" as never })).openWorker).toBe(true);
  });
});

describe("hubBusyWorkerCount", () => {
  it("counts starting and working tasks", () => {
    expect(
      hubBusyWorkerCount([task("a", "working"), task("b", "dispatching"), task("c", "queued")]),
    ).toBe(2);
  });
});

describe("hubFileNameFrom", () => {
  it("turns a chat title into a library name the Hub accepts", () => {
    expect(hubFileNameFrom("Release Prep: v2!")).toBe("release-prep-v2");
    expect(hubFileNameFrom("Café notes")).toBe("cafe-notes");
    expect(isHubFileName(hubFileNameFrom("x".repeat(200)))).toBe(true);
    expect(hubFileNameFrom(`--${"A".repeat(63)} / B--`)).toBe("a".repeat(63));
    expect(hubFileNameFrom(`--${"A".repeat(64)} / B--`)).toBe("a".repeat(64));
  });

  it("falls back when nothing usable is left", () => {
    expect(hubFileNameFrom("🚀🚀")).toBe("hub");
    expect(hubFileNameFrom("")).toBe("hub");
    expect(hubFileNameFrom("--東京--", "project_notes")).toBe("project_notes");
  });
});

describe("hub task pages", () => {
  it("reads each group's cursor from its bucket", () => {
    const snapshot = {
      coordinatorThreadId: "coordinator",
      config: null,
      tasks: [],
      nextTaskCursors: {
        running: "r1",
        settled: "s1",
        queued: null,
        todo: null,
        waiting_on_user: null,
      },
    } as never;
    expect(hubTaskGroupNextCursor(snapshot, "working")).toBe("r1");
    expect(hubTaskGroupNextCursor(snapshot, "done")).toBe("s1");
    expect(hubTaskGroupNextCursor(snapshot, "queued")).toBeNull();
    expect(
      hubTaskGroupNextCursor(
        { ...(snapshot as object), nextTaskCursors: undefined } as never,
        "done",
      ),
    ).toBeNull();
  });

  it("drops tasks already shown, live or on an earlier page", () => {
    const page = [task("a", "completed"), task("b", "completed"), task("b", "completed")];
    expect(unseenHubTasks(page, new Set(["a"])).map((entry) => entry.key)).toEqual(["b"]);
  });
});
