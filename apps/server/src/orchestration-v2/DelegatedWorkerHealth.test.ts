import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Health from "./DelegatedWorkerHealth.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

it.effect("nudges and restarts only the original quiet run and parks it after two recoveries", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("parent");
    const childId = ThreadId.make("child");
    const taskId = NodeId.make("task");
    const runId = RunId.make("original-run");
    const at = yield* DateTime.now;
    const parent = liveThreadShell(parentId);
    let child: OrchestrationV2ThreadShell = {
      ...liveThreadShell(childId),
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      forkedFrom: { type: "node", nodeId: taskId },
      latestRunId: runId,
      activeRunId: runId,
    };
    let run: OrchestrationV2Run = {
      id: runId,
      threadId: childId,
      ordinal: 1,
      providerInstanceId: child.providerInstanceId,
      modelSelection: child.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("original"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: at,
      startedAt: at,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    let turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [];
    const task = {
      id: taskId,
      childThreadId: childId,
      origin: "app_owned",
      result: null,
      status: "running",
      prompt: "Do the work.",
    } as OrchestrationV2Subagent;
    const commands: OrchestrationV2ServerCommand[] = [];
    const receipts = new Map<string, CommandReceiptStore.CommandReceiptV2>();
    const dependencies = Layer.mergeAll(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getRecoveryThreadIds: () => Effect.succeed([childId]),
        getThreadRecords: (id) =>
          Effect.succeed(
            id === parentId
              ? { ...idleThreadProjection(parent), subagents: [task] }
              : { ...idleThreadProjection(child), runs: [run], turnItems },
          ),
      }),
      Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        getByCommandId: (id) => Effect.sync(() => Option.fromNullishOr(receipts.get(id))),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.sync(() => child),
        getThreadEventSequence: () => Effect.sync(() => commands.length + 1),
        getMessagesById: () =>
          Effect.succeed(
            new Map([
              [
                run.userMessageId,
                {
                  id: run.userMessageId,
                  threadId: childId,
                  runId,
                  nodeId: null,
                  role: "user",
                  createdBy: "agent",
                  creationSource: "mcp",
                  senderThreadId: parentId,
                  text: task.prompt,
                  attachments: [],
                  streaming: false,
                  createdAt: at,
                  updatedAt: at,
                },
              ],
            ]),
          ),
        dispatch: Effect.fnUntraced(function* (command, expectedSequence) {
          expect(expectedSequence).toBe(commands.length + 1);
          commands.push(command);
          receipts.set(command.commandId, {
            commandId: command.commandId,
            threadId: childId,
            commandType: command.type,
            acceptedAt: yield* DateTime.now,
            resultSequence: commands.length + 1,
            status: "accepted",
            error: null,
          });
          if (
            command.type === "message.dispatch" &&
            command.dispatchMode.type === "restart_active"
          ) {
            run = { ...run, userMessageId: command.messageId };
          }
          if (command.type === "delegated-worker.attention" && command.attention !== null) {
            child = { ...child, delegatedWorkerAttention: command.attention };
          }
          return { sequence: commands.length + 1, storedEvents: [] };
        }),
      }),
    );
    const layer = Health.layer.pipe(Layer.provide(dependencies));
    yield* Effect.gen(function* () {
      const { reconcile } = yield* Health.DelegatedWorkerHealth;
      yield* TestClock.adjust("10 minutes");
      turnItems = [
        { type: "dynamic_tool", status: "running", updatedAt: at } as OrchestrationV2TurnItem,
      ];
      yield* reconcile;
      expect(commands).toHaveLength(0);
      turnItems = [];
      child = {
        ...child,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval"),
          kind: "user_input",
          createdAt: at,
        },
      };
      yield* reconcile;
      expect(commands).toHaveLength(0);
      child = { ...child, pendingRuntimeRequest: null, latestUserAuthoredMessageAt: at };
      yield* reconcile;
      expect(commands).toHaveLength(0);
      child = { ...child, latestUserAuthoredMessageAt: null };
      yield* reconcile;
      expect(commands[0]).toMatchObject({
        dispatchMode: { type: "steer_active", targetRunId: runId },
      });
      yield* TestClock.adjust("4 minutes");
      yield* reconcile;
      expect(commands).toHaveLength(1);
    }).pipe(Effect.provide(layer));

    yield* Effect.gen(function* () {
      const { reconcile } = yield* Health.DelegatedWorkerHealth;
      yield* TestClock.adjust("1 minute");
      yield* reconcile;
      yield* reconcile;
      expect(commands[1]).toMatchObject({
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      expect(commands).toHaveLength(2);
      yield* TestClock.adjust("10 minutes");
      yield* reconcile;
      yield* TestClock.adjust("5 minutes");
      yield* reconcile;
      expect(commands[3]).toMatchObject({
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      yield* TestClock.adjust("10 minutes");
      yield* reconcile;
      yield* TestClock.adjust("1 hour");
      yield* reconcile;
      expect(commands).toHaveLength(5);
      expect(child.delegatedWorkerAttention).toMatchObject({ runId, reason: "stalled" });
    }).pipe(Effect.provide(layer));
  }),
);
