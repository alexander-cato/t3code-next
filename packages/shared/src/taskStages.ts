import type { DeliveryStage, OrchestratorTask } from "@t3tools/contracts/orchestrators";

import {
  isWellKnownTaskStageKey,
  type TaskStage,
  WELL_KNOWN_TASK_STAGE_KEYS,
  type WellKnownTaskStageKey,
} from "@t3tools/contracts/taskStage";

import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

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

export function pullRequestProgress(links: ReadonlyArray<ThreadPullRequestLink>) {
  const open = links.some(
    (link) => link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed",
  );
  return { open, merged: !open && links.some((link) => link.snapshot?.state === "merged") };
}

/**
 * Facts set the floor: an open pull request is in review, a merged one or a settled chat is done,
 * and work that never started is queued. A report moves a task past that floor, never below it.
 */
export function taskStagePosition(
  facts: TaskStageFacts,
  stages: ReadonlyArray<TaskStage>,
): TaskStagePosition | null {
  const { open, merged } = pullRequestProgress(visibleThreadPullRequests(facts.pullRequests ?? []));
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

export const assignmentPullRequestId = (link: ThreadPullRequestLink) =>
  `${link.host}/${link.repository}#${link.number}`;

/** Links kept for watching someone else's work do not prove delivery of this task. */
export function taskPullRequests(
  chat: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly branch: string | null;
  },
  task?: OrchestratorTask,
) {
  const previous = task?.priorDelivery && new Set(task.priorDelivery.links);
  return visibleThreadPullRequests(chat.pullRequests ?? []).filter(
    (link) =>
      !link.reviewTarget &&
      !previous?.has(assignmentPullRequestId(link)) &&
      (link.source === "created" ||
        link.source === "manual" ||
        (chat.branch !== null && link.snapshot?.headBranch === chat.branch)),
  );
}

export function assignmentStage(stage: string | null | undefined, task?: OrchestratorTask) {
  return stage === task?.priorDelivery?.stage ? undefined : stage;
}

export function deliveryFacts(
  task: OrchestratorTask,
  chat?: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly branch: string | null;
    readonly stage?: string | null | undefined;
  },
) {
  const links = chat ? taskPullRequests(chat, task) : [];
  const { merged } = pullRequestProgress(links);
  const reached = new Set<DeliveryStage>(task.evidence.map((proof) => proof.stage));
  if (links.length > 0 && !merged) reached.delete("merged");
  if (merged) reached.add("merged");
  const reported = assignmentStage(chat?.stage, task);
  if (reported === "released") reached.add("released");
  if (reported === "done" || reached.size > 0) reached.add("implemented");
  const stage = (
    ["confirmed", "installed", "released", "merged", "verified", "implemented"] as const
  ).find((candidate) => reached.has(candidate));
  return {
    stage,
    complete: reached.has(task.outcome) && !task.dependsOn?.length,
    merged: reached.has("merged"),
  };
}
