import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const CONTINUES = /Continue working toward the thread goal/;

const goalIs = (threadId: ThreadId, expected: Partial<OrchestrationV2ProviderGoal> | null) =>
  Story.projection(threadId, ({ thread }: OrchestrationV2ThreadProjection) => {
    if (expected === null) assert.isNull(thread.goal ?? null);
    else assert.include(thread.goal, expected);
  });

/** Starts a goal as the first turn of a new thread. */
const goalTurn = (threadId: ThreadId) => [
  Story.when(Thread.create(threadId)),
  Story.when(Thread.send(threadId, "/goal all tests pass")),
  ...Story.turnStarts(threadId, /Work toward the thread goal[\s\S]*Goal: all tests pass/),
  goalIs(threadId, { objective: "all tests pass", status: "active", appOwned: true }),
];

const goalContinues = (threadId: ThreadId) => [
  Story.emit(Provider.turnCompleted(threadId)),
  ...Story.turnStarts(threadId, CONTINUES),
];

describe("Spec: goals on providers without native goals", () => {
  const story = Story.make({ name: "thread-goals", providers: { cursor: { driver: "cursor" } } });

  it.effect("continues after clean turns until the agent reports the goal achieved", () => {
    const t1 = Thread.ref("goal-achieved");
    return story(
      ...goalTurn(t1),
      ...goalContinues(t1),
      goalIs(t1, { status: "active", continuations: 1 }),
      Story.when(Thread.reportGoal(t1, "achieve", "All 42 tests pass.")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
      goalIs(t1, { status: "complete", lastCheck: "All 42 tests pass." }),
    );
  });

  it.effect("stops after three blocked turns in a row, in the order turns ran", () => {
    const t1 = Thread.ref("goal-blocked");
    const block = Story.when(Thread.reportGoal(t1, "block", "CI is down"));
    return story(
      ...goalTurn(t1),
      block,
      ...goalContinues(t1),
      // A turn without a report breaks the streak, and repeats in one turn count once.
      ...goalContinues(t1),
      block,
      block,
      goalIs(t1, { status: "active", blockedTurns: 1 }),

      // Reordered messages run against their ordinals; their blocked turns still count.
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.when(Thread.reorderQueued(t1, 1, 0)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "third"),
      block,
      goalIs(t1, { status: "active", blockedTurns: 2 }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second"),
      block,
      goalIs(t1, { status: "blocked", lastCheck: "CI is down" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed", "completed", "completed"]),
    );
  });

  it.effect("Stop pauses the goal, even when its turn still completes", () => {
    const t1 = Thread.ref("goal-stop");
    return story(
      ...goalTurn(t1),
      Story.when(Thread.stop(t1)),
      goalIs(t1, { status: "paused" }),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["interrupted"]),

      // The user takes over; the goal stays paused until they resume it.
      Story.when(Thread.send(t1, "what did you change?")),
      Story.turnStarts(t1, "what did you change?"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["interrupted", "completed"]),
      goalIs(t1, { status: "paused" }),

      Story.when(Thread.send(t1, "/goal resume")),
      Story.turnStarts(t1, CONTINUES),
      goalIs(t1, { status: "active" }),
      ...goalContinues(t1),
      Story.when(Thread.interrupt(t1)),
      Story.turnInterrupts(t1),
      goalIs(t1, { status: "paused" }),
    );
  });

  it.effect("clearing a running goal stops its turn and does not continue", () => {
    const t1 = Thread.ref("goal-clear");
    return story(
      ...goalTurn(t1),
      Story.when(Thread.queue(t1, "/goal clear", { deliveryIntent: "auto" })),
      goalIs(t1, null),
      Story.turnInterrupts(t1),
      Story.turnStarts(t1, /The user cleared the thread goal/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["interrupted", "completed"]),
      goalIs(t1, null),
    );
  });

  it.effect("the user's messages go first, then the goal continues", () => {
    const t1 = Thread.ref("goal-takeover");
    return story(
      ...goalTurn(t1),
      Story.when(Thread.queue(t1, "use vitest")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "use vitest"),
      ...goalContinues(t1),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, CONTINUES),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
    );
  });

  it.effect.each(["pause", "clear"] as const)(
    "does not interrupt a user turn to %s the goal",
    (action) => {
      const t1 = Thread.ref("goal-control-" + action);
      return story(
        ...goalTurn(t1),
        Story.when(Thread.queue(t1, "use vitest")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "use vitest"),
        Story.when(Thread.queue(t1, "/goal " + action, { deliveryIntent: "auto" })),
        goalIs(t1, action === "pause" ? { status: "paused" } : null),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /The user (paused|cleared) the thread goal/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  for (const work of ["goal", "ordinary"] as const) {
    it.effect.each([
      ["pause", "restart", "send"],
      ["clear", "limit", "send"],
      ["clear", "restart", "promote"],
      ["pause", "limit then restart", "promote"],
    ] as const)(`%s during recovered ${work} work (%s, %s)`, ([action, recovery, delivery]) => {
      const t1 = Thread.ref("goal-recovered");
      const control = "/goal " + action;
      return story(
        ...goalTurn(t1),
        ...(work === "ordinary"
          ? [
              Story.when(Thread.queue(t1, "check the types")),
              Story.emit(Provider.turnCompleted(t1)),
              ...Story.turnStarts(t1, "check the types"),
            ]
          : []),
        ...(recovery === "restart"
          ? []
          : [
              Story.emit(
                Provider.turnFailed(t1, {
                  message: "Usage limit reached",
                  class: "usage_limit",
                  code: "usage_limit",
                  resetInMs: 60_000,
                }),
              ),
              Story.when(Thread.armLimitResume(t1)),
              Story.advance("2 minutes"),
              Story.when(Thread.limitResume(t1)),
              ...Story.turnStarts(t1, /Continue where you left off/),
            ]),
        ...(recovery === "limit"
          ? []
          : [Story.reconcile("startup"), ...Story.turnStarts(t1, /Continue where you left off/)]),
        goalIs(t1, { status: "active" }),
        ...(delivery === "send"
          ? [Story.when(Thread.queue(t1, control, { deliveryIntent: "auto" }))]
          : [
              Story.when(Thread.queue(t1, control)),
              Story.when(Thread.promoteQueued(t1)),
              ...(work === "ordinary"
                ? [Story.rejected("OrchestratorDispatchError", /it will run next/)]
                : []),
            ]),
        ...(work === "goal" ? Story.turnInterrupts(t1) : [Story.emit(Provider.turnCompleted(t1))]),
        Story.turnStarts(t1, /The user (paused|cleared) the thread goal/),
        Story.emit(Provider.turnCompleted(t1)),
        goalIs(t1, action === "pause" ? { status: "paused" } : null),
      );
    });
  }

  it.effect("refuses automatic turns without a reporting channel", () => {
    const external = Story.make({
      name: "external-goal",
      providers: {
        opencode: {
          driver: "opencode",
          capabilities: { turns: { supportsNativeGoals: false, supportsGoalReports: false } },
        },
      },
    });
    const t1 = Thread.ref("goal-external");
    return external(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "/goal ship it")),
      Story.rejected("OrchestratorDispatchError", /cannot report progress/),
      goalIs(t1, null),
      Story.runs(t1, []),
    );
  });

  it.effect(
    "pauses an existing goal on a switch to external OpenCode even with native goals",
    () => {
      const switching = Story.make({
        name: "external-switch",
        providers: {
          cursor: { driver: "cursor" },
          opencode: {
            driver: "opencode",
            capabilities: { turns: { supportsNativeGoals: true, supportsGoalReports: false } },
          },
        },
      });
      const t1 = Thread.ref("external-switch");
      const modelSelection = { instanceId: ProviderInstanceId.make("opencode"), model: "test" };
      return switching(
        ...goalTurn(t1),
        Story.when(Thread.queue(t1, "check the types", { modelSelection })),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(switching.providers.cursor.unloadThread, { threadId: t1 }),
        Story.succeed(switching.providers.cursor.unloadThread),
        Story.turnStarts(t1, /check the types/, { provider: switching.providers.opencode }),
        Story.emit(Provider.turnCompleted(t1)),
        goalIs(t1, { status: "paused" }),
        Story.when(Thread.send(t1, "/goal resume")),
        Story.rejected("OrchestratorDispatchError", /cannot report progress/),
        Story.when(Thread.send(t1, "/goal ship it")),
        Story.turnStarts(t1, "/goal ship it"),
        goalIs(t1, null),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("a queued goal takes effect only when its turn starts", () => {
    const t1 = Thread.ref("goal-queued");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "/goal ship it")),
      goalIs(t1, null),
      Story.when(Thread.cancelQueued(t1)),
      Story.when(Thread.queue(t1, "/goal all tests pass")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /Goal: all tests pass/),
      goalIs(t1, { objective: "all tests pass", status: "active" }),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
    );
  });

  it.effect("a failed turn pauses the goal", () => {
    const t1 = Thread.ref("goal-failed");
    return story(
      ...goalTurn(t1),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed"]),
      goalIs(t1, { status: "paused", pauseReason: "turn_failed" }),
    );
  });

  it.effect("a usage limit stops the goal until the user resumes it", () => {
    const t1 = Thread.ref("goal-limit");
    return story(
      ...goalTurn(t1),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 60_000,
        }),
      ),
      goalIs(t1, { status: "usage_limited" }),
      Story.advance("2 minutes"),
      Story.when(Thread.send(t1, "still there?")),
      Story.turnStarts(t1, "still there?"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
      goalIs(t1, { status: "usage_limited" }),
    );
  });

  it.effect("continuing after the limit resets resumes the goal", () => {
    const t1 = Thread.ref("goal-limit-reset");
    const helper = Thread.ref("goal-limit-helper");
    return story(
      ...goalTurn(t1),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 60_000,
        }),
      ),
      Story.when(Thread.armLimitResume(t1)),
      goalIs(t1, { status: "usage_limited" }),
      Story.advance("2 minutes"),
      Story.when(Thread.limitResume(t1)),
      Story.turnStarts(t1, /Continue where you left off/),
      // Active from here, so the turns that follow a delegated task or a restart carry it on.
      goalIs(t1, { status: "active" }),
      Story.when(Thread.delegate(t1, "fix the parser", { as: helper, completionWake: "always" })),
      Story.turnStarts(helper, /fix the parser/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.emit(Provider.turnCompleted(helper)),
      Story.turnStarts(t1, /Delegated task/),
      Story.reconcile("startup"),
      // The cut turn resumes and the result arrives again, both ahead of the goal.
      ...Story.turnStarts(t1, /Continue where you left off/),
      Story.emit(Provider.turnCompleted(t1)),
      ...Story.turnStarts(t1, /Delegated task/),
      ...goalContinues(t1),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      goalIs(t1, { status: "paused" }),
    );
  });

  it.effect.each([true, false])(
    "after a restart, a goal resumes only with its turn (continue: %s)",
    (continues) => {
      const t1 = Thread.ref("goal-restart");
      return Story.make({
        name: `goal-restart-${continues}`,
        providers: { cursor: { driver: "cursor" } },
        continueThreadsAfterServerUpdate: continues,
      })(
        ...goalTurn(t1),
        Story.reconcile("startup"),
        ...(continues
          ? [
              ...Story.turnStarts(t1, /Continue where you left off/),
              goalIs(t1, { status: "active" }),
              ...goalContinues(t1),
              Story.when(Thread.stop(t1)),
              ...Story.turnInterrupts(t1),
            ]
          : [
              Story.runs(t1, ["cancelled"]),
              goalIs(t1, { status: "paused", pauseReason: "restart" }),
            ]),
      );
    },
  );

  it.effect("a restart between turns pauses a goal where threads do not continue", () => {
    const t1 = Thread.ref("goal-restart-idle");
    return Story.make({
      name: "goal-restart-idle",
      providers: { cursor: { driver: "cursor" } },
      continueThreadsAfterServerUpdate: false,
    })(
      ...goalTurn(t1),
      Story.emit(Provider.userInputRequest(t1, { id: "which-db", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),
      goalIs(t1, { status: "active" }),
      Story.reconcile("startup"),
      goalIs(t1, { status: "paused", pauseReason: "restart" }),
      Story.when(Thread.dismissQuestion(t1, "which-db")),
      Story.runs(t1, ["completed"]),
    );
  });

  it.effect("a goal whose turn keeps crashing the server pauses", () => {
    const t1 = Thread.ref("goal-crash-loop");
    const crash = [
      Story.advance("8 minutes"),
      Story.reconcile("startup"),
      ...Story.turnStarts(t1, /Continue where you left off/),
    ];
    return story(
      ...goalTurn(t1),
      ...crash,
      ...crash,
      ...crash,
      goalIs(t1, { status: "active" }),
      Story.advance("8 minutes"),
      Story.reconcile("startup"),
      goalIs(t1, { status: "paused", pauseReason: "restart" }),
    );
  });

  it.effect("a goal turn lost before provider start pauses without spending its turn", () => {
    const t1 = Thread.ref("goal-unstarted");
    return story(
      ...goalTurn(t1),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.startTurn, { threadId: t1, text: CONTINUES }),
      goalIs(t1, { status: "active", continuations: 1 }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      goalIs(t1, { status: "paused", pauseReason: "restart", continuations: 0 }),
      Story.reconcile("startup"),
      Story.runs(t1, ["completed", "failed"]),
      goalIs(t1, { status: "paused", continuations: 0 }),
    );
  });

  it.effect("what a goal waits for can go away without a turn", () => {
    const t1 = Thread.ref("goal-wait-ends");
    return story(
      ...goalTurn(t1),
      Story.emit(Provider.userInputRequest(t1, { id: "which-db", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      goalIs(t1, { status: "active" }),
      Story.when(Thread.dismissQuestion(t1, "which-db")),
      Story.turnStarts(t1, CONTINUES),
      Story.when(Thread.setInteractionMode(t1, "plan")),
      Story.emit(Provider.turnCompleted(t1)),
      goalIs(t1, { status: "paused", pauseReason: "plan_mode" }),
      Story.when(Thread.setInteractionMode(t1, "default")),
      Story.runs(t1, ["completed", "completed"]),
      goalIs(t1, { status: "paused" }),
    );
  });

  it.effect("a silently ended pull request watch continues the goal", () => {
    const t1 = Thread.ref("goal-watch-ends");
    return story(
      ...goalTurn(t1),
      Story.when(Thread.watchPr(t1, 7)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      goalIs(t1, { status: "active" }),
      Story.when(Thread.endPrWatchSilently(t1, 7)),
      Story.turnStarts(t1, CONTINUES),
      Story.when(Thread.reportGoal(t1, "achieve", "All 42 tests pass.")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
      goalIs(t1, { status: "complete", continuations: 1 }),
    );
  });

  it.effect("a goal does not start beside a provider's own active goal", () => {
    const beside = Story.make({
      name: "goal-native",
      providers: { codex: { driver: "codex" }, cursor: { driver: "cursor" } },
    });
    const t1 = Thread.ref("goal-native");
    const cursor = { instanceId: ProviderInstanceId.make("cursor"), model: "composer" };
    return beside(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "/goal ship it")),
      Story.turnStarts(t1, "/goal ship it"),
      Story.when(Thread.queue(t1, "/goal all tests pass", { modelSelection: cursor })),
      Story.when(Thread.queue(t1, "check the types", { modelSelection: cursor })),
      Story.emit(Provider.nativeGoal(t1, { objective: "ship it", status: "active" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(beside.providers.codex.unloadThread, { threadId: t1 }),
      Story.succeed(beside.providers.codex.unloadThread),
      Story.turnStarts(t1, /check the types/, { provider: beside.providers.cursor }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "/goal all tests pass", { modelSelection: cursor })),
      Story.rejected("OrchestratorDispatchError", /Codex is still working toward its own goal/),
      goalIs(t1, null),
      Story.runs(t1, ["completed", "failed", "completed"]),
    );
  });

  it.effect("a late report cannot end the goal that replaced it", () => {
    const t1 = Thread.ref("goal-late-report");
    let earlierGoalId = "";
    return story(
      ...goalTurn(t1),
      Story.projection(t1, ({ thread }) => {
        earlierGoalId = thread.goal?.goalId ?? "";
        assert.isNotEmpty(earlierGoalId);
      }),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.when(Thread.send(t1, "/goal all tests pass")),
      Story.turnStarts(t1, /Goal: all tests pass/),
      Story.projection(t1, ({ thread }) => {
        assert.notEqual(thread.goal?.goalId, earlierGoalId);
      }),
      Story.when(Thread.reportGoal(t1, "achieve", "done", () => earlierGoalId)),
      Story.rejected("OrchestratorDispatchError", /not the current goal/),
      goalIs(t1, { status: "active" }),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
    );
  });

  it.effect("follows the thread to another provider and stays CCode's goal there", () => {
    const switching = Story.make({
      name: "goal-switch",
      providers: { cursor: { driver: "cursor" }, codex: { driver: "codex" } },
    });
    const t1 = Thread.ref("goal-switch");
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    return switching(
      ...goalTurn(t1),
      Story.when(Thread.queue(t1, "check the types", { modelSelection: codex })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(switching.providers.cursor.unloadThread, { threadId: t1 }),
      Story.succeed(switching.providers.cursor.unloadThread),
      Story.turnStarts(t1, /check the types/, { provider: switching.providers.codex }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, CONTINUES, { provider: switching.providers.codex }),
      Story.when(Thread.queue(t1, "/goal pause", { deliveryIntent: "auto" })),
      goalIs(t1, { status: "paused" }),
      Story.turnInterrupts(t1),
      Story.turnStarts(t1, /The user paused the thread goal/),
      Story.emit(Provider.turnCompleted(t1)),
      goalIs(t1, { status: "paused" }),

      // A native goal replaces it.
      Story.when(Thread.send(t1, "/goal ship it")),
      Story.turnStarts(t1, "/goal ship it"),
      goalIs(t1, null),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("a delegated goal reports to its parent once it stops, not after each turn", () => {
    const parent = Thread.ref("goal-parent");
    const child = Thread.ref("goal-child");
    return story(
      Story.runningTurn(parent, "delegate"),
      Story.when(
        Thread.delegate(parent, "/goal all tests pass", { as: child, completionWake: "always" }),
      ),
      Story.turnStarts(child, /Goal: all tests pass/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "STEP_ONE")),
      Story.when(Thread.watchPr(child, 7)),
      Story.rejected("OrchestratorDispatchError", /its parent thread watches pull requests/),
      ...goalContinues(child),
      Story.projection(parent, (p) => assert.isNull(p.subagents[0]?.result)),
      Story.when(Thread.reportGoal(child, "achieve", "done")),
      Story.emit(Provider.assistantMessage(child, "ALL_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /Delegated task/),
      Story.projection(parent, (p) => assert.match(p.subagents[0]?.result ?? "", /ALL_DONE/)),
      Story.emit(Provider.turnCompleted(parent)),

      // A goal the user starts in the finished child is one follow-up for the parent.
      Story.when(Thread.send(child, "/goal docs updated")),
      Story.turnStarts(child, /Goal: docs updated/),
      ...goalContinues(child),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.when(Thread.stop(child)),
      Story.turnInterrupts(child),
      goalIs(child, { status: "paused" }),
      Story.turnStarts(parent, /Delegated task/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("waits for its own delegated task, then continues from the turn that reads it", () => {
    const t1 = Thread.ref("goal-waits");
    const child = Thread.ref("goal-helper");
    const fork = Thread.ref("goal-fork");
    return story(
      ...goalTurn(t1),
      Story.when(Thread.delegate(t1, "fix the parser", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the parser/),
      goalIs(child, null),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      goalIs(t1, { status: "active" }),
      Story.when(Thread.fork(t1, fork)),
      goalIs(fork, null),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(t1, /Delegated task/),
      ...goalContinues(t1),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
    );
  });
});
