import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  SentMessageEditGuard,
} from "@t3tools/contracts/orchestrationV2";
import {
  CommandId,
  ProviderSessionId,
  TurnItemId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  editQueue,
  editRequests,
  editTarget,
  lastFinishedRunId,
} from "@t3tools/shared/sentMessageEdit";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

// A second device can dispatch from the view it confirmed even after this story advances.
function reviewedEdit(threadId: ThreadId) {
  let seen: OrchestrationV2ThreadProjection;
  const capture = Story.projection(threadId, (projection) => {
    seen = projection;
  });
  const rewindId = CommandId.make(`edit-rewind:${threadId}`);
  const submit = (
    mode: "amend" | "steer" | "queue" | "rewind" | "replace",
    text: string,
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `edit (${mode})`,
    threadId,
    build: Effect.fn("Story.reviewedEdit")(
      (ctx, id): Effect.Effect<OrchestrationV2ServerCommand> => {
        const active = seen.runs[0]!;
        const source = seen.turnItems.find((row) => row.type === "user_message")!;
        if (source.type !== "user_message") throw new Error("Expected a human prompt");
        const rewind = mode === "rewind" || mode === "replace";
        const guard: SentMessageEditGuard = {
          sourceMessageId: source.messageId,
          sourceRunId: source.runId,
          sourceUpdatedAt: DateTime.formatIso(
            seen.messages.find((row) => row.id === source.messageId)!.updatedAt,
          ),
          active: rewind ? null : editTarget(active),
          lastFinishedRunId: lastFinishedRunId(seen.runs),
          queuedRunIds: editQueue(seen.runs),
          requestIds: editRequests(seen.runtimeRequests),
          modelSelection: seen.thread.modelSelection,
          runtimeMode: seen.thread.runtimeMode,
          interactionMode: seen.thread.interactionMode,
          delivery: rewind
            ? { kind: "replace", rollbackRequestId: rewindId, turnCount: 0 }
            : mode === "steer"
              ? { kind: mode, providerTurnId: seen.providerTurns.at(-1)!.id }
              : { kind: mode },
        };
        if (mode === "rewind") {
          const baseline = seen.checkpoints.find(
            (checkpoint) => checkpoint.ordinalWithinScope === 0,
          )!;
          return Effect.succeed({
            type: "checkpoint.rollback" as const,
            commandId: rewindId,
            threadId: id,
            checkpointId: baseline.id,
            scopeId: baseline.scopeId,
            restoreFiles: false,
            lastFinishedRunId: active.id,
            sentMessageEdit: guard,
          });
        }
        const common = {
          commandId: ctx.nextCommandId("edit"),
          threadId: id,
          text,
          attachments: source.attachments,
          sentMessageEdit: guard,
        };
        if (mode === "amend")
          return Effect.succeed({
            ...common,
            type: "queued-run.edit" as const,
            runId: active.id,
          });
        return Effect.succeed({
          ...common,
          type: "message.dispatch" as const,
          createdBy: "user" as const,
          creationSource: "mobile" as const,
          messageId: ctx.nextMessageId("edit"),
          dispatchMode:
            mode === "steer"
              ? { type: "steer_active" as const, targetRunId: active.id }
              : { type: "queue_after_active" as const },
        });
      },
    ),
  });
  const secret: CommandBuilder = {
    _tag: "CommandBuilder",
    label: "request secret",
    threadId,
    build: (ctx, id) =>
      Effect.succeed({
        type: "secret_request.record" as const,
        commandId: ctx.nextCommandId("request-secret"),
        threadId: id,
        runId: seen.runs[0]!.id,
        nodeId: seen.runs[0]!.rootNodeId!,
        turnItemId: TurnItemId.make("edit-secret"),
        label: "Test value",
        reason: "Synthetic request",
        secretStatus: "pending" as const,
      }),
  };
  return { capture, submit, secret };
}

describe("Spec: Provider turn startup", () => {
  const story = Story.make({
    name: "provider-turn-start",
    providers: { codex: { supportsResumeTurn: true } },
  });

  it.effect.each([true, false])(
    "sends one prompt and file when startup Edit wins the handoff = %s",
    (wins) => {
      const thread = Thread.ref("edit-opening");
      const edit = reviewedEdit(thread);
      const file = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("edit-opening-12345678-1234-1234-1234-123456789abc"),
        name: "rows.csv",
        mimeType: "text/csv",
        sizeBytes: 3,
      });
      const run = Story.make({
        name: "edit-opening",
        providers: { codex: { scriptOpenSession: true, scriptEnsureThread: true } },
      });
      return run(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Sort the rows", { attachments: [file] })),
        Story.call(Provider.openSession, { threadId: thread }),
        edit.capture,
        wins
          ? [
              Story.when(edit.submit("amend", "Sort the rows by date")),
              Story.when(edit.submit("amend", "A stale second edit")),
              Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
            ]
          : [],
        Story.succeed(Provider.openSession),
        Story.call(Provider.ensureThread, { threadId: thread }),
        Story.projection(thread, ({ runs, attempts }) => {
          assert.equal(runs[0]?.status, "starting");
          assert.isTrue(attempts[0]?.promptLocked);
        }),
        wins
          ? []
          : [
              Story.when(edit.submit("amend", "Too late for replacement")),
              Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
            ],
        Story.succeed(Provider.ensureThread),
        Story.call(Provider.startTurn, {
          threadId: thread,
          text: wins ? "Sort the rows by date" : "Sort the rows",
          attachments: ["rows.csv"],
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
        Story.projection(thread, ({ messages }) => {
          const prompts = messages.filter((row) => row.role === "user");
          assert.deepEqual(
            prompts.map((prompt) => prompt.text),
            [wins ? "Sort the rows by date" : "Sort the rows"],
          );
          assert.deepEqual(
            prompts[0]?.attachments.map((attachment) => attachment.id),
            [file.id],
          );
        }),
      );
    },
  );

  it.effect("does not convert a late correction into a new request or a provider command", () => {
    const thread = Thread.ref("edit-target");
    const edit = reviewedEdit(thread);
    return story(
      Story.runningTurn(thread, "Sort the rows"),
      edit.capture,
      Story.when(edit.submit("steer", "/goal switch tasks")),
      Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
      Story.when(edit.submit("steer", "Sort by date")),
      Story.call(Provider.steerTurn, {
        threadId: thread,
        text: /Correction to my earlier message[\s\S]+Sort by date$/,
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.when(edit.submit("queue", "Stale queue decision")),
      Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect(
    "keeps an unread correction out of a replacement attempt and refuses a stale second client",
    () => {
      const thread = Thread.ref("edit-restart");
      const edit = reviewedEdit(thread);
      const receipts = Story.make({
        name: "edit-restart",
        providers: { codex: { reportsSteerAcceptance: true } },
      });
      const file = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("edit-restart-12345678-1234-1234-1234-123456789abc"),
        name: "calendar.csv",
        mimeType: "text/csv",
        sizeBytes: 3,
      });
      return receipts(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Find the date", { attachments: [file] })),
        Story.turnStarts(thread, "Find the date"),
        edit.capture,
        Story.when(edit.submit("steer", "Find the time")),
        Story.call(Provider.steerTurn, {
          threadId: thread,
          text: /Find the time$/,
          attachments: ["calendar.csv"],
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
        Story.when(Thread.restart(thread, "New task")),
        Story.turnInterrupts(thread),
        Story.call(Provider.startTurn, { threadId: thread, text: "New task", attachments: [] }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.when(edit.submit("steer", "Stale decision")),
        Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
        Story.projection(thread, ({ turnItems }) => {
          assert.lengthOf(
            turnItems.filter(
              (item) =>
                item.type === "user_message" && item.correctionOf && item.status === "cancelled",
            ),
            1,
          );
        }),
      );
    },
  );

  it.effect("rejects steering a correction through a session that may start a fresh turn", () => {
    const thread = Thread.ref("edit-session-only");
    const edit = reviewedEdit(thread);
    const sessionOnly = Story.make({
      name: "edit-session-only",
      providers: { codex: { capabilities: { turns: { supportsTargetedSteering: false } } } },
    });
    return sessionOnly(
      Story.runningTurn(thread, "Current task"),
      edit.capture,
      Story.when(edit.submit("steer", "Changed task")),
      Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect("settles a declined correction once without delivering it as another prompt", () => {
    const thread = Thread.ref("edit-declined");
    const edit = reviewedEdit(thread);
    return story(
      Story.runningTurn(thread, "Current task"),
      edit.capture,
      Story.when(edit.submit("steer", "Review the totals")),
      Story.call(Provider.steerTurn, { threadId: thread, text: /Review the totals$/ }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.projection(thread, ({ turnItems }) => {
        assert.lengthOf(
          turnItems.filter(
            (item) => item.type === "user_message" && item.correctionFailure === "declined",
          ),
          1,
        );
        assert.lengthOf(
          turnItems.filter(
            (item) => item.type === "system_notice" && item.title === "Correction not sent",
          ),
          1,
        );
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed"]),
    );
  });

  it.effect.each([false, true])(
    "checks the exact rollback before resending with intervening work = %s",
    (intervening) => {
      const thread = Thread.ref("edit-rollback");
      const edit = reviewedEdit(thread);
      return story(
        Story.runningTurn(thread, "Sort the rows"),
        Story.emit(Provider.turnCompleted(thread)),
        edit.capture,
        Story.when(edit.submit("rewind", "")),
        Story.call(Provider.rollbackThread, { threadId: thread }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(thread, ["rolled_back"]),
        ...(intervening
          ? [
              Story.when(Thread.send(thread, "Newer task")),
              ...Story.turnStarts(thread, "Newer task"),
              Story.emit(Provider.turnCompleted(thread)),
            ]
          : []),
        Story.when(edit.submit("replace", "Sort the rows by date")),
        intervening
          ? Story.rejected("OrchestratorCommandRejectedError", /thread has changed/)
          : [
              ...Story.turnStarts(thread, "Sort the rows by date"),
              Story.emit(Provider.turnCompleted(thread)),
            ],
        Story.runs(thread, ["rolled_back", "completed"]),
      );
    },
  );

  it.effect("leaves requests that arrived after confirmation untouched", () => {
    const thread = Thread.ref("edit-requests");
    const edit = reviewedEdit(thread);
    return story(
      Story.runningTurn(thread, "Review the results"),
      edit.capture,
      Story.emit(Provider.approvalRequest(thread, { id: "approval" })),
      Story.when(edit.submit("steer", "Stale steer")),
      Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
      edit.capture,
      Story.when(edit.submit("queue", "Check totals")),
      edit.capture,
      Story.when(edit.secret),
      Story.when(edit.submit("queue", "A stale second decision")),
      Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
      Story.projection(thread, ({ runtimeRequests, turnItems, runs }) => {
        assert.deepEqual(
          runtimeRequests.map((row) => row.status),
          ["pending"],
        );
        assert.isTrue(
          turnItems.some((row) => row.type === "secret_request" && row.secretStatus === "pending"),
        );
        assert.lengthOf(
          runs.filter((row) => row.status === "queued"),
          1,
        );
      }),
    );
  });

  it.effect(
    "keeps queued corrections editable and cancellable and labels the delivered revision",
    () => {
      const thread = Thread.ref("edit-queue");
      const edit = reviewedEdit(thread);
      let originalVersion = "";
      return story(
        Story.runningTurn(thread, "Sort the rows"),
        edit.capture,
        Story.when(edit.submit("queue", "Sort by name")),
        Story.projection(thread, ({ messages }) => {
          originalVersion = DateTime.formatIso(
            messages.find((message) => message.text === "Sort by name")!.updatedAt,
          );
        }),
        Story.when(Thread.editQueued(thread, 0, { text: "Sort by size" })),
        Story.when(
          Thread.editQueued(thread, 0, {
            text: "Stale save",
            expectedUpdatedAt: () => originalVersion,
          }),
        ),
        Story.rejected("OrchestratorCommandRejectedError", /thread has changed/),
        Story.when(Thread.cancelQueued(thread, 0)),
        edit.capture,
        Story.when(edit.submit("queue", "Sort by duration")),
        Story.when(Thread.editQueued(thread, 0, { text: "Sort by date" })),
        Story.projection(thread, ({ messages }) => {
          const queued = messages.find((message) => message.text === "Sort by date");
          assert.equal(queued?.sentMessageEdit?.delivery.kind, "queue");
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, /Correction to my earlier message[\s\S]+Sort by date$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "cancelled", "completed"]),
      );
    },
  );

  it.effect("delivers a queued correction after a later message restarts the turn", () => {
    const thread = Thread.ref("edit-steered");
    const edit = reviewedEdit(thread);
    return story(
      Story.runningTurn(thread, "Sort the rows"),
      edit.capture,
      Story.when(edit.submit("queue", "Sort by name")),
      Story.when(Thread.restart(thread, "Also trim the names")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, /Also trim the names/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.turnStarts(thread, /Correction to my earlier message[\s\S]+Sort by name$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    );
  });

  it.effect("lets a person review one paused correction without releasing later work", () => {
    const thread = Thread.ref("edit-paused");
    const edit = reviewedEdit(thread);
    return story(
      Story.runningTurn(thread, "Current task"),
      edit.capture,
      Story.when(edit.submit("queue", "Update the date")),
      Story.when(Thread.queue(thread, "Keep paused")),
      Story.when(Thread.stop(thread)),
      Story.turnInterrupts(thread),
      Story.runs(thread, ["interrupted", "queued:held", "queued:held"]),
      Story.when(Thread.send(thread, "Next task", { createdBy: "user", creationSource: "web" })),
      Story.turnStarts(thread, /Next task/),
      Story.emit(Provider.turnRunning(thread)),
      Story.when(Thread.queue(thread, "Then this", { createdBy: "user", creationSource: "web" })),
      Story.runs(thread, ["interrupted", "queued:held", "queued:held", "running", "queued"]),
      Story.emit(Provider.turnFailed(thread, { message: "Provider error" })),
      Story.runs(thread, ["interrupted", "queued:held", "queued:held", "failed", "queued:held"]),
      Story.when(Thread.resumeQueue(thread)),
      Story.rejected("OrchestratorDispatchError", /paused correction needs review/),
      Story.when(Thread.editQueued(thread, 0, { text: "Update the time", reviewAsFollowUp: true })),
      Story.when(Thread.startQueued(thread)),
      Story.turnStarts(thread, /Correction to my earlier message[\s\S]+Update the time$/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["interrupted", "queued:held", "failed", "queued:held", "completed"]),
    );
  });

  it.effect.each([
    { action: "steer", outcome: "is declined", next: "is removed" },
    { action: "send now", outcome: "is declined", next: "is sent" },
    { action: "steer", outcome: "misses its turn", next: "is sent" },
    { action: "send now", outcome: "misses its turn", next: "is removed" },
  ])(
    "runs a message whose $action $outcome by itself once a paused correction $next",
    ({ action, outcome, next }) => {
      const thread = Thread.ref("edit-undelivered-steer");
      const edit = reviewedEdit(thread);
      const person = { createdBy: "user", creationSource: "web" } as const;
      return story(
        Story.runningTurn(thread, "Current task"),
        edit.capture,
        Story.when(edit.submit("queue", "Update the date")),
        Story.when(Thread.stop(thread)),
        Story.turnInterrupts(thread),
        Story.when(Thread.send(thread, "Next task", person)),
        Story.turnStarts(thread, /Next task/),
        Story.emit(Provider.turnRunning(thread)),
        ...(action === "steer"
          ? [Story.when(Thread.steer(thread, "Then this", person))]
          : [
              Story.when(Thread.queue(thread, "Then this", person)),
              Story.when(Thread.promoteQueued(thread, 1)),
            ]),
        Story.call(Provider.steerTurn, { threadId: thread, text: /Then this$/ }),
        ...(outcome === "is declined"
          ? [
              Story.fail(Provider.steerTurn, Provider.steerDeclined()),
              Story.emit(Provider.turnCompleted(thread)),
            ]
          : [
              Story.emit(Provider.turnCompleted(thread)),
              Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
            ]),
        Story.projection(thread, ({ runs }) =>
          assert.deepEqual(
            runs.flatMap((run) => (run.status === "queued" ? [run.queueHeld === true] : [])),
            [true, false],
          ),
        ),
        ...(next === "is removed"
          ? [Story.when(Thread.cancelQueued(thread, 0))]
          : [
              Story.when(
                Thread.editQueued(thread, 0, { text: "Update the time", reviewAsFollowUp: true }),
              ),
              Story.when(Thread.startQueued(thread)),
              Story.turnStarts(thread, /Update the time$/),
              Story.emit(Provider.turnCompleted(thread)),
            ]),
        Story.turnStarts(thread, /Then this$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ runs }) =>
          assert.isFalse(runs.some((run) => run.status === "queued")),
        ),
      );
    },
  );

  it.effect.each([true, false])(
    "keeps a correction for review after a restarted /compact (already paused: %s)",
    (paused) => {
      const thread = Thread.ref("edit-restart-compact");
      const edit = reviewedEdit(thread);
      const compaction = [
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
      ];
      return Story.make({
        name: "edit-restart-compact",
        continueThreadsAfterServerUpdate: true,
      })(
        Story.runningTurn(thread, "Current task"),
        edit.capture,
        Story.when(edit.submit("queue", "Update the date")),
        ...(paused
          ? [
              Story.when(Thread.stop(thread)),
              Story.turnInterrupts(thread),
              Story.when(Thread.send(thread, "/compact")),
            ]
          : [
              Story.when(Thread.queue(thread, "/compact")),
              Story.when(Thread.reorderQueued(thread, 1, 0)),
              Story.emit(Provider.turnCompleted(thread)),
            ]),
        compaction,
        Story.when(Thread.queue(thread, "Before the correction")),
        Story.when(Thread.reorderQueued(thread, 1, 0)),
        Story.when(Thread.queue(thread, "After the correction")),
        Story.reconcile("startup"),
        compaction,
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "Before the correction"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.projection(thread, ({ runs, messages }) =>
          assert.deepEqual(
            runs.flatMap((run) =>
              run.status === "queued"
                ? [
                    [
                      messages
                        .find((message) => message.id === run.userMessageId)
                        ?.text.split("\n")
                        .at(-1),
                      run.queueHeld,
                    ],
                  ]
                : [],
            ),
            [
              ["Update the date", true],
              ["After the correction", false],
            ],
          ),
        ),
      );
    },
  );

  it.effect.each([true, false])(
    "continues the original request with native acceptance = %s",
    (accepted) => {
      const thread = Thread.ref("manual-continuation");
      return story(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.startTurn, { threadId: thread, text: "Original request" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnInterrupted(thread, accepted ? {} : { promptDropped: true })),
        Story.runs(thread, ["interrupted"]),

        Story.when(Thread.continue(thread)),
        accepted
          ? [
              Story.call(Provider.resumeTurn, { threadId: thread }),
              Story.succeed(Provider.resumeTurn),
              Story.emit(Provider.turnRunning(thread)),
            ]
          : Story.turnStarts(thread, /Original request$/),
        Story.runs(thread, ["interrupted", "running"]),
      );
    },
  );

  it.effect("resends a message that failed on a missing workspace once the thread moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-moved-" });
      const thread = Thread.ref("missing-workspace");
      yield* story(
        Story.when(Thread.create(thread, { worktreePath: `${cwd}/removed` })),
        Story.when(Thread.send(thread, "Original request")),
        Story.runs(thread, ["failed"]),

        Story.when(Thread.updateMetadata(thread, { worktreePath: cwd })),
        Story.when(Thread.continue(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: /Original request$/, cwd }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(thread)),
        Story.runs(thread, ["failed", "running"]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives actionable guidance when native resume needs a new message", () => {
    const thread = Thread.ref("resume-unsupported");
    return Story.make({ name: "resume-unsupported" })(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.runs(thread, ["interrupted", "failed"]),
      Story.projection(thread, ({ turnItems }) => {
        const error = turnItems.findLast((item) => item.type === "error");
        assert.equal(
          error?.failure?.message,
          "This provider cannot resume without a new message. Send a message to continue.",
        );
      }),
    );
  });

  it.effect("uses the new steering instruction when a manual continuation is restarted", () => {
    const thread = Thread.ref("steered-continuation");
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnInterrupted(thread)),
      Story.when(Thread.continue(thread)),
      Story.call(Provider.resumeTurn, { threadId: thread }),
      Story.succeed(Provider.resumeTurn),
      Story.emit(Provider.turnRunning(thread)),

      Story.when(Thread.restart(thread, "New steering instruction")),
      Story.turnInterrupts(thread),
      Story.turnStarts(thread, "New steering instruction"),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.reason, "steering_restart");
      }),
    );
  });

  it.effect.each([
    { driver: "opencode", nativeGoals: false },
    { driver: "opencode", nativeGoals: true },
    { driver: "antigravity", nativeGoals: false },
    { driver: "antigravity", nativeGoals: true },
  ])(
    "$driver gets a goal as its own command or a portable prompt, also when resent: native=$nativeGoals",
    ({ driver, nativeGoals }) => {
      const thread = Thread.ref("portable-goal");
      const prompt = nativeGoals
        ? "/goal all tests pass"
        : /Work toward the thread goal[\s\S]*all tests pass/;
      return Story.make({
        name: `portable-goal-${driver}-${nativeGoals}`,
        providers: {
          [driver]: { driver, capabilities: { turns: { supportsNativeGoals: nativeGoals } } },
        },
      })(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "/goal all tests pass")),
        Story.turnStarts(thread, prompt),
        Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
        Story.when(Thread.continue(thread)),
        Story.turnStarts(thread, prompt),
      );
    },
  );

  it.effect("expands Debug as a normal prompt on a provider without a Debug command", () => {
    const thread = Thread.ref("portable-debug");
    return Story.make({
      name: "portable-debug",
      providers: { opencode: { driver: "opencode" } },
    })(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "/debug the checkout never starts")),
      Story.turnStarts(
        thread,
        /^(?![\s\S]*\/debug)[\s\S]*Reproduce it or find concrete evidence[\s\S]*the checkout never starts/,
      ),
    );
  });

  it.effect("carries side-chat context past a rejected prompt and delivers it once", () => {
    const parent = Thread.ref("parent");
    const side = Thread.ref("side");
    return story(
      Story.runningTurn(parent, "Investigate the workspace"),
      Story.emit(Provider.assistantMessage(parent, "SIDE_CHAT_FINDING")),
      Story.when(Thread.fork(parent, side, { sideChat: true })),

      Story.when(Thread.send(side, "First question")),
      Story.call(Provider.startTurn, {
        threadId: side,
        text: /SIDE_CHAT_FINDING[\s\S]*First question/,
      }),
      Story.fail(
        Provider.startTurn,
        Provider.startError("Prompt refused", { refusedBeforePrompt: true }),
      ),
      Story.runs(side, ["failed"]),
      Story.projection(side, ({ contextHandoffs }) => {
        assert.lengthOf(contextHandoffs, 1);
        assert.isUndefined(contextHandoffs[0]?.delivery);
      }),

      Story.when(Thread.send(side, "Second question")),
      Story.turnStarts(side, /SIDE_CHAT_FINDING[\s\S]*Second question/),
      Story.emit(Provider.turnCompleted(side)),
      Story.projection(side, ({ contextHandoffs, runs }) => {
        assert.equal(contextHandoffs[0]?.delivery?.status, "inline");
        assert.equal(contextHandoffs[0]?.delivery?.runId, runs[1]?.id);
      }),

      Story.when(Thread.send(side, "Follow-up without copied context")),
      Story.turnStarts(side, "Follow-up without copied context"),
    );
  });

  it.effect.each([true, false])(
    "uses the last kept fork boundary while the parent is busy (native capability = %s)",
    (canForkWhileSourceRunning) => {
      const forkStory = Story.make({
        name: "busy-parent-fork",
        providers: {
          codex: { capabilities: { threads: { canForkWhileSourceRunning } } },
        },
      });
      const parent = Thread.ref("fork-parent");
      const child = Thread.ref("fork-child");
      return forkStory(
        Story.runningTurn(parent, "KEPT_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "KEPT_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "DISCARDED_PROMPT")),
        Story.turnStarts(parent, "DISCARDED_PROMPT"),
        Story.emit(Provider.assistantMessage(parent, "DISCARDED_HISTORY")),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: parent }),
        Story.succeed(Provider.rollbackThread),

        Story.when(Thread.fork(parent, child)),
        Story.when(
          Thread.send(child, "Continue from the fork"),
          Thread.send(parent, "CURRENT_PARENT_WORK"),
        ),
        canForkWhileSourceRunning
          ? [
              Story.call(Provider.forkThread, {
                threadId: child,
                sourceTurnOrdinal: 1,
                sourceTurnOrdinals: [1],
              }),
              Story.succeed(Provider.forkThread),
              ...Story.turnStarts(child, "Continue from the fork"),
            ]
          : Story.turnStarts(
              child,
              /^(?![\s\S]*(?:DISCARDED_HISTORY|CURRENT_PARENT_WORK))[\s\S]*KEPT_HISTORY[\s\S]*Continue from the fork$/,
            ),
        Story.turnStarts(parent, "CURRENT_PARENT_WORK"),
        Story.projection(child, ({ contextTransfers, contextHandoffs }) => {
          assert.deepEqual(
            contextHandoffs[0]?.coveredRunOrdinals,
            canForkWhileSourceRunning ? undefined : { from: 1, to: 1 },
          );
          assert.equal(
            contextTransfers[0]?.resolution?.strategy,
            canForkWhileSourceRunning ? "native_fork" : "portable_context",
          );
        }),
      );
    },
  );

  it.effect("retries session-open failures across backoff delays before failing the run", () => {
    const scripted = Story.make({
      name: "provider-turn-start-open-retry",
      providers: { codex: { scriptOpenSession: true } },
    });
    const retryDelays = [100, 200, 400, 800].map(Duration.millis);
    const openError = Story.fail(
      Provider.openSession,
      ({ driver, providerSessionId }) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver,
          providerSessionId,
          cause: new Error("Session initialization failed"),
        }),
    );
    const thread = Thread.ref("session-open-retry");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Start my work")),
      Story.call(Provider.openSession, { threadId: thread }),
      openError,
      ...retryDelays.flatMap((delay) => [
        Story.runs(thread, ["starting"]),
        Story.advance(delay),
        Story.call(Provider.openSession, { threadId: thread }),
        openError,
      ]),
      Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
        assert.equal(runs.at(-1)?.status, "failed");
        assert.isNull(runs.at(-1)?.startedAt);
        assert.equal(attempts.at(-1)?.status, "failed");
        assert.isNull(attempts.at(-1)?.startedAt);
        assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Provider session failed to open",
        );
      }),
    );
  });

  it.effect(
    "allows an independent provider to start while a turn in the same checkout is running",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-start-shared-" });
        const concurrent = Story.make({
          name: "shared-checkout-start",
          providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
        });
        const first = Thread.ref("first");
        const second = Thread.ref("second");
        const { codex, claude } = concurrent.providers;
        yield* concurrent(
          Story.when(Thread.create(first, { worktreePath: cwd })),
          Story.when(Thread.send(first, "First provider")),
          Story.call(codex.startTurn, { threadId: first, text: "First provider" }),
          Story.runs(first, ["running"]),

          Story.when(
            Thread.create(second, {
              worktreePath: cwd,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claude"),
                model: "claude-test",
              },
            }),
          ),
          Story.when(Thread.send(second, "Second provider")),
          Story.turnStarts(second, "Second provider", { provider: claude }),
          Story.succeed(codex.startTurn),
          Story.runs(second, ["running"]),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

NodeV8.setFlagsFromString("--expose-gc");
const collectGarbage = NodeVM.runInNewContext("gc") as () => void;

describe("Regressions: Provider turn startup", () => {
  it.effect("a turn started after a provider switch lets go of earlier handoffs", () => {
    const thread = Thread.ref("switch-back-release");
    const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    let loaded: ReadonlyArray<WeakRef<object>> = [];
    let loadedEveryRun = false;
    const switchStory = Story.make({
      name: "switch-back-release",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
      wrapProjectionStore: (store) => ({
        ...store,
        getTurnStartContext: (threadId, runId) =>
          store.getTurnStartContext(threadId, runId).pipe(
            Effect.tap((context) =>
              Effect.sync(() => {
                loadedEveryRun = !context.omittedCompletedRuns;
                loaded = context.contextHandoffs
                  .filter((handoff) => handoff.delivery !== undefined)
                  .map((handoff) => new WeakRef(handoff));
              }),
            ),
          ),
      }),
    });
    const { codex, claude } = switchStory.providers;
    return switchStory(
      Story.runningTurn(thread, "First request"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, claudeModel)),
      Story.when(Thread.send(thread, "Second request")),
      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /Second request/, { provider: claude, model: claudeModel.model }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.switchProvider(thread, codexModel)),
      Story.when(Thread.send(thread, "Third request")),
      Story.call(claude.unloadThread, { threadId: thread }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(thread, /Third request/, { provider: codex, model: codexModel.model }),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "running");
        // Only a start that loads every run can reuse the loaded context for its run records.
        assert.isTrue(loadedEveryRun);
        assert.lengthOf(loaded, 1);
        collectGarbage();
        assert.isUndefined(loaded[0]?.deref());
      }),
    );
  });

  it.effect.each([
    { carriesOver: "nothing", recovers: false },
    { carriesOver: "a turn run here", recovers: true },
  ] as const)(
    "[#64835] an import with $carriesOver to carry over, whose load fails, moves to a fresh session: $recovers",
    ({ recovers }) => {
      const thread = Thread.ref("imported-session");
      const ref = {
        driver: ProviderDriverKind.make("codex"),
        nativeId: "original",
        strength: "strong",
      } as const;
      const resume = [
        Story.call(Provider.resumeThread, { threadId: thread, nativeThreadId: ref.nativeId }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("import"),
            }),
        ),
      ];
      return Story.make({
        name: "imported-session",
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.when(Thread.create(thread, { importedNativeThread: { ref } })),
        ...(recovers
          ? [
              Story.when(Thread.send(thread, "Earlier constraints")),
              Story.call(Provider.resumeThread, { threadId: thread }),
              Story.succeed(Provider.resumeThread),
              Story.turnStarts(thread, "Earlier constraints"),
              Story.emit(Provider.turnCompleted(thread)),
              Story.emit(Provider.streamEnded(thread)),
            ]
          : []),
        Story.when(Thread.send(thread, "Continue here")),
        resume,
        recovers
          ? Story.turnStarts(thread, /Earlier constraints[\s\S]*Continue here/)
          : [
              ...retryDelays.flatMap((delay) => [Story.advance(delay), ...resume]),
              Story.runs(thread, ["failed"]),
              Story.projection(thread, ({ providerThreads }) => {
                assert.deepEqual(
                  providerThreads.map((item) => [item.status, item.nativeThreadRef]),
                  [["not_loaded", ref]],
                );
              }),
            ],
      );
    },
  );

  it.effect.each([
    { sender: "user", options: {} },
    { sender: "agent", options: { createdBy: "agent", creationSource: "server" } },
    { sender: "mcp", options: { createdBy: "agent", creationSource: "mcp" } },
  ] as const)(
    "[#59997] a failed native resume restores prompts before the latest completed run ($sender)",
    ({ sender, options }) => {
      const parent = Thread.ref(`resume-source-${sender}`);
      const thread = Thread.ref(`resume-older-prompts-${sender}`);
      return Story.make({
        name: `resume-older-prompts-${sender}`,
        providers: { codex: { scriptResumeThread: true } },
      })(
        Story.runningTurn(parent, "Original constraints"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.fork(parent, thread)),
        Story.when(Thread.send(thread, "Keep the first decision", options)),
        Story.call(Provider.forkThread, { threadId: thread }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(thread, /Keep the first decision/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Keep the second decision", options)),
        Story.turnStarts(thread, /Keep the second decision/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),
        Story.when(Thread.send(thread, "Continue here")),
        Story.call(Provider.resumeThread, { threadId: thread }),
        Story.fail(
          Provider.resumeThread,
          ({ driver, providerThreadId }) =>
            new ProviderAdapter.ProviderAdapterResumeThreadError({
              driver,
              providerThreadId,
              providerSessionId: ProviderSessionId.make("missing"),
            }),
        ),
        Story.turnStarts(
          thread,
          /Keep the first decision[\s\S]*Keep the second decision[\s\S]*Continue here/,
        ),
        Story.projection(thread, ({ contextHandoffs }) => {
          assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          assert.deepEqual(contextHandoffs.at(-1)?.coveredRunOrdinals, { from: 1, to: 2 });
        }),
      );
    },
  );

  it.effect("a fresh session is told a prompt was left out when its delivery is unknown", () => {
    const thread = Thread.ref("resume-unknown-prompt");
    return Story.make({
      name: "resume-unknown-prompt",
      providers: { codex: { scriptResumeThread: true } },
    })(
      Story.runningTurn(thread, "Original constraints"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, "Deploy the release", {
          createdBy: "agent",
          creationSource: "server",
        }),
      ),
      Story.call(Provider.startTurn, { threadId: thread, text: "Deploy the release" }),
      Story.fail(Provider.startTurn, Provider.startError("connection closed before the reply")),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ attempts }) => {
        assert.equal(attempts.at(-1)?.promptDelivery, "unconfirmed");
      }),
      Story.emit(Provider.streamEnded(thread)),
      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.resumeThread, { threadId: thread }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerThreadId,
            providerSessionId: ProviderSessionId.make("missing"),
          }),
      ),
      Story.turnStarts(
        thread,
        /^(?![\s\S]*Deploy the release)[\s\S]*Original constraints[\s\S]*left this message out[\s\S]*Continue here/,
      ),
    );
  });

  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  it.effect("[#63941] two Stops during the start keep the native session", () => {
    const thread = Thread.ref("stopped-twice-during-start");
    const stoppedStart = (text: string) => [
      Story.when(Thread.send(thread, text)),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
    ];
    return Story.make({ name: "stopped-twice-during-start" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      ...stoppedStart("First stopped"),
      ...stoppedStart("Second stopped"),
      Story.when(Thread.send(thread, "Continue here")),
      Story.turnStarts(thread, /Continue here$/),
      Story.projection(thread, ({ providerThreads, turnItems }) => {
        assert.equal(providerThreads[0]?.nativeThreadRef?.nativeId, `native:codex:${thread}`);
        assert.isFalse(turnItems.some((item) => item.type === "handoff"));
      }),
    );
  });

  it.effect.each([
    { answered: false, name: "hides the recovery row when no prompt reached the lost session" },
    { answered: true, name: "shows the recovery row when the lost session held a conversation" },
  ])("$name", ({ answered }) => {
    const thread = Thread.ref(`stopped-start-lost-session-${answered}`);
    return Story.make({
      name: `stopped-start-lost-session-${answered}`,
      providers: { codex: { driver: "claudeAgent", scriptResumeThread: true } },
    })(
      ...(answered
        ? [
            Story.runningTurn(thread, "Baseline"),
            Story.emit(Provider.turnCompleted(thread)),
            Story.emit(Provider.streamEnded(thread)),
          ]
        : [Story.when(Thread.create(thread))]),
      Story.when(Thread.send(thread, "First stopped")),
      ...(answered
        ? [
            Story.call(Provider.resumeThread, { threadId: thread }),
            Story.succeed(Provider.resumeThread),
          ]
        : []),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.when(Thread.send(thread, "Second message")),
      Story.call(Provider.resumeThread, { threadId: thread }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("story-session"),
            providerThreadId,
          }),
      ),
      Story.turnStarts(thread, /First stopped[\s\S]*Second message$/),
      Story.projection(thread, ({ turnItems }) => {
        assert.equal(
          turnItems.some((item) => item.type === "handoff"),
          answered,
        );
      }),
    );
  });

  // Codex keeps a rejected input in its native thread, so every later turn on it fails too.
  it.effect.each([
    {
      name: "encrypted history",
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    },
    {
      name: "[#56619] audio input too long",
      code: "badRequest",
      message:
        "The audio input is too long. Please remove or replace the affected audio attachment and try again.",
    },
    {
      name: "[#61812] audio data URL too long",
      code: "other",
      message:
        '{"type":"error","status":400,"error":{"message":"Invalid \'input[6].content[2].audio_url\': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.","type":"invalid_request_error","param":"input[6].content[2].audio_url","code":"string_above_max_length"}}',
    },
    {
      name: "audio input not supported by the model",
      code: "other",
      message:
        '{"error":{"code":"invalid_value","message":"Audio input is not supported by this model.","param":"input","type":"invalid_request_error"}}',
    },
  ])("leaves the native thread after Codex rejects its stored input ($name)", (row) => {
    const thread = Thread.ref("rejected-native-input");
    return Story.make({ name: "rejected-native-input" })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Summarize the attached recordings")),
      Story.turnStarts(thread, "Summarize the attached recordings"),
      Story.emit(Provider.turnFailed(thread, { code: row.code, message: row.message })),
      Story.runs(thread, ["completed", "failed"]),

      Story.when(Thread.send(thread, "Text only follow-up")),
      Story.turnStarts(thread, /Text only follow-up$/),
      Story.projection(thread, ({ providerThreads }) => {
        assert.match(
          providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
          new RegExp(`^native:codex:${thread}:fresh-\\d+$`),
          "the follow-up must leave the native thread that holds the rejected input",
        );
      }),
    );
  });

  it.effect("[#59206] Codex does not get another thread's full message as user input", () => {
    const thread = Thread.ref("inter-thread-receiver");
    const body = `MARKER_UPDATE_BODY ${"recognizable update text ".repeat(80)}`;
    return Story.make({
      name: "inter-thread-receiver",
      providers: { codex: { prefersMessageReferences: true } },
    })(
      Story.runningTurn(thread, "Baseline"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.send(thread, body, {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("inter-thread-sender"),
        }),
      ),
      // Codex keeps every user message verbatim across compactions, so the body must not be one.
      Story.turnStarts(
        thread,
        /^(?![\s\S]*MARKER_UPDATE_BODY)[\s\S]*t3_thread_read .*"itemId":"turn-item:message:/,
      ),
    );
  });

  it.effect(
    "delivers a deferred retry handoff after a bare /compact on a nearly full thread",
    () => {
      const thread = Thread.ref("compact-handoff-budget");
      return Story.make({ name: "compact-handoff-budget" })(
        Story.runningTurn(thread, "Fill the context window"),
        Story.emit(Provider.turnRunning(thread, 195_000)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Interrupted work before compact")),
        Story.turnStarts(thread, "Interrupted work before compact"),
        Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
        Story.advance("1 second"),
        Story.when(Thread.send(thread, "/compact")),
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "Continue after compact")),
        Story.turnStarts(thread, /Interrupted work before compact[\s\S]*Continue after compact/),
        Story.projection(thread, ({ providerThreads, contextHandoffs }) => {
          assert.notMatch(
            providerThreads[0]?.nativeThreadRef?.nativeId ?? "",
            /:fresh-\d+$/,
            "a freshly compacted session must not be discarded as full",
          );
          assert.equal(contextHandoffs.at(-1)?.strategy, "delta_since_target_last_seen");
        }),
      );
    },
  );
});
