import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  HubTask,
  RunId,
  RuntimeRequestId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  DispatchModeLimit,
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Hubs from "./HubService.ts";

const coordinator = ThreadId.make("orchestrator:test");
const shell = liveThreadShell(coordinator);
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
const signedIn: ServerProvider = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [
    { slug: "older", name: "Older", isCustom: false, capabilities: null },
    {
      slug: modelSelection.model,
      name: "Default",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};
const signedOut: ServerProvider = {
  ...signedIn,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  auth: { status: "unauthenticated" },
};

const setup = Effect.fnUntraced(function* (
  acknowledgeLaunch = false,
  initialRunStatus: OrchestrationV2Run["status"] = "running",
  localDefaultBranch: string | null = "trunk",
) {
  const fs = yield* FileSystem.FileSystem;
  const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-" });
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-state-" });
  const launches = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const worker = yield* Ref.make<OrchestrationV2Run | null>(null);
  const commands = yield* Ref.make(new Set<string>());
  const items = yield* Ref.make<ReadonlyArray<OrchestrationV2TurnItem>>([]);
  const providerTurns = yield* Ref.make<ReadonlyArray<OrchestrationV2ProviderTurn>>([]);
  const overrides = yield* Ref.make<Partial<typeof shell>>({});
  const coordinatorOverrides = yield* Ref.make<Partial<typeof shell>>({});
  const workerModes = yield* Ref.make<Partial<DispatchModes>>({});
  const dispatchLimits = yield* Ref.make<ReadonlyArray<DispatchModes | undefined>>([]);
  const failAfterInterrupt = yield* Ref.make(false);
  const reports = yield* Queue.unbounded<ThreadManagement.ThreadManagementSendInput>();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO coordinator_hubs (thread_id, config)
    VALUES (${coordinator}, ${JSON.stringify({ projectId: shell.projectId, concurrency: 1, instructions: "", paused: true })})
  `;
  const dispatch = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    const limit = yield* DispatchModeLimit;
    yield* Ref.update(dispatchLimits, (rows) => [...rows, limit]);
    if (command.type === "thread.create") {
      if (limit !== undefined && exceededDispatchModeLimit(limit, command)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
        });
      }
      yield* Ref.set(workerModes, {
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
      });
    }

    if (!acknowledgeLaunch) {
      yield* Queue.offer(launches, command);
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      });
    }
    const prior = yield* Ref.get(commands);
    if (prior.has(command.commandId)) return { sequence: 1, storedEvents: [] };
    yield* Ref.set(commands, new Set([...prior, command.commandId]));
    const messageId =
      command.type === "thread.create"
        ? command.initialMessage?.messageId
        : command.type === "message.dispatch" && command.dispatchMode.type === "start_immediately"
          ? command.messageId
          : undefined;
    if (messageId !== undefined && "threadId" in command) {
      const now = yield* DateTime.now;
      yield* Ref.set(worker, {
        id: RunId.make(command.type === "thread.create" ? "hub-worker-run" : `run:${messageId}`),
        threadId: command.threadId,
        ordinal: 1,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: command.type === "thread.create" ? initialRunStatus : "running",
        requestedAt: now,
        startedAt: command.type === "thread.create" && initialRunStatus === "starting" ? null : now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      });
    }
    if (command.type === "run.interrupt") {
      const now = yield* DateTime.now;
      yield* Ref.update(worker, (run) => run && { ...run, status: "interrupted" as const });
      yield* Ref.set(items, [
        {
          type: "run_interrupt_request",
          message: command.reason,
          updatedAt: now,
        } as OrchestrationV2TurnItem,
      ]);
      if (yield* Ref.get(failAfterInterrupt)) {
        yield* Queue.offer(launches, command);
        return yield* Effect.never;
      }
    }
    yield* Queue.offer(launches, command);
    return { sequence: 1, storedEvents: [] };
  });
  const layer = Hubs.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ServerConfig)({ stateDir } as ServerConfig["Service"]),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadEventSequence: () => Effect.succeed(1),
          getThreadShell: (id) =>
            Effect.all([
              Ref.get(worker),
              Ref.get(overrides),
              Ref.get(coordinatorOverrides),
              Ref.get(workerModes),
            ]).pipe(
              Effect.map(([run, overrides, coordinatorOverrides, workerModes]) => {
                if (id === coordinator) return { ...shell, ...coordinatorOverrides };
                if (run === null || run.threadId !== id) return null;
                return {
                  ...liveThreadShell(id),
                  ...workerModes,
                  latestRunId: run.id,
                  activeRunId: ThreadManagement.isTerminalRunStatus(run.status) ? null : run.id,
                  updatedAt: run.requestedAt,
                  ...overrides,
                };
              }),
            ),
          getThreadRecords: (id) =>
            Effect.all([Ref.get(worker), Ref.get(items), Ref.get(providerTurns)]).pipe(
              Effect.map(([run, turnItems, providerTurns]) => ({
                ...idleThreadProjection(liveThreadShell(id)),
                runs: run === null ? [] : [run],
                turnItems,
                providerTurns,
              })),
            ),
          assertProviderInstanceEnabled: () => Effect.void,
          dispatch,
          sendToThread: (input) =>
            Queue.offer(reports, input).pipe(
              Effect.as({} as ThreadManagement.ThreadManagementSendResult),
            ),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed(localDefaultBranch),
          queryDefaultBranchName: () => Effect.succeed("advertised"),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          isNonGitProject: () => Effect.succeed(false),
          launch: ({ workspaceStrategy, initialMessage, threadId, ...input }) =>
            threadId === undefined
              ? Effect.die("Launches name their thread")
              : dispatch({
                  ...input,
                  type: "thread.create",
                  threadId,
                  branch: null,
                  worktreePath: null,
                  ...(initialMessage === undefined
                    ? {}
                    : {
                        initialMessage: {
                          ...initialMessage,
                          messageId: initialMessage.messageId!,
                          workspaceStrategy,
                        },
                      }),
                } as OrchestrationV2ServerCommand).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ThreadLaunch.ThreadLaunchError({
                        operation: "create-thread",
                        commandId: input.commandId,
                        projectId: input.projectId,
                        cause,
                      }),
                  ),
                  Effect.as({} as ThreadLaunch.ThreadLaunchResult),
                ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([signedOut, signedIn]),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: shell.projectId,
              title: "Hub test",
              workspaceRoot,
              repositoryIdentity: null,
              faviconPath: null,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
              groupId: null,
            }),
        }),
      ),
    ),
  );
  return {
    layer,
    launches,
    reports,
    workspaceRoot,
    stateDir,
    items,
    worker,
    overrides,
    coordinatorOverrides,
    dispatchLimits,
    failAfterInterrupt,
    providerTurns,
  };
});

it.effect("keeps FIFO capacity and redelivers only the same durable launch for a task key", () =>
  Effect.gen(function* () {
    const { layer, launches, reports } = yield* setup(false, "running", null);
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      const config = {
        concurrency: 1,
        paused: true,
        instructions: "Report changes.",
      };
      yield* hubs.configure(coordinator, config);
      const draft = { key: "first", title: "First", prompt: "Implement first", modelSelection };
      const before = yield* hubs.task(coordinator, { action: "add", task: draft, enqueue: false });
      const edited = { ...draft, modelSelection: { ...modelSelection, model: "gpt-6-luna" } };
      yield* hubs.task(coordinator, { action: "edit", task: edited });
      yield* hubs.task(coordinator, { action: "queue", key: draft.key });
      const replay = yield* hubs.task(coordinator, { action: "add", task: draft, enqueue: true });
      expect(replay.tasks).toMatchObject([
        {
          state: "queued",
          workerThreadId: before.tasks[0]?.workerThreadId,
          modelSelection: edited.modelSelection,
        },
      ]);
      yield* hubs.task(
        coordinator,
        { action: "add", task: { ...draft, key: "second" }, enqueue: true },
        broadModes,
      );
      yield* hubs.configure(coordinator, { ...config, paused: false });

      const first = yield* Queue.take(launches);
      expect(first).toMatchObject({
        type: "thread.create",
        modelSelection: edited.modelSelection,
        initialMessage: {
          text: expect.stringContaining("Report changes."),
          workspaceStrategy: { baseRef: "origin/advertised", startFromOrigin: true },
        },
      });
      yield* TestClock.adjust("3 minutes");
      expect(yield* Queue.take(launches)).toEqual(first);
      yield* TestClock.adjust("3 minutes");
      expect(yield* Queue.take(launches)).toEqual(first);
      yield* TestClock.adjust("3 minutes");
      const second = yield* Queue.take(launches);
      expect(second.commandId).not.toBe(first.commandId);
      const snapshot = yield* Stream.runHead(hubs.subscribe(coordinator));
      expect(snapshot).toMatchObject({
        value: {
          tasks: [
            { key: "first", state: "waiting_on_user", recoveryAttempts: 2 },
            { key: "second", state: "dispatching", recoveryAttempts: 0 },
          ],
        },
      });
      const stopped = yield* hubs.task(coordinator, { action: "stop", key: "first" });
      expect(stopped.tasks[0]?.state).toBe("cancelled");

      // Its worker chat was never created, so there is nothing to link to.
      yield* TestClock.adjust("10 minutes");
      const unstarted = yield* Queue.takeAll(reports);
      expect(unstarted).toMatchObject([
        { text: expect.stringMatching(/^Task "First" \(key second\) is now waiting_on_user\./) },
      ]);
      expect(unstarted[0]).not.toHaveProperty("senderThreadId");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect(
  "keeps tasks and documents across restarts, outside the checkout, and rejects stale writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { layer, workspaceRoot } = yield* setup();
      const memory = { kind: "memory" } as const;
      const entry = { kind: "library", name: "conventions" } as const;
      const initial = yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        yield* hubs.configure(coordinator, {
          concurrency: 8,
          paused: true,
          instructions: "",
        });
        yield* hubs.task(coordinator, {
          action: "add",
          task: { key: "review", title: "Review", prompt: "Review the queue", modelSelection },
          enqueue: false,
        });
        yield* hubs.writeDocument(coordinator, {
          action: "write",
          document: memory,
          expectedVersion: null,
          text: "Shared decision",
        });
        return yield* hubs.writeDocument(coordinator, {
          action: "write",
          document: entry,
          expectedVersion: null,
          text: "Local convention",
        });
      }).pipe(Effect.provide(layer));

      yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        expect((yield* hubs.get(coordinator)).tasks).toMatchObject([
          { key: "review", state: "todo" },
        ]);
        const documents = yield* hubs.readDocuments(coordinator, { action: "list" });
        expect(documents.entries).toMatchObject([
          { document: memory, version: expect.any(String) },
          { document: entry, version: initial.entries[0]?.version },
        ]);
        const error = yield* Effect.flip(
          hubs.writeDocument(coordinator, {
            action: "write",
            document: entry,
            expectedVersion: null,
            text: "Stale write",
          }),
        );
        expect(error.message).toContain("changed");
        expect(
          (yield* hubs.readDocuments(coordinator, { action: "read", document: entry })).text,
        ).toBe("Local convention");

        const second = yield* hubs.writeDocument(coordinator, {
          action: "write",
          document: entry,
          expectedVersion: initial.entries[0]!.version,
          text: "Second version",
        });
        const thirdChange = {
          action: "write",
          document: entry,
          expectedVersion: second.entries[0]!.version,
          text: "Third version",
        } as const;
        const third = yield* hubs.writeDocument(coordinator, thirdChange);
        expect(yield* hubs.writeDocument(coordinator, thirdChange)).toEqual(third);
        expect(
          (yield* hubs.readDocuments(coordinator, {
            action: "history",
            document: entry,
          })).entries.map((version) => version.version),
        ).toEqual([
          third.entries[0]!.version,
          second.entries[0]!.version,
          initial.entries[0]!.version,
        ]);
        expect(
          (yield* hubs.readDocuments(coordinator, {
            action: "read",
            document: entry,
            version: initial.entries[0]!.version!,
          })).text,
        ).toBe("Local convention");
        expect(yield* fs.readDirectory(workspaceRoot)).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("nudges a quiet worker and resumes a fenced recovery after restart", () =>
  Effect.gen(function* () {
    const { layer, launches, failAfterInterrupt, items, providerTurns, dispatchLimits } =
      yield* setup(true);
    yield* Ref.set(failAfterInterrupt, true);
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      yield* hubs.configure(coordinator, {
        concurrency: 1,
        paused: false,
        instructions: "",
      });
      yield* hubs.task(
        coordinator,
        {
          action: "add",
          task: {
            key: "slow",
            title: "Slow worker",
            prompt: "Review queue safety",
            modelSelection,
          },
          enqueue: true,
        },
        narrowModes,
      );
      const launch = yield* Queue.take(launches);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "message.dispatch",
        threadId: launch.type === "thread.create" && launch.threadId,
        text: expect.stringContaining("status update"),
        dispatchMode: { type: "steer_active", targetRunId: "hub-worker-run" },
      });
      yield* TestClock.adjust("4 minutes");
      expect(yield* Queue.size(launches)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "run.interrupt",
        runId: "hub-worker-run",
      });
    }).pipe(Effect.provide(layer));

    yield* Ref.set(providerTurns, [{ status: "running" } as OrchestrationV2ProviderTurn]);
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      yield* TestClock.adjust("15 seconds");
      expect(yield* Queue.size(launches)).toBe(0);
      yield* Ref.set(providerTurns, []);
      yield* TestClock.adjust("15 seconds");
      const resend = yield* Queue.take(launches);
      expect(resend).toMatchObject({
        type: "message.dispatch",
        text: expect.stringContaining("Review queue safety"),
        dispatchMode: { type: "start_immediately" },
      });
      yield* TestClock.adjust("15 seconds");
      expect((yield* hubs.get(coordinator)).tasks).toMatchObject([{ recoveryAttempts: 1 }]);
      expect(yield* Queue.size(launches)).toBe(0);
      yield* Ref.set(failAfterInterrupt, false);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "message.dispatch",
        dispatchMode: { type: "steer_active" },
      });
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.take(launches)).toMatchObject({ type: "run.interrupt" });
      yield* TestClock.adjust("15 seconds");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "message.dispatch",
        dispatchMode: { type: "start_immediately" },
      });
      yield* TestClock.adjust("10 minutes");
      expect((yield* hubs.get(coordinator)).tasks).toMatchObject([
        { state: "waiting_on_user", stalled: true, recoveryAttempts: 2 },
      ]);
      expect(yield* Queue.size(launches)).toBe(0);
      yield* hubs.task(coordinator, { action: "retry", key: "slow" });
      expect(yield* Queue.take(launches)).toMatchObject({ type: "run.interrupt" });
      yield* TestClock.adjust("15 seconds");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "message.dispatch",
        dispatchMode: { type: "start_immediately" },
      });
      yield* Ref.set(items, []);
      expect((yield* hubs.get(coordinator)).tasks).toMatchObject([{ recoveryAttempts: 0 }]);
      expect(yield* Queue.size(launches)).toBe(0);
      expect(
        (yield* Ref.get(dispatchLimits)).every(
          (limit) =>
            limit?.runtimeMode === narrowModes.runtimeMode &&
            limit.interactionMode === narrowModes.interactionMode,
        ),
      ).toBe(true);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("leaves tool execution, pending approvals and user turns alone", () =>
  Effect.gen(function* () {
    const { layer, launches, items, overrides } = yield* setup(true);
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      yield* hubs.configure(coordinator, {
        concurrency: 1,
        paused: false,
        instructions: "",
      });
      yield* hubs.task(coordinator, {
        action: "add",
        task: { key: "protected", title: "Protected", prompt: "Review the queue", modelSelection },
        enqueue: true,
      });
      yield* Queue.take(launches);
      const now = yield* DateTime.now;
      yield* Ref.set(items, [
        { type: "command_execution", status: "running", updatedAt: now } as OrchestrationV2TurnItem,
      ]);
      yield* TestClock.adjust("15 minutes");
      expect(yield* Queue.size(launches)).toBe(0);

      yield* Ref.set(items, []);
      yield* Ref.set(overrides, {
        pendingRuntimeRequest: {
          kind: "user_input",
          id: RuntimeRequestId.make("hub-question"),
          createdAt: now,
        },
      });
      yield* TestClock.adjust("15 minutes");
      expect((yield* hubs.get(coordinator)).tasks).toMatchObject([
        { state: "waiting_on_user", stalled: false, runId: "hub-worker-run" },
      ]);
      expect(yield* Queue.size(launches)).toBe(0);

      yield* Ref.set(overrides, { latestUserAuthoredMessageAt: yield* DateTime.now });
      yield* TestClock.adjust("15 minutes");
      expect(yield* Queue.size(launches)).toBe(0);
      expect(
        yield* Effect.flip(hubs.task(coordinator, { action: "retry", key: "protected" })),
      ).toMatchObject({ _tag: "HubError" });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("recovers a worker that has a run but never finishes starting", () =>
  Effect.gen(function* () {
    const { layer, launches } = yield* setup(true, "starting");
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      yield* hubs.configure(coordinator, {
        concurrency: 1,
        paused: false,
        instructions: "",
      });
      yield* hubs.task(coordinator, {
        action: "add",
        task: { key: "start", title: "Start", prompt: "Review the queue", modelSelection },
        enqueue: true,
      });
      const launch = yield* Queue.take(launches);
      yield* TestClock.adjust("2 minutes");
      expect(yield* Queue.size(launches)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "run.interrupt",
        runId: "hub-worker-run",
      });
      yield* TestClock.adjust("15 seconds");
      expect(yield* Queue.take(launches)).toMatchObject({
        type: "message.dispatch",
        threadId: launch.type === "thread.create" && launch.threadId,
        dispatchMode: { type: "start_immediately" },
      });
      expect((yield* hubs.get(coordinator)).tasks[0]?.recoveryAttempts).toBe(1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

const narrowModes = { runtimeMode: "auto-accept-edits", interactionMode: "plan" } as const;
const broadModes = { runtimeMode: "full-access", interactionMode: "default" } as const;

it.effect(
  "persists agent limits through a paused queue, service restart, and launch redelivery",
  () =>
    Effect.gen(function* () {
      const { layer, launches, coordinatorOverrides, dispatchLimits } = yield* setup();
      const config = { concurrency: 1, paused: true, instructions: "" };
      const task = { key: "bounded", title: "Bounded", prompt: "Review the queue", modelSelection };
      yield* Ref.set(coordinatorOverrides, narrowModes);
      yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        yield* hubs.configure(coordinator, config);
        yield* hubs.task(coordinator, { action: "add", task, enqueue: true }, narrowModes);
        expect(yield* Queue.size(launches)).toBe(0);
      }).pipe(Effect.provide(layer));

      yield* Ref.set(coordinatorOverrides, broadModes);
      yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        yield* hubs.configure(coordinator, { ...config, paused: false });
        const initial = yield* Queue.take(launches);
        expect(initial).toMatchObject({ type: "thread.create", ...narrowModes });
        yield* TestClock.adjust("3 minutes");
        expect(yield* Queue.take(launches)).toEqual(initial);
        expect(yield* Ref.get(dispatchLimits)).toEqual([narrowModes, narrowModes]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect.each(["recorded", "legacy"] as const)(
  "blocks recovery with $0 limits while allowing a user's run-scoped Stop",
  (provenance) =>
    Effect.gen(function* () {
      const { layer, launches, overrides, dispatchLimits } = yield* setup(true);
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        yield* hubs.configure(coordinator, {
          concurrency: 1,
          paused: false,
          instructions: "",
        });
        const key = "protected";
        yield* hubs.task(
          coordinator,
          {
            action: "add",
            task: { key, title: "Protected", prompt: "Review the queue", modelSelection },
            enqueue: true,
          },
          provenance === "recorded" ? narrowModes : undefined,
        );
        const initialModes = provenance === "recorded" ? narrowModes : broadModes;
        expect(yield* Queue.take(launches)).toMatchObject({
          type: "thread.create",
          ...initialModes,
        });
        if (provenance === "legacy") {
          yield* sql`
          UPDATE coordinator_hub_tasks SET task = json_remove(task, '$.modeCeiling', '$.launchModes')
          WHERE coordinator_thread_id = ${coordinator} AND task_key = ${key}
        `;
        } else {
          yield* TestClock.adjust("10 minutes");
          expect(yield* Queue.take(launches)).toMatchObject({
            type: "message.dispatch",
            dispatchMode: { type: "steer_active" },
          });
          expect(yield* Ref.get(dispatchLimits)).toEqual([narrowModes, narrowModes]);
          yield* Ref.set(overrides, broadModes);
        }
        yield* TestClock.adjust("5 minutes");
        expect(yield* Queue.size(launches)).toBe(0);
        expect((yield* hubs.get(coordinator)).tasks[0]).toMatchObject({
          state: "waiting_on_user",
          stalled: true,
          runId: "hub-worker-run",
          statusDetail: expect.stringContaining("modes exceed"),
        });
        expect(
          yield* Effect.flip(hubs.task(coordinator, { action: "retry", key }, broadModes)),
        ).toMatchObject({ message: expect.stringContaining("modes exceed") });
        expect(
          yield* Effect.flip(hubs.task(coordinator, { action: "stop", key }, broadModes)),
        ).toMatchObject({ message: expect.stringContaining("modes exceed") });

        yield* hubs.task(coordinator, { action: "stop", key });
        expect(yield* Queue.take(launches)).toMatchObject({
          type: "run.interrupt",
          runId: "hub-worker-run",
        });
        expect(yield* Ref.get(dispatchLimits)).toEqual(
          provenance === "recorded"
            ? [narrowModes, narrowModes, undefined]
            : [broadModes, undefined],
        );
        yield* TestClock.adjust("15 seconds");
        expect((yield* hubs.get(coordinator)).tasks[0]?.state).toBe("cancelled");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect(
  "bounds history and queue reads, paginates settled tasks by completion, and still launches FIFO",
  () =>
    Effect.gen(function* () {
      const { layer, launches } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const encode = Schema.encodeEffect(Schema.fromJsonString(HubTask));
      yield* Effect.gen(function* () {
        const hubs = yield* Hubs.HubService;
        const config = { concurrency: 1, paused: true, instructions: "" };
        yield* hubs.configure(coordinator, config);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const state of ["completed", "queued"] as const) {
              for (let index = 0; index < 144; index++) {
                const key = `${state}-${index}`;
                const task = yield* encode({
                  key,
                  title: key,
                  prompt: key,
                  modelSelection,
                  state,
                  workerThreadId: ThreadId.make(`hub-worker:${key}`),
                  runId: null,
                  statusDetail: null,
                  recoveryAttempts: 0,
                  updatedAt: DateTime.formatIso(
                    DateTime.makeUnsafe(index === 0 ? 1_000 : Math.floor(index / 2)),
                  ),
                });
                yield* sql`
              INSERT INTO coordinator_hub_tasks (coordinator_thread_id, task_key, state, task)
              VALUES (${coordinator}, ${key}, ${state}, ${task})
            `;
              }
            }
          }),
        );
        const current = yield* Stream.runHead(hubs.subscribe(coordinator));
        expect(Option.isSome(current)).toBe(true);
        const snapshot = Option.getOrThrow(current);
        expect(snapshot.tasks).toHaveLength(32);
        expect(
          snapshot.tasks.filter(({ state }) => state === "completed").map(({ key }) => key),
        ).toContain("completed-0");
        expect(snapshot.tasks.filter(({ state }) => state === "queued")[0]?.key).toBe("queued-0");
        const settledIds = snapshot.tasks
          .filter(({ state }) => state === "completed")
          .map(({ key }) => key);
        let cursor = snapshot.nextTaskCursors?.settled;
        while (cursor != null) {
          const page = yield* hubs.tasksPage(coordinator, { bucket: "settled", cursor });
          expect(page.tasks.length).toBeLessThanOrEqual(16);
          settledIds.push(...page.tasks.map(({ key }) => key));
          cursor = page.nextCursor;
        }
        expect(new Set(settledIds).size).toBe(144);
        expect(settledIds).toHaveLength(144);
        const queueCursor = snapshot.nextTaskCursors?.queued;
        expect(queueCursor).toBeTruthy();
        expect(
          (yield* hubs.tasksPage(coordinator, { bucket: "queued", cursor: queueCursor! })).tasks[0]
            ?.key,
        ).toBe("queued-16");

        // A row outside the dispatch window must never be decoded to choose its head.
        yield* sql`UPDATE coordinator_hub_tasks SET task = '{}' WHERE task_key = 'queued-143'`;
        yield* hubs.configure(coordinator, { ...config, paused: false });
        const launched = yield* Queue.take(launches);
        expect(launched).toMatchObject({
          type: "thread.create",
          title: "queued-0",
          runtimeMode: "approval-required",
          interactionMode: "plan",
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("opens one orchestrator per project and moves its tasks when the chat was deleted", () =>
  Effect.gen(function* () {
    const { layer, launches, coordinatorOverrides } = yield* setup(true);
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      expect(yield* hubs.open(shell.projectId)).toBe(coordinator);
      expect(yield* Queue.size(launches)).toBe(0);
      yield* hubs.task(coordinator, {
        action: "add",
        task: { key: "kept", title: "Kept", prompt: "Review the queue", modelSelection },
        enqueue: false,
      });

      yield* Ref.set(coordinatorOverrides, { deletedAt: yield* DateTime.now });
      const replacement = yield* hubs.open(shell.projectId);
      expect(replacement).not.toBe(coordinator);
      const created = yield* Queue.take(launches);
      expect(created).toMatchObject({
        type: "thread.create",
        threadId: replacement,
        modelSelection,
      });
      expect(created).not.toHaveProperty("initialMessage");
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT coordinator_thread_id AS id, task_key AS key FROM coordinator_hub_tasks`,
      ).toEqual([{ id: replacement, key: "kept" }]);
      expect(yield* sql`SELECT thread_id AS id FROM coordinator_hubs`).toEqual([
        { id: replacement },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);

it.effect("waits out worktree setup, then reports an agent's finished task once", () =>
  Effect.gen(function* () {
    const { layer, launches, reports, worker, overrides } = yield* setup(true, "preparing");
    yield* Effect.gen(function* () {
      const hubs = yield* Hubs.HubService;
      yield* hubs.configure(coordinator, { concurrency: 1, paused: false, instructions: "" });
      const task = { key: "slow", title: "Slow setup", prompt: "Review the queue", modelSelection };
      yield* hubs.task(coordinator, { action: "add", task, enqueue: true }, broadModes);
      expect(yield* Queue.take(launches)).toMatchObject({
        initialMessage: { workspaceStrategy: { type: "worktree", baseRef: "origin/trunk" } },
      });
      yield* TestClock.adjust("20 minutes");
      expect(yield* Queue.size(launches)).toBe(0);

      yield* Ref.update(worker, (run) => run && { ...run, status: "completed" as const });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.takeAll(reports)).toMatchObject([
        {
          threadId: coordinator,
          text: expect.stringMatching(
            /^Task \[Slow setup\]\(t3-thread:\/\/v1\/hub-worker:\S+\) \(key slow\) is now completed\./,
          ),
        },
      ]);

      yield* Ref.set(worker, null);
      yield* hubs.task(coordinator, {
        action: "add",
        task: { ...task, key: "by-user" },
        enqueue: true,
      });
      yield* Queue.take(launches);
      yield* Ref.update(worker, (run) => run && { ...run, status: "completed" as const });
      yield* TestClock.adjust("1 minute");
      expect((yield* hubs.get(coordinator)).tasks[1]?.state).toBe("completed");
      expect(yield* Queue.size(reports)).toBe(0);

      yield* Ref.set(worker, null);
      const stopped = { ...task, key: "stopped-in-chat" };
      yield* hubs.task(coordinator, { action: "add", task: stopped, enqueue: true }, broadModes);
      yield* Queue.take(launches);
      yield* Ref.set(overrides, { latestRunStopRequested: true });
      yield* TestClock.adjust("1 minute");
      yield* Ref.update(worker, (run) => run && { ...run, status: "interrupted" as const });
      yield* TestClock.adjust("1 minute");
      expect(
        (yield* hubs.get(coordinator)).tasks.find(({ key }) => key === stopped.key)?.state,
      ).toBe("cancelled");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, NodeServices.layer))),
);
