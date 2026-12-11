import {
  isWellKnownTaskStageKey,
  type TaskStage,
  type ThreadPullRequestLink,
  WELL_KNOWN_TASK_STAGE_KEYS,
  type WellKnownTaskStageKey,
} from "@t3tools/contracts";

import { visibleThreadPullRequests } from "./threadPullRequests.ts";

/**
 * Every well-known stage, in its fixed order, with each custom stage kept after the well-known
 * stage it followed. Derivation compares positions, so the well-known order can never change.
 */
export function resolveTaskStages(configured: ReadonlyArray<TaskStage>): ReadonlyArray<TaskStage> {
  const byKey = new Map<string, TaskStage>();
  const following = new Map<WellKnownTaskStageKey | null, TaskStage[]>();
  let anchor: WellKnownTaskStageKey | null = null;
  for (const stage of configured) {
    if (byKey.has(stage.key)) continue;
    byKey.set(stage.key, stage);
    if (isWellKnownTaskStageKey(stage.key)) {
      anchor = stage.key;
    } else if (stage.label !== undefined) {
      following.set(anchor, [...(following.get(anchor) ?? []), stage]);
    }
  }
  return [
    ...(following.get(null) ?? []),
    ...WELL_KNOWN_TASK_STAGE_KEYS.flatMap((key) => [
      byKey.get(key) ?? { key },
      ...(following.get(key) ?? []),
    ]),
  ];
}

export interface TaskStageFacts {
  /** What the agent or user last reported. */
  readonly stage?: string | null | undefined;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly settled: boolean;
  readonly started: boolean;
}

export interface TaskStagePosition {
  readonly stage: TaskStage;
  /** 1-based among the stages the project shows. */
  readonly step: number;
  readonly steps: number;
  /** A merged pull request finished it, so `done` reads as merged. */
  readonly merged: boolean;
  readonly reportableStages: ReadonlyArray<TaskStage>;
}

/**
 * Facts set the floor: an open pull request is in review, a merged one or a settled chat is done,
 * and work that never started is queued. A report moves a task past that floor, never below it.
 */
export function taskStagePosition(
  facts: TaskStageFacts,
  stages: ReadonlyArray<TaskStage>,
): TaskStagePosition | null {
  const links = visibleThreadPullRequests(facts.pullRequests ?? []);
  const open = links.some(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  const merged = !open && links.some((link) => link.snapshot?.state === "merged");
  const floor: WellKnownTaskStageKey = open
    ? "review"
    : merged || facts.settled
      ? "done"
      : facts.started
        ? "planning"
        : "queued";
  const indexOf = (key: string) => stages.findIndex((stage) => stage.key === key);
  const floorIndex = indexOf(floor);
  const end = open ? indexOf("done") : stages.length;
  const reported = facts.stage == null ? -1 : indexOf(facts.stage);
  let index = reported >= floorIndex && reported < end ? reported : floorIndex;
  // A stage the project hides reads as the nearest earlier one it shows.
  while (index >= 0 && stages[index]!.hidden === true) index--;
  if (index < 0) return null;
  const stage = stages[index]!;
  const shown = stages.filter((candidate) => candidate.hidden !== true);
  return {
    stage,
    step: shown.indexOf(stage) + 1,
    steps: shown.length,
    merged,
    reportableStages: stages
      .slice(floorIndex, end)
      .filter((candidate) => candidate.hidden !== true),
  };
}
