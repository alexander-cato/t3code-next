import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import {
  type OrchestrationV2ThreadProjection,
  RESTART_PROMPT_UNCONFIRMED,
} from "@t3tools/contracts/orchestrationV2";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });
  const followUps = ["sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
  const agent = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: Thread.ref("coordinator"),
    explicitQueue: true,
  } as const;

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  // regression: #63041 the scheduled retry was refused because the dropped turn had ended
  it.effect(
    "starts a continuation again after its provider turn failed with a dropped prompt",
    () => {
      const t1 = Thread.ref("restart-dropped-prompt");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "The provider timed out.",
            class: "transport_error",
            promptDropped: true,
          }),
        ),
        Story.runs(t1, ["cancelled", "failed"]),

        Story.advance("61 seconds"),
        Story.turnStarts(t1),
        Story.runs(t1, ["cancelled", "failed", "running"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect.each([
    { sentBy: "the user", but: "", options: {} },
    { sentBy: "a client on return", but: "", options: { idleCompaction: "onReturn" as const } },
    { sentBy: "the user", but: ", with a question answered meanwhile", options: {} },
    { sentBy: "the user", but: ", unless a restart cuts its first message", options: {} },
  ])(
    "[#30206] finishes a restarted /compact from $sentBy before draining its queue in order$but",
    ({ options, but }) => {
      const answered = but.includes("question");
      const thread = Thread.ref("restart-compact");
      const compaction = [
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
      ];
      return autoContinueStory(
        Story.runningTurn(thread, "hello"),
        ...(answered
          ? [
              Story.emit(
                Provider.userInputRequest(thread, {
                  id: "ask",
                  responseMode: "message",
                  questions: [{ id: "q", header: "Q", question: "Continue?", options: [] }],
                }),
              ),
            ]
          : []),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "/compact", options)),
        compaction,
        Story.when(Thread.queue(thread, "first")),
        Story.when(Thread.queue(thread, "second")),
        Story.reconcile("startup"),
        compaction,
        Story.advance("1 second"),
        Story.reconcile("startup"),
        compaction,
        Story.projection(thread, (p) => {
          assert.lengthOf(
            p.runs.filter((run) => run.status === "queued" && run.queueHeld),
            2,
          );
        }),
        ...(answered
          ? [
              Story.when(
                Thread.respond(thread, "ask", {
                  answers: { q: "Yes" },
                  createdBy: "user",
                  creationSource: "web",
                }),
              ),
            ]
          : []),
        Story.emit(Provider.turnCompleted(thread)),
        ...(but.includes("restart cuts")
          ? [
              Story.call(Provider.startTurn, { threadId: thread, text: "first" }),
              Story.reconcile("restart", { abortInFlightCalls: true }),
              Story.advance("30 minutes"),
              Story.projection(thread, ({ runs, messages }) => {
                const queued = runs.filter((run) => run.status === "queued");
                assert.isTrue(queued.every((run) => run.queueHeld));
                assert.sameMembers(
                  queued.map(
                    (run) => messages.find((message) => message.id === run.userMessageId)?.text,
                  ),
                  ["first", "second"],
                );
              }),
            ]
          : [
              Story.turnStarts(thread, "first"),
              Story.emit(Provider.turnCompleted(thread)),
              Story.turnStarts(thread, "second"),
            ]),
      );
    },
  );

  it.effect("keeps agent follow-ups held through a planned restart when recovery is off", () => {
    const thread = Thread.ref("restart-disabled-queue");
    return noContinueStory(
      Story.runningTurn(thread, "current task"),
      Story.when(Thread.queue(thread, "follow-up", { createdBy: "agent", creationSource: "mcp" })),
      Story.reconcile("restart"),
      Story.advance("30 minutes"),
      Story.resumeQueuedRuns(),
      Story.runs(thread, ["cancelled", "queued:held"]),
    );
  });

  it.effect.each([
    { when: "before", cut: "none" },
    { when: "after", cut: "none" },
    { when: "after", cut: "release" },
    { when: "after", cut: "promotion" },
  ])("drains follow-ups sent $when restart once in order, cut before $cut", ({ when, cut }) => {
    const thread = Thread.ref("restart-agent-queue");
    const queue = followUps.map((text) => Story.when(Thread.queue(thread, text, agent)));
    let atCompletion = false;
    let queuedIds: Array<string> = [];
    const story = Story.make({
      name: "restart-agent-queue",
      continueThreadsAfterServerUpdate: true,
      wrapProjectionStore: (store) => ({
        ...store,
        getHeldQueuedRuns: (id) =>
          atCompletion && cut === "release" ? Effect.succeed([]) : store.getHeldQueuedRuns(id),
        canStartQueuedRun: (id) =>
          atCompletion && cut === "promotion" ? Effect.succeed(false) : store.canStartQueuedRun(id),
      }),
    });
    return story(
      Story.runningTurn(thread, "finish the current task"),
      Story.when(Thread.queue(thread, "wait for my review")),
      ...(when === "before" ? queue : []),
      Story.reconcile("restart"),
      Story.call(Provider.startTurn, { threadId: thread, text: /Continue where you left off/ }),
      ...(when === "after" ? queue : []),
      Story.projection(thread, (projection) => {
        const queued = projection.runs.filter((run) => run.status === "queued");
        assert.lengthOf(queued, 6);
        assert.isTrue(queued.every((run) => run.queueHeld));
        queuedIds = ["wait for my review", ...followUps].map((text) => {
          const message = projection.messages.find((row) => row.text === text);
          const run = queued.find((row) => row.userMessageId === message?.id);
          assert.isDefined(run);
          return run.id;
        });
        const continuation = projection.runs.find((run) => run.restartContinuationOfRunId);
        assert.equal(continuation?.restartContinuationOfRunId, projection.runs[0]?.id);
        const message = projection.messages.find((row) => row.id === continuation?.userMessageId);
        assert.equal(
          message?.notification?.summary,
          "CCode requested automatic resume after restarting",
        );
      }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread)),
      Story.projection(thread, () => {
        atCompletion = true;
      }),
      Story.emit(Provider.turnCompleted(thread)),
      ...(cut === "none"
        ? []
        : [
            Story.projection(thread, ({ runs }) => {
              atCompletion = false;
              const queued = runs.filter((run) => run.status === "queued");
              assert.lengthOf(queued, 6);
              assert.sameMembers(
                queued.map((run) => run.id),
                queuedIds,
              );
              assert.sameMembers(
                queued.filter((run) => run.queueHeld).map((run) => run.id),
                cut === "release" ? queuedIds : queuedIds.filter((_, index) => index !== 1),
              );
              assert.isUndefined(queued.find((run) => !run.queueHeld)?.queueHoldReason);
            }),
            Story.reconcile("startup"),
          ]),
      ...followUps.flatMap((text) => [
        ...Story.turnStarts(thread, new RegExp(text)),
        Story.emit(Provider.turnCompleted(thread)),
      ]),
      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.projection(thread, ({ runs }) => {
        assert.deepEqual(
          runs.filter((run) => run.queueHeld).map((run) => run.id),
          [queuedIds[0]],
        );
        assert.isTrue(runs.every((run) => run.queueHeld || run.queueHoldReason === undefined));
      }),
      Story.runs(thread, [
        "cancelled",
        "queued:held",
        "completed",
        "completed",
        "completed",
        "completed",
        "completed",
        "completed",
      ]),
    );
  });

  it.effect("verifies an acknowledged start cut before its first native event", () => {
    const thread = Thread.ref("restart-accepted-no-event");
    let reads = 0;
    const story = Story.make({
      name: "restart-accepted-no-event",
      continueThreadsAfterServerUpdate: true,
      providers: {
        codex: {
          verifyRestartPrompt: (binding, source, pending) =>
            Effect.sync(() => {
              reads++;
              assert.equal(pending?.id, source.runAttemptId);
              assert.equal(pending?.nativeThreadId, binding.nativeThreadRef?.nativeId);
              assert.equal(source.restartPromptDigest, `digest:${pending?.id}`);
              return "confirmed" as const;
            }),
        },
      },
    });
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "apply once", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(Provider.startTurn, { threadId: thread, text: /apply once/ }),
      Story.succeed(Provider.startTurn),
      Story.reconcile("restart"),
      Story.turnStarts(thread, /Continue where you left off/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.reconcile("startup"),
      Story.runs(thread, ["cancelled", "completed"]),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(reads, 1);
        assert.equal(attempts[0]?.promptDelivery, "confirmed");
      }),
    );
  });

  it.effect("holds new agent follow-ups when a continuation loses its start reply", () => {
    const thread = Thread.ref("restart-lost-reply");
    return autoContinueStory(
      Story.runningTurn(thread, "current task"),
      Story.reconcile("restart"),
      Story.call(Provider.startTurn, { threadId: thread, text: /Continue where you left off/ }),
      ...followUps.map((text) => Story.when(Thread.queue(thread, text, agent))),
      Story.fail(Provider.startTurn, Provider.startError("connection closed before the reply")),
      Story.advance("30 minutes"),
      Story.runs(thread, ["cancelled", "failed", ...followUps.map(() => "queued:held" as const)]),
      Story.when(Thread.queue(thread, "late follow-up", agent)),
      Story.reconcile("startup"),
      Story.runs(thread, [
        "cancelled",
        "failed",
        ...followUps.map(() => "queued:held" as const),
        "queued:held",
      ]),
    );
  });

  it.effect("never retries an unconfirmed replacement of a restart continuation", () => {
    const thread = Thread.ref("replacement-lost-reply");
    let reads = 0;
    const story = Story.make({
      continueThreadsAfterServerUpdate: true,
      providers: {
        codex: {
          verifyRestartPrompt: () =>
            Effect.sync(() => (++reads === 1 ? ("confirmed" as const) : ("finished" as const))),
        },
      },
    });
    return story(
      Story.runningTurn(thread, "original"),
      Story.reconcile("restart"),
      Story.turnStarts(thread, /Continue where you left off/),
      Story.when(Thread.restart(thread, "do this instead")),
      Story.turnInterrupts(thread),
      Story.call(Provider.startTurn, { threadId: thread, text: /do this instead/ }),
      Story.fail(Provider.startTurn, Provider.startError("connection closed before the reply")),
      Story.advance("61 seconds"),
      Story.advance("181 seconds"),
      Story.runs(thread, ["cancelled", "failed"]),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(reads, 1);
        assert.equal(attempts.at(-1)?.promptDelivery, "unconfirmed");
      }),
    );
  });

  it.effect("pauses before another offer when a restart cannot verify the previous prompt", () => {
    const thread = Thread.ref("restart-unconfirmed");
    return autoContinueStory(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "apply the change once")),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(thread, undefined, "receipt-needing-provider-history")),
      Story.when(Thread.queue(thread, "follow-up", { createdBy: "agent", creationSource: "mcp" })),
      Story.reconcile("restart"),
      Story.projection(thread, (projection) => {
        const continuation = projection.runs.find((run) => run.restartContinuationOfRunId);
        assert.equal(continuation?.status, "failed");
        assert.isNull(continuation?.startedAt);
        const failures = projection.turnItems.flatMap((item) =>
          item.type === "error" && item.runId === continuation?.id ? [item.failure] : [],
        );
        assert.lengthOf(failures, 1);
        assert.equal(failures[0]?.code, RESTART_PROMPT_UNCONFIRMED);
        assert.match(failures[0]!.message, /could not verify the previous turn/);
      }),
      Story.advance("30 minutes"),
      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.runs(thread, ["cancelled", "queued:held", "failed"]),
    );
  });

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("shows a background approval where it was asked and closes it on restart", () => {
    const t1 = Thread.ref("recovery-background-approval");
    return story(
      Story.runningTurn(t1, "clean up in the background"),
      Story.when(Thread.queue(t1, "next")),
      Story.when(Thread.queue(t1, "last")),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        // Clients drop a new item that sorts before the history they loaded, and a queued run's
        // place is still to come.
        const order = p.turnItems.flatMap((item) =>
          item.type === "user_message" || item.type === "approval_request" ? [item.type] : [],
        );
        assert.deepEqual(order, ["user_message", "approval_request", "user_message"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "last"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const card = p.turnItems.find((item) => item.type === "approval_request");
        assert.equal(p.runtimeRequests[0]?.status, "expired");
        assert.equal(card?.status, "cancelled");
        assert.equal(p.nodes.find((node) => node.id === card?.nodeId)?.status, "cancelled");
      }),
    );
  });

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Spec: Delegated Worker Recovery", () => {
  it.effect.each([
    { accepted: false, outcome: "resends" },
    { accepted: true, outcome: "never resends" },
  ])(
    "$outcome a quiet worker's restart prompt cut by a server restart (provider took it: $accepted)",
    ({ accepted }) => {
      const parent = Thread.ref("quiet-worker-parent");
      const child = Thread.ref("quiet-worker-child");
      const restartPrompt = /Resume the delegated task below\.[\s\S]*Audit the parser/;
      const story = Story.make({
        name: `quiet-worker-${accepted}`,
        continueThreadsAfterServerUpdate: true,
        // The turn ended in the instant between the provider's answer and the run settling.
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) => {
            const attemptId = filter?.providerTurnAttemptIds?.[0];
            if (!accepted || attemptId === undefined)
              return store.getThreadRecords(threadId, fields, filter);
            return store.getThreadRecords(threadId, fields).pipe(
              Effect.map((records) => {
                const { providerTurns = [] }: Partial<OrchestrationV2ThreadProjection> = records;
                return {
                  ...records,
                  providerTurns: providerTurns
                    .slice(0, 1)
                    .map((turn) => ({ ...turn, runAttemptId: attemptId })),
                };
              }),
            );
          },
        }),
      });
      return story(
        Story.runningTurn(parent, "delegate an audit"),
        Story.when(
          Thread.delegate(parent, "Audit the parser", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /Audit the parser/),
        Story.emit(Provider.turnCompleted(parent)),

        // Ten quiet minutes ask the worker for a status; five more restart it in place.
        Story.advance("10 minutes"),
        Story.checkDelegatedWorkers(),
        Story.call(Provider.steerTurn, { threadId: child, text: /brief status update/ }),
        Story.succeed(Provider.steerTurn),
        Story.advance("5 minutes"),
        Story.checkDelegatedWorkers(),
        Story.call(Provider.interruptTurn, { threadId: child }),

        Story.reconcile("startup", { abortInFlightCalls: true }),
        ...(accepted
          ? [Story.runs(child, ["cancelled"]), Story.turnStarts(parent, /Delegated task/)]
          : [...Story.turnStarts(child, restartPrompt), Story.runs(child, ["running"])]),
      );
    },
  );
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});
