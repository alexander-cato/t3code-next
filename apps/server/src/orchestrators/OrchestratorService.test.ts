import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  isOrchestratorThreadId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  type ScheduledTask,
  type ScheduledTaskListResult,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandRejectedError,
  WORKSPACE_PREPARATION_INPUT,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import OrchestratorAgentsMigration from "../persistence/ForkMigrations/127_OrchestratorAgents.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrators from "./OrchestratorService.ts";
import * as OrchestratorStore from "./OrchestratorStore.ts";

const lead = ThreadId.make("orchestrator:lead");
const ann = ThreadId.make("thread:ann");
const bob = ThreadId.make("thread:bob");
const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);

type Shell = Partial<OrchestrationV2ThreadShell>;
type Report = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

const idle: Shell = { activeRunId: null, status: "completed", updatedAt: at(0) };
const finished = (run: string, shell: Shell = {}): Shell => ({
  ...idle,
  latestRunId: RunId.make(run),
  ...shell,
});
const working = (run: string, shell: Shell = {}): Shell => ({
  status: "running",
  activeRunId: RunId.make(run),
  latestRunId: RunId.make(run),
  latestRunStartedAt: at(0),
  ...shell,
});

const insertThread = Effect.fnUntraced(function* (
  id: ThreadId,
  row: {
    readonly projectId?: string;
    readonly title?: string;
    readonly archived?: boolean;
    readonly payload?: object;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: id,
    project_id: row.projectId ?? "project",
    title: row.title ?? id,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: row.archived === true ? "2026-01-01T00:00:00.000Z" : null,
    payload_json: JSON.stringify(row.payload ?? {}),
  })}`;
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orchestrators-" });
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const replies = new Map<string, string>();
  const activatedAt = new Map<string, DateTime.Utc>();
  const preparedAt = new Map<string, DateTime.Utc>();
  const runs = new Map<string, Pick<OrchestrationV2Run, "requestedAt" | "startedAt">>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const reports = yield* Queue.unbounded<Report>();
  /** The engine answers a refused command id the same way ever after. */
  const refuse = { next: false, ids: new Set<string>(), seen: yield* Queue.unbounded<string>() };
  const started = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
  const scheduledTasks = yield* Queue.unbounded<ScheduledTaskListResult>();
  const queuedLaunch = {
    before: (_: ThreadLaunch.ThreadLaunchInput): Effect.Effect<void> => Effect.void,
  };

  const put = (id: ThreadId, shell: Shell) => {
    shells.set(id, { ...liveThreadShell(id), latestRunId: null, ...idle, ...shell });
  };
  /** Changes a chat the way the engine does: its shell first, then the event. */
  const change = (id: ThreadId, shell: Shell) =>
    Effect.sync(() => put(id, shell)).pipe(
      Effect.andThen(
        Queue.offer(events, { type: "run.updated", threadId: id } as OrchestrationV2DomainEvent),
      ),
    );
  put(lead, finished("run:lead"));

  const threads = {
    getThreadShell: (id: ThreadId) => Effect.sync(() => shells.get(id) ?? null),
  };
  const layer = Orchestrators.layer.pipe(
    Layer.provideMerge(OrchestratorStore.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ServerConfig)({ stateDir } as ServerConfig["Service"]),
        Layer.mock(ProjectionStore.ProjectionStoreV2)(threads),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          ...threads,
          streamDomainEvents: Stream.fromQueue(events),
          getThreadRecords: (id, _records, options) =>
            Effect.sync(() => ({
              ...idleThreadProjection(liveThreadShell(id)),
              runs: (options?.runIds ?? []).flatMap((runId) => {
                const shell = shells.get(id);
                const run =
                  runs.get(runId) ??
                  (shell?.activeRunId === runId
                    ? { requestedAt: at(0), startedAt: shell.latestRunStartedAt ?? null }
                    : undefined);
                return run === undefined
                  ? []
                  : [{ ...run, id: runId, status: shell?.status } as OrchestrationV2Run];
              }),
              turnItems: (options?.turnItemRunIds ?? []).flatMap((runId) => {
                if (runId === null) return [];
                const types = options?.turnItemTypes;
                const activation = activatedAt.get(runId);
                const preparation = preparedAt.get(runId);
                const starterType = preparation === undefined ? "notification" : "user_message";
                const reply = replies.get(runId);
                const itemBase = {
                  threadId: id,
                  runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  status: "completed",
                  title: null,
                } as const;
                const items: OrchestrationV2TurnItem[] = [];
                if (activation !== undefined && (types?.includes(starterType) ?? true)) {
                  const starter = {
                    ...itemBase,
                    id: TurnItemId.make(`${runId}:starter`),
                    ordinal: 0,
                    startedAt: activation,
                    completedAt: activation,
                    updatedAt: activation,
                  };
                  items.push(
                    starterType === "notification"
                      ? {
                          ...starter,
                          type: "notification",
                          source: { kind: "system" },
                          outcome: "updated",
                          summary: "Wake the worker",
                        }
                      : {
                          ...starter,
                          type: "user_message",
                          createdBy: "user",
                          creationSource: "web",
                          messageId: MessageId.make(`${runId}:user`),
                          inputIntent: "turn_start",
                          text: "Start work",
                          attachments: [],
                        },
                  );
                }
                if (preparation !== undefined && (types?.includes("command_execution") ?? true)) {
                  items.push({
                    ...itemBase,
                    id: TurnItemId.make(`${runId}:preparation`),
                    ordinal: 1,
                    type: "command_execution",
                    input: WORKSPACE_PREPARATION_INPUT,
                    startedAt: activation ?? null,
                    completedAt: preparation,
                    updatedAt: preparation,
                  });
                }
                if (reply !== undefined && (types?.includes("assistant_message") ?? true)) {
                  items.push({
                    ...itemBase,
                    id: TurnItemId.make(`${runId}:reply`),
                    ordinal: 2,
                    type: "assistant_message",
                    messageId: MessageId.make(`${runId}:assistant`),
                    text: reply,
                    streaming: false,
                    startedAt: at(0),
                    completedAt: at(0),
                    updatedAt: at(0),
                  });
                }
                return items;
              }),
            })),
          dispatch: (command) =>
            (command.type !== "message.dispatch"
              ? Effect.void
              : refuse.ids.has(command.commandId) || refuse.next
                ? Effect.sync(() => {
                    refuse.next = false;
                    refuse.ids.add(command.commandId);
                  }).pipe(
                    Effect.andThen(Queue.offer(refuse.seen, command.commandId)),
                    Effect.andThen(
                      new OrchestratorCommandRejectedError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause: "busy",
                      }),
                    ),
                  )
                : Queue.offer(reports, command)
            ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) =>
            queuedLaunch.before(input).pipe(
              Effect.andThen(
                insertThread(input.threadId!, {
                  projectId: input.projectId,
                  title: input.title,
                }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
              ),
              Effect.andThen(Queue.offer(started, input)),
              Effect.as({} as ThreadLaunch.ThreadLaunchResult),
            ),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              version: null,
              models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
              slashCommands: [],
              skills: [],
            },
          ]),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          subscribeList: () => Stream.fromQueue(scheduledTasks),
        }),
        Layer.mock(ProjectService.ProjectService)({
          withProjectLock: (_projectId, effect) => effect,
          getById: (id) =>
            Effect.succeedSome({
              id,
              title: "Acme",
              workspaceRoot: "/projects/acme",
              defaultModelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5",
              },
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
      ),
    ),
  );
  return {
    layer,
    put,
    change,
    replies,
    activatedAt,
    preparedAt,
    runs,
    reports,
    refuse,
    started,
    queuedLaunch,
    stateDir,
    scheduledTasks,
  };
});

const launched = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrators.OrchestratorService, (orchestrators) =>
    orchestrators.launchAgent({ threadId, orchestratorThreadId: lead }, Effect.void),
  );

const layerPlatform = Layer.merge(Sqlite.layerMemory, NodeServices.layer);

// Absent reports are proved by the next one: each `Queue.take` must be exactly the expected news.

it.effect("reports an agent's finished turn once, with its last message", () =>
  Effect.gen(function* () {
    const { layer, put, change, replies, reports } = yield* setup;
    yield* Effect.gen(function* () {
      put(ann, working("run:1"));
      yield* launched(ann);
      replies.set("run:1", "Login is fixed.\nPR 12 is open.");
      yield* change(ann, finished("run:1"));
      const first = yield* Queue.take(reports);
      expect(first).toMatchObject({
        threadId: lead,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "subagent", childThreadId: ann },
          outcome: "completed",
          summary: "thread:ann finished",
        },
      });
      expect(first.text).toContain("finished its turn.\n> Login is fixed.\n> PR 12 is open.");

      yield* change(ann, finished("run:1", { title: "Renamed" }));
      yield* TestClock.adjust("1 minute");
      yield* change(ann, finished("run:2", { status: "failed", lastError: "No credit" }));
      const second = yield* Queue.take(reports);
      expect(second.text).toContain("failed: No credit");
      expect(second.notification?.outcome).toBe("failed");

      // Retrying a failed workspace setup keeps the run.
      yield* change(ann, finished("run:2"));
      expect((yield* Queue.take(reports)).text).toContain("finished its turn.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a turn the user started is reported only after the conversation goes quiet", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      put(ann, working("run:1"));
      yield* launched(ann);
      const chat = (run: string, minute: number) =>
        finished(run, {
          latestRunRequestedAt: at(minute),
          latestUserAuthoredMessageAt: at(minute),
          latestRunCompletedAt: at(minute),
        });
      yield* change(ann, chat("run:1", 0));
      yield* TestClock.adjust("1 minute");
      yield* change(ann, chat("run:2", 1));
      yield* TestClock.adjust("90 seconds");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* TestClock.adjust("1 minute");
      const report = yield* Queue.take(reports);
      expect(report.text).toContain("finished a turn the user asked for.");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("holds news while the orchestrator works, then sends it as one message", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      yield* change(lead, working("run:lead"));
      for (const id of [ann, bob]) {
        put(id, working(`run:${id}`));
        yield* launched(id);
        yield* change(id, finished(`run:${id}`));
      }
      yield* TestClock.adjust("1 minute");
      yield* change(lead, finished("run:lead"));
      const report = yield* Queue.take(reports);
      expect(report.notification?.summary).toBe("2 agents have news");
      expect(report.text).toContain("thread:ann");
      expect(report.text).toContain("thread:bob");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("batches successful siblings while the orchestrator is idle", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      for (const id of [ann, bob]) {
        put(id, working(`run:${id}`));
        yield* launched(id);
      }
      yield* change(ann, finished("run:ann", { latestRunCompletedAt: at(0) }));
      yield* TestClock.adjust("20 seconds");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(bob, finished("run:bob", { latestRunCompletedAt: at(0) }));
      expect((yield* Queue.take(reports)).notification?.summary).toBe("2 agents have news");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("tries a refused report again later", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports, refuse } = yield* setup;
    yield* Effect.gen(function* () {
      put(ann, working("run:1"));
      yield* launched(ann);
      refuse.next = true;
      yield* change(ann, finished("run:1"));
      yield* Queue.take(refuse.seen);
      yield* TestClock.adjust("4 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* TestClock.adjust("2 minutes");
      yield* change(ann, finished("run:1"));
      expect((yield* Queue.take(reports)).text).toContain("finished its turn.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each<{ readonly name: string; readonly still: Shell }>([
  {
    name: "the user stopped",
    still: finished("run:lead", { status: "interrupted", latestRunStopRequested: true }),
  },
  { name: "nobody has written to yet", still: { latestRunId: null } },
])("leaves an orchestrator $name alone until the next message", ({ still }) =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      yield* change(lead, still);
      put(ann, working("run:1"));
      yield* launched(ann);
      yield* change(ann, finished("run:1"));
      yield* TestClock.adjust("1 minute");
      yield* change(ann, finished("run:2"));
      yield* TestClock.adjust("1 minute");
      yield* change(lead, finished("run:after"));
      expect((yield* Queue.take(reports)).commandId).toMatch(/^orchestrator-news:/);
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "asks for help with a question or a silent agent, but not one only the user can answer",
  () =>
    Effect.gen(function* () {
      const { layer, put, change, replies, reports } = yield* setup;
      yield* Effect.gen(function* () {
        const request = (id: string, userOnly: boolean, kind = "user_input") =>
          ({
            id: RuntimeRequestId.make(id),
            kind,
            userOnly,
          }) as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
        put(ann, working("run:1"));
        yield* launched(ann);
        yield* change(
          ann,
          working("run:1", { status: "waiting", pendingRuntimeRequest: request("secret", true) }),
        );
        yield* TestClock.adjust("1 minute");
        yield* change(
          ann,
          working("run:1", {
            status: "waiting",
            pendingRuntimeRequest: request("approve", false, "command_approval"),
          }),
        );
        yield* TestClock.adjust("1 minute");
        yield* change(
          ann,
          working("run:1", { status: "waiting", pendingRuntimeRequest: request("which", false) }),
        );
        const question = yield* Queue.take(reports);
        expect(question.text).toContain("requestId which");
        expect(question.notification?.sourceQuestion).toEqual({
          threadId: ann,
          requestId: "which",
        });

        yield* change(
          ann,
          working("run:1", { status: "waiting", pendingRuntimeRequest: request("which", false) }),
        );
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);

        yield* change(
          ann,
          working("run:1", {
            status: "waiting",
            pendingRuntimeRequest: request("which-again", false),
          }),
        );
        const nextQuestion = yield* Queue.take(reports);
        expect(nextQuestion.commandId).not.toBe(question.commandId);
        expect(nextQuestion.notification?.summary).toBe(question.notification?.summary);
        expect(nextQuestion.notification?.sourceQuestion?.requestId).toBe("which-again");

        replies.set("run:1", "Looking into it.");
        yield* change(ann, working("run:1"));
        yield* TestClock.adjust("25 minutes");
        expect((yield* Queue.take(reports)).text).toContain("no activity for 20 minutes");
        yield* TestClock.adjust("25 minutes");
        yield* change(
          ann,
          finished("run:1", { latestRunStopRequested: true, status: "interrupted" }),
        );
        yield* TestClock.adjust("5 minutes");
        yield* change(ann, finished("run:2"));
        expect((yield* Queue.take(reports)).text).toContain("finished its turn.");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["queue promotion", "provider start", "workspace ready"] as const)(
  "a run counts quiet from %s",
  (clockStart) =>
    Effect.gen(function* () {
      const { layer, put, change, activatedAt, preparedAt, runs, reports } = yield* setup;
      yield* Effect.gen(function* () {
        put(ann, working("run:1"));
        yield* launched(ann);
        yield* change(ann, finished("run:1"));
        expect((yield* Queue.take(reports)).text).toContain("finished its turn.");

        yield* TestClock.adjust("30 minutes");
        activatedAt.set("run:2", clockStart === "workspace ready" ? at(0) : at(30));
        if (clockStart === "workspace ready") preparedAt.set("run:2", at(30));
        runs.set("run:2", { requestedAt: at(0), startedAt: null });
        const starting = working("run:2", {
          status: "starting",
          activityRunStartedAt: at(0),
          latestRunRequestedAt: at(0),
          latestRunStartedAt: null,
        });
        yield* change(ann, starting);
        yield* TestClock.adjust("1 minute");
        const wake =
          clockStart === "provider start"
            ? { ...starting, status: "running" as const, latestRunStartedAt: at(31) }
            : starting;
        if (clockStart === "provider start") {
          runs.set("run:2", { requestedAt: at(0), startedAt: at(31) });
          yield* change(ann, wake);
        }
        yield* TestClock.adjust("14 minutes");
        yield* change(ann, {
          ...wake,
          status: "waiting",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("which"),
            kind: "user_input",
          } as unknown as NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>,
        });
        expect((yield* Queue.take(reports)).text).toContain("requestId which");

        yield* change(ann, wake);
        yield* TestClock.adjust("5 minutes");
        if (clockStart === "provider start") {
          expect(yield* Queue.size(reports)).toBe(0);
          yield* TestClock.adjust("1 minute");
        }
        expect((yield* Queue.take(reports)).text).toContain(
          clockStart === "provider start"
            ? "has shown no activity since its turn started 20 minutes ago."
            : "has been waiting for its turn to start for 20 minutes.",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a chat the user adds reports only what it does next, and nothing once removed", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      put(ann, finished("run:old"));
      put(bob, finished("run:old-bob"));
      yield* orchestrators.setAgent({ threadId: ann, orchestratorThreadId: lead });
      yield* orchestrators.setAgent({ threadId: bob, orchestratorThreadId: lead });
      yield* TestClock.adjust("1 minute");
      yield* orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null });
      yield* change(bob, finished("run:new-bob"));
      yield* TestClock.adjust("1 minute");
      yield* change(ann, finished("run:new"));
      const report = yield* Queue.take(reports);
      expect(report.notification?.summary).toBe("thread:ann finished");

      for (const threadId of [lead, ThreadId.make("thread:missing")]) {
        yield* Effect.flip(orchestrators.setAgent({ threadId, orchestratorThreadId: lead }));
      }
      yield* Effect.flip(orchestrators.setAgent({ threadId: bob, orchestratorThreadId: ann }));
      put(bob, {
        linkOrigin: { sessionId: "link", label: "Laptop", access: "auto-accept-edits" },
      });
      yield* Effect.flip(orchestrators.setAgent({ threadId: bob, orchestratorThreadId: lead }));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a launch that never made its thread leaves no agent behind", () =>
  Effect.gen(function* () {
    const { layer, put } = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const agent = { threadId: ann, orchestratorThreadId: lead };
      yield* Effect.flip(orchestrators.launchAgent(agent, Effect.fail("refused")));
      expect(yield* store.ownerOf(ann)).toBeNull();

      // The thread exists, so its failed first turn is still the orchestrator's to hear about.
      const failed = Effect.sync(() => put(ann, finished("run:1", { status: "failed" }))).pipe(
        Effect.andThen(Effect.fail("setup")),
      );
      yield* Effect.flip(orchestrators.launchAgent(agent, failed));
      expect(yield* store.ownerOf(ann)).toBe(lead);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("opening reuses a provisioned orchestrator and can replace it after deletion", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const projectId = ProjectId.make("project:acme");
      expect(yield* orchestrators.provision(projectId)).toBe(true);
      const initial = (yield* orchestrators.list).orchestrators.find(
        (entry) => entry.projectId === projectId,
      );
      expect(initial?.agents).toEqual([]);
      const [opened, retried] = yield* Effect.all(
        [orchestrators.open(projectId), orchestrators.provision(projectId)],
        { concurrency: "unbounded" },
      );
      expect(opened).toBe(initial?.threadId);
      expect(retried).toBe(true);
      const other = yield* orchestrators.open(ProjectId.make("project:other"));
      expect(other).not.toBe(opened);

      for (const [threadId, orchestratorThreadId] of [
        [ann, opened],
        [bob, other],
      ] as const) {
        yield* store.add({ threadId, orchestratorThreadId, addedBy: "user", reported: null });
      }
      yield* sql`
        UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02'
        WHERE thread_id = ${opened}
      `;
      expect(yield* orchestrators.provision(projectId)).toBe(true);
      expect(
        (yield* orchestrators.list).orchestrators.some((row) => row.projectId === projectId),
      ).toBe(false);
      const fresh = yield* orchestrators.open(projectId);
      expect(fresh).not.toBe(opened);
      expect(yield* store.ownerOf(ann)).toBe(fresh);
      expect(yield* store.ownerOf(bob)).toBe(other);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("lists every open agent but only the newest settled ones", () =>
  Effect.gen(function* () {
    const { layer, scheduledTasks } = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const agents = Array.from({ length: 25 }, (_, index) => ThreadId.make(`thread:${index}`));
      for (const id of [lead, ...agents, bob]) {
        yield* insertThread(id, {
          archived: id === bob,
          payload: id === lead || id === agents[0] ? {} : { settledOverride: "settled" },
        });
        if (!isOrchestratorThreadId(id)) {
          yield* store.add({
            threadId: id,
            orchestratorThreadId: lead,
            addedBy: "user",
            reported: null,
          });
        }
      }
      const { orchestrators: listed } = yield* orchestrators.list;
      expect(listed).toMatchObject([
        { threadId: lead, olderAgentCount: 4, contextUpdatedAt: null },
      ]);
      expect(listed[0]?.agents.map((agent) => agent.threadId)).toEqual([
        agents[0],
        ...agents.slice(5).toReversed(),
      ]);
      expect(listed[0]?.nextWakeAt).toBeUndefined();

      // Its soonest enabled wake shows on the list, so project rows need no task subscription.
      const task = (threadId: ThreadId, nextRunAt: string, enabled = true) =>
        ({ threadId, nextRunAt, enabled }) as ScheduledTask;
      yield* Queue.offer(scheduledTasks, {
        tasks: [
          task(lead, "2026-12-02T09:00:00.000Z"),
          task(lead, "2026-12-01T14:30:00.000Z"),
          task(lead, "2026-12-01T08:00:00.000Z", false),
          task(agents[0]!, "2026-12-01T07:00:00.000Z"),
        ],
      });
      const woken = yield* orchestrators.subscribe.pipe(
        Stream.filter((list) => list.orchestrators[0]?.nextWakeAt !== undefined),
        Stream.runHead,
      );
      expect(woken.pipe(Option.map((list) => list.orchestrators[0]?.nextWakeAt))).toEqual(
        Option.some("2026-12-01T14:30:00.000Z"),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("an orchestrator and its agents share one folder and know their roles", () =>
  Effect.gen(function* () {
    const { layer, put, stateDir } = yield* setup;
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      put(ann, working("run:1"));
      yield* launched(ann);
      const directory = store.directory(liveThreadShell(lead).projectId);
      expect(directory.startsWith(stateDir)).toBe(true);
      expect(yield* store.sharedRoots(ann)).toEqual(yield* store.sharedRoots(lead));
      expect(yield* store.sharedRoots(lead)).toContain(directory);
      expect(yield* store.sharedRoots(bob)).toEqual([]);
      expect(yield* store.turnNote(bob)).toBeUndefined();
      expect(yield* store.turnNote(ann)).toContain(`You work for the orchestrator chat`);

      // Files one chat writes are orders to the rest, so they never reach one with more access.
      put(ann, working("run:1", { runtimeMode: "auto-accept-edits" }));
      expect(yield* store.sharedRoots(ann)).toEqual([]);
      expect(yield* store.turnNote(ann)).toContain("Don't write to it.");
      put(lead, { runtimeMode: "approval-required" });
      expect(yield* store.sharedRoots(ann)).toEqual([]);
      expect(yield* store.turnNote(ann)).not.toContain(directory);

      put(lead, { archivedAt: at(0) });
      expect(yield* store.sharedRoots(ann)).toEqual([]);
      expect(yield* store.turnNote(ann)).toBeUndefined();
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("workers from the old task queue stay with their orchestrator, without old news", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestrator_agents`;
    yield* sql`DROP TABLE orchestrator_briefs`;
    for (const hub of [lead, "thread:older-hub"]) {
      yield* sql`INSERT INTO coordinator_hubs VALUES (${hub}, '{}')`;
      for (const runId of ["run", null]) {
        const task = JSON.stringify({
          workerThreadId: `${hub}:${runId}`,
          runId,
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        yield* sql`
          INSERT INTO coordinator_hub_tasks (coordinator_thread_id, task_key, state, task)
          VALUES (${hub}, ${String(runId)}, 'completed', ${task})
        `;
      }
    }
    yield* OrchestratorAgentsMigration;
    expect(yield* sql`SELECT * FROM orchestrator_agents`).toEqual([
      {
        thread_id: `${lead}:run`,
        orchestrator_thread_id: lead,
        added_by: "orchestrator",
        added_at: "2026-01-01T00:00:00.000Z",
        reported: OrchestratorStore.BASELINE,
      },
    ]);
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "a launch past the agent limit waits in the queue and starts when an agent finishes",
  () =>
    Effect.gen(function* () {
      const { layer, put, change, started } = yield* setup;
      yield* Effect.gen(function* () {
        const orchestrators = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, { projectId });
        yield* orchestrators.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 1 });
        const launchOf = (threadId: ThreadId) =>
          OrchestratorStore.queueableLaunch({
            commandId: CommandId.make(`launch:${threadId}`),
            threadId,
            projectId,
            title: `Fix ${threadId}`,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: { text: "Fix it.", attachments: [] },
            createdBy: "agent",
            creationSource: "mcp",
          });
        const launch = (threadId: ThreadId, bypassLimit = false) =>
          orchestrators.launchAgent(
            { threadId, orchestratorThreadId: lead },
            Effect.succeed("started"),
            launchOf(threadId),
            bypassLimit,
          );

        put(ann, working("run:1"));
        expect(yield* launch(ann)).toBe("started");
        expect(yield* launch(bob)).toBeNull();
        // A retried launch keeps its one place in line.
        expect(yield* launch(bob)).toBeNull();
        expect(yield* launch(bob, true)).toBeNull();
        expect(
          yield* orchestrators.launchAgent(
            { threadId: bob, orchestratorThreadId: lead },
            Effect.succeed("started"),
            undefined,
            true,
          ),
        ).toBeNull();
        const [listed] = (yield* orchestrators.list).orchestrators;
        expect(listed).toMatchObject({
          agentLimit: 1,
          queue: [{ threadId: bob, title: "Fix thread:bob" }],
        });
        expect(yield* store.ownerOf(bob)).toBeNull();
        const note = yield* store.turnNote(lead);
        expect(note).toContain("at most 1 of your agents");
        expect(note).toContain(`"Fix thread:bob" ${bob}: queued`);
        // Only the orchestrator that queued it may drop it.
        const dropped = yield* Effect.exit(
          orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null }, undefined, ann),
        );
        expect(Exit.isFailure(dropped)).toBe(true);
        expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);

        yield* change(ann, finished("run:1"));
        expect(yield* Queue.take(started)).toMatchObject({
          threadId: bob,
          initialMessage: { text: "Fix it.", attachments: [] },
        });
        expect(yield* store.ownerOf(bob)).toBe(lead);
        // The drain dequeues after the launch returns, then publishes.
        yield* orchestrators.subscribe.pipe(
          Stream.filter(
            (list) =>
              list.orchestrators[0]?.queue?.length === 0 &&
              list.orchestrators[0].agents.some((agent) => agent.threadId === bob),
          ),
          Stream.runHead,
        );
        expect(yield* store.queue).toEqual([]);
        put(bob, working("run:bob"));
        // The caller can reach queue admission after the drain has already started this thread.
        expect(yield* launch(bob)).toBe("started");
        expect(yield* store.queue).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["lower the limit", "archive the orchestrator"] as const)(
  "queued launches recheck admission when we %s during a drain",
  (update) =>
    Effect.gen(function* () {
      const { layer, put, change, queuedLaunch } = yield* setup;
      yield* Effect.gen(function* () {
        const orchestrators = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const otherWorker = ThreadId.make("thread:other-worker");
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, { projectId });
        yield* insertThread(otherWorker, { projectId });
        yield* orchestrators.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 2 });
        put(ann, working("run:ann"));
        put(otherWorker, working("run:other"));
        yield* launched(ann);
        yield* launched(otherWorker);

        const first = ThreadId.make("thread:first-in-queue");
        const enqueue = (threadId: ThreadId) =>
          orchestrators.launchAgent(
            { threadId, orchestratorThreadId: lead },
            Effect.void,
            OrchestratorStore.queueableLaunch({
              commandId: CommandId.make(`launch:${threadId}`),
              threadId,
              projectId,
              title: String(threadId),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: { text: "Fix it.", attachments: [] },
              createdBy: "agent",
              creationSource: "mcp",
            }),
          );
        expect(yield* enqueue(first)).toBeNull();
        expect(yield* enqueue(bob)).toBeNull();
        queuedLaunch.before = ({ threadId }) =>
          threadId === first
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.sync(() => put(first, working("run:first")))),
              )
            : Effect.void;
        put(otherWorker, finished("run:other"));
        yield* change(ann, finished("run:ann"));
        yield* Deferred.await(entered);

        const changeAdmission =
          update === "lower the limit"
            ? orchestrators.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 1 })
            : change(lead, { archivedAt: at(1) });
        const admission = yield* changeAdmission.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(admission);
        yield* orchestrators.subscribe.pipe(
          Stream.filter(
            (list) => list.orchestrators[0]?.queue?.every((row) => row.threadId !== first) === true,
          ),
          Stream.runHead,
        );
        expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);
        expect(yield* store.ownerOf(bob)).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("canceling and requeuing a launch invalidates its old place in line", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup;
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      const { projectId } = liveThreadShell(lead);
      const pending = (threadId: ThreadId) =>
        OrchestratorStore.queueableLaunch({
          commandId: CommandId.make(`launch:${threadId}`),
          threadId,
          projectId,
          title: String(threadId),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: "Fix it.", attachments: [] },
          createdBy: "agent",
          creationSource: "mcp",
        })!;
      yield* store.enqueue(lead, pending(ann));
      yield* store.enqueue(lead, pending(bob));
      const [original] = yield* store.queue;
      expect(yield* store.dequeue(ann)).toBe(true);
      yield* store.enqueue(lead, pending(ann));
      expect(yield* store.isQueued(original!.id)).toBe(false);
      expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob, ann]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a failing launch releases capacity only after its in-flight retry exits", () =>
  Effect.gen(function* () {
    const { layer, started } = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const { projectId } = liveThreadShell(lead);
      yield* insertThread(lead, { projectId });
      // Set without waking the sweep, which then parks after its first publish.
      yield* store.setAgentLimit(projectId, 1);
      yield* orchestrators.subscribe.pipe(Stream.runHead);
      const launchOf = (threadId: ThreadId) =>
        OrchestratorStore.queueableLaunch({
          commandId: CommandId.make(`launch:${threadId}`),
          threadId,
          projectId,
          title: `Fix ${threadId}`,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: "Fix it.", attachments: [] },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const reserved = yield* Deferred.make<void>();
      const fail = yield* Deferred.make<void>();
      const retried = yield* Deferred.make<void>();
      const retryRelease = yield* Deferred.make<void>();
      const first = yield* orchestrators
        .launchAgent(
          { threadId: ann, orchestratorThreadId: lead },
          Deferred.succeed(reserved, undefined).pipe(
            Effect.andThen(Deferred.await(fail)),
            Effect.andThen(Effect.fail("provider unavailable")),
          ),
          launchOf(ann),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(reserved);
      const retry = yield* orchestrators
        .launchAgent(
          { threadId: ann, orchestratorThreadId: lead },
          Deferred.succeed(retried, undefined).pipe(
            Effect.andThen(Deferred.await(retryRelease)),
            Effect.andThen(Effect.fail("retry unavailable")),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(retried);
      yield* Deferred.succeed(fail, undefined);
      expect(Exit.isFailure(yield* Fiber.await(first))).toBe(true);
      expect(yield* store.ownerOf(ann)).toBe(lead);
      expect(yield* store.queue).toEqual([]);
      expect(
        yield* orchestrators.launchAgent(
          { threadId: bob, orchestratorThreadId: lead },
          Effect.succeed("started"),
          launchOf(bob),
        ),
      ).toBeNull();
      yield* Deferred.succeed(retryRelease, undefined);
      expect(Exit.isFailure(yield* Fiber.await(retry))).toBe(true);
      expect(yield* store.ownerOf(ann)).toBeNull();
      expect(yield* Queue.take(started)).toMatchObject({ threadId: bob });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);
