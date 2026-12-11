import type { TaskStage, ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveTaskStages, taskStagePosition } from "./taskStages.ts";

const pr = (state: "open" | "merged" | "closed") =>
  ({ source: "agent", snapshot: { state } }) as unknown as ThreadPullRequestLink;
const keyOf = (stages: ReadonlyArray<TaskStage>) => stages.map((stage) => stage.key);
const defaults = resolveTaskStages([]);
const started = { settled: false, started: true };

describe("resolveTaskStages", () => {
  it("keeps the well-known order and each custom stage after the stage it followed", () => {
    const stages = resolveTaskStages([
      { key: "design", label: "Design" },
      { key: "done" },
      { key: "testing", hidden: true },
      { key: "qa", label: "QA" },
      { key: "unnamed" },
    ]);
    expect(keyOf(stages)).toEqual([
      "design",
      "queued",
      "planning",
      "building",
      "testing",
      "qa",
      "review",
      "done",
      "released",
    ]);
    expect(stages.find((stage) => stage.key === "testing")?.hidden).toBe(true);
  });
});

describe("taskStagePosition", () => {
  it("derives the floor from facts when nothing is reported", () => {
    expect(taskStagePosition({ settled: false, started: false }, defaults)?.stage.key).toBe(
      "queued",
    );
    expect(taskStagePosition(started, defaults)?.stage.key).toBe("planning");
    expect(taskStagePosition({ ...started, pullRequests: [pr("open")] }, defaults)).toMatchObject({
      stage: { key: "review" },
      step: 5,
      steps: 7,
      merged: false,
    });
    expect(taskStagePosition({ ...started, pullRequests: [pr("merged")] }, defaults)).toMatchObject(
      { stage: { key: "done" }, merged: true },
    );
    expect(taskStagePosition({ settled: true, started: true }, defaults)).toMatchObject({
      stage: { key: "done" },
      merged: false,
    });
  });

  it("moves past the floor on a report but never below it", () => {
    expect(taskStagePosition({ ...started, stage: "testing" }, defaults)?.stage.key).toBe(
      "testing",
    );
    const open = { ...started, pullRequests: [pr("open")] };
    expect(taskStagePosition({ ...open, stage: "building" }, defaults)?.stage.key).toBe("review");
    // An open pull request is not done, whatever an earlier report said.
    expect(taskStagePosition({ ...open, stage: "done" }, defaults)?.stage.key).toBe("review");
    const stages = resolveTaskStages([
      { key: "review" },
      { key: "handoff", label: "Handoff" },
      { key: "done" },
      { key: "rollout", label: "Rollout" },
    ]);
    expect(taskStagePosition({ ...open, stage: "rollout" }, stages)).toMatchObject({
      stage: { key: "review" },
      reportableStages: [{ key: "review" }, { key: "handoff" }],
    });
    expect(
      taskStagePosition({ ...started, pullRequests: [pr("merged")], stage: "released" }, defaults)
        ?.stage.key,
    ).toBe("released");
    expect(taskStagePosition({ ...started, stage: "gone" }, defaults)?.stage.key).toBe("planning");
  });

  it("shows a hidden stage as the nearest earlier one and counts only shown stages", () => {
    const stages = resolveTaskStages([
      { key: "queued", hidden: true },
      { key: "testing", hidden: true },
      { key: "released", hidden: true },
    ]);
    expect(taskStagePosition({ ...started, stage: "testing" }, stages)).toMatchObject({
      stage: { key: "building" },
      step: 2,
      steps: 4,
    });
    expect(taskStagePosition({ settled: false, started: false }, stages)).toBeNull();
  });
});
