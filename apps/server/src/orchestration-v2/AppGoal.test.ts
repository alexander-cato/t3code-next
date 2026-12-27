import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  MAX_GOAL_CONTINUATIONS,
  appGoalAfterCommand,
  appGoalAfterContinuation,
} from "./AppGoal.ts";

it("pauses a goal the agent never reports done after the automatic turn limit", () => {
  const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, seconds));
  let goal = appGoalAfterCommand(null, { type: "set", objective: "ship it" }, at(0))!;
  for (let n = 1; n <= MAX_GOAL_CONTINUATIONS; n += 1) {
    const next = appGoalAfterContinuation(goal, at(n));
    assert.isTrue(next.continues);
    goal = next.goal;
  }
  const capped = appGoalAfterContinuation(goal, at(99));
  assert.isFalse(capped.continues);
  assert.include(capped.goal, {
    status: "paused",
    pauseReason: "turn_limit",
    continuations: MAX_GOAL_CONTINUATIONS,
  });
  const resumed = appGoalAfterCommand(capped.goal, { type: "resume" }, at(100))!;
  assert.include(resumed, { status: "active", timeUsedSeconds: 99 });
  assert.isUndefined(resumed.continuations);
  assert.isUndefined(resumed.pauseReason);
});
