import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2GoalCommand,
  OrchestrationV2GoalPauseReason,
  OrchestrationV2ProviderGoal,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

type Goal = OrchestrationV2ProviderGoal;

/** Turns in a row the agent reports blocked before the goal stops. */
const BLOCKED_GOAL_TURNS = 3;
/** Automatic turns before a goal the agent never reports done pauses. */
export const MAX_GOAL_CONTINUATIONS = 25;

/** Folds the running stretch into `timeUsedSeconds`. */
function stopClock(goal: Goal, now: DateTime.Utc): Goal {
  const { activeSince, ...rest } = goal;
  if (activeSince === undefined) return goal;
  const stretch = Math.max(
    0,
    Math.floor((DateTime.toEpochMillis(now) - Date.parse(activeSince)) / 1_000),
  );
  return { ...rest, timeUsedSeconds: (goal.timeUsedSeconds ?? 0) + stretch };
}

function withoutBlockedStreak(goal: Goal): Goal {
  const { blockedTurns: _turns, blockedRunId: _run, ...rest } = goal;
  return rest;
}

function stopGoal(goal: Goal, status: Goal["status"], now: DateTime.Utc): Goal {
  return { ...withoutBlockedStreak(stopClock(goal, now)), status };
}

/** Names one objective, so a report that arrives late cannot end the goal that replaced it. */
export function appGoalId(goal: Pick<Goal, "setAt" | "goalId">): string {
  return goal.goalId ?? Date.parse(goal.setAt ?? "1970-01-01T00:00:00.000Z").toString(36);
}

/** A goal CCode keeps that is being worked on, or that a usage limit interrupted. */
export function isOpenAppGoal(goal: Goal | null | undefined): goal is Goal {
  return goal?.appOwned === true && (goal.status === "active" || goal.status === "usage_limited");
}

/** A `/goal` control for the goal CCode keeps stays with it after a switch to a native-goal provider. */
export function controlsAppGoal(
  command: OrchestrationV2GoalCommand | null,
  goal: Goal | null | undefined,
): boolean {
  return command !== null && command.type !== "set" && goal?.appOwned === true;
}

/** The goal after a `/goal` command for the goal CCode keeps. Undefined leaves it as it is. */
export function appGoalAfterCommand(
  current: Goal | null | undefined,
  command: OrchestrationV2GoalCommand,
  now: DateTime.Utc,
  goalId?: string,
): Goal | null | undefined {
  switch (command.type) {
    case "set":
      return {
        objective: command.objective,
        status: "active",
        appOwned: true,
        ...(goalId === undefined ? {} : { goalId }),
        setAt: DateTime.formatIso(now),
        activeSince: DateTime.formatIso(now),
        timeUsedSeconds: 0,
      };
    case "show":
      return undefined;
    case "clear":
      return current == null ? undefined : null;
    case "pause":
      return pausedAppGoal(current, now);
    case "resume": {
      if (current == null || current.status === "active" || current.status === "complete") {
        return undefined;
      }
      const {
        continuations: _continuations,
        pauseReason: _reason,
        ...rest
      } = withoutBlockedStreak(current);
      return { ...rest, status: "active", activeSince: DateTime.formatIso(now) };
    }
  }
}

export function pausedAppGoal(
  current: Goal | null | undefined,
  now: DateTime.Utc,
  reason?: OrchestrationV2GoalPauseReason,
): Goal | undefined {
  if (!isOpenAppGoal(current)) return undefined;
  const paused = stopGoal(current, "paused", now);
  return reason === undefined ? paused : { ...paused, pauseReason: reason };
}

export function usageLimitedAppGoal(current: Goal, now: DateTime.Utc): Goal {
  return stopGoal(current, "usage_limited", now);
}

/** The goal as the turn that recovers from a usage limit starts. */
export function recoveredAppGoal(
  current: Goal | null | undefined,
  now: DateTime.Utc,
): Goal | undefined {
  return isOpenAppGoal(current) && current.status === "usage_limited"
    ? { ...current, status: "active", activeSince: DateTime.formatIso(now) }
    : undefined;
}

/**
 * The goal after the agent reports it achieved or blocked in `runId`. `previousRunId` is the run
 * that executed just before it. Undefined: no change.
 */
export function appGoalAfterReport(
  current: Goal | null | undefined,
  report: { readonly type: "achieve" | "block"; readonly runId: RunId; readonly note: string },
  previousRunId: RunId | undefined,
  now: DateTime.Utc,
): Goal | undefined {
  if (current?.appOwned !== true || current.status === "complete") return undefined;
  if (report.type === "achieve") {
    const { pauseReason: _reason, ...achieved } = stopGoal(current, "complete", now);
    return {
      ...achieved,
      achievedAt: DateTime.formatIso(now),
      lastCheck: report.note,
    };
  }
  if (current.status !== "active") return undefined;
  // Several reports in one turn count as one blocked turn.
  const blockedTurns =
    current.blockedRunId === report.runId
      ? (current.blockedTurns ?? 1)
      : (current.blockedRunId !== undefined && current.blockedRunId === previousRunId
          ? (current.blockedTurns ?? 0)
          : 0) + 1;
  if (blockedTurns >= BLOCKED_GOAL_TURNS) {
    return { ...stopGoal(current, "blocked", now), lastCheck: report.note };
  }
  return { ...current, blockedTurns, blockedRunId: report.runId, lastCheck: report.note };
}

/** The goal as another automatic turn starts, or paused once it used them all. */
export function appGoalAfterContinuation(
  current: Goal,
  now: DateTime.Utc,
): { readonly goal: Goal; readonly continues: boolean } {
  const continuations = (current.continuations ?? 0) + 1;
  if (continuations > MAX_GOAL_CONTINUATIONS) {
    return {
      goal: { ...stopGoal(current, "paused", now), pauseReason: "turn_limit" },
      continues: false,
    };
  }
  return {
    goal: {
      ...stopClock(current, now),
      status: "active",
      activeSince: DateTime.formatIso(now),
      continuations,
    },
    continues: true,
  };
}

/** The prompt for a goal turn. */
export function goalContinuationPrompt(
  goal: Pick<Goal, "objective" | "setAt" | "goalId">,
  phase?: "start",
): string {
  return `${phase === "start" ? "Work" : "Continue working"} toward the thread goal. Take the next useful step and verify results before claiming success. When the goal is achieved and verified, call t3_goal with the goal id, status "achieved" and a short summary. If an external blocker you cannot resolve stops all progress, call t3_goal with status "blocked" and name the blocker. Difficulty or unfinished work is not a blocker.

Goal id: ${appGoalId(goal)}
Goal: ${goal.objective}`;
}
