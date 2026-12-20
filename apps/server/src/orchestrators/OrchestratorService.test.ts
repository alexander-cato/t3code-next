import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  CommandId,
  isOrchestratorThreadId,
  isGlobalOrchestratorThreadId,
  type ChatAttachment,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  type ProjectTask,
  type ProjectTaskState,
  type ThreadPullRequestWatch,
  type ThreadPullRequestLink,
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
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  arrangeOrchestrators,
  orchestratorWork,
  projectStandings,
  projectWorkPage,
  workBranches,
  workDependencyIndex,
} from "../../../../packages/client-runtime/src/orchestratorPresentation.ts";
import { presentThreadShell } from "../../../../packages/client-runtime/src/state/models.ts";
import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import { ServerConfig } from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  WORKSPACE_PREPARATION_INPUT,
} from "../orchestration-v2/Orchestrator.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import OrchestratorAgentsMigration from "../persistence/ForkMigrations/127_OrchestratorAgents.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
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
  const sql = yield* SqlClient.SqlClient;
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const revisions = new Map<ThreadId, number>();
  const input = {
    queued: false,
    steering: false,
    beforeReport: () => {},
    afterRead: (_: ThreadId): Effect.Effect<void> => Effect.void,
  };
  const replies = new Map<string, string>();
  const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
  const activatedAt = new Map<string, DateTime.Utc>();
  const preparedAt = new Map<string, DateTime.Utc>();
  const runs = new Map<string, Pick<OrchestrationV2Run, "requestedAt" | "startedAt">>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const reports = yield* Queue.unbounded<Report>();
  const delivered = new Map<string, OrchestrationV2ConversationMessage>();
  /** The engine answers a refused command id the same way ever after. */
  const refuse = { next: false, ids: new Set<string>(), seen: yield* Queue.unbounded<string>() };
  const started = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
  const scheduledTasks = yield* Queue.unbounded<ScheduledTaskListResult>();
  const queuedLaunch = {
    before: (_: ThreadLaunch.ThreadLaunchInput): Effect.Effect<void> => Effect.void,
    copying: Effect.void as Effect.Effect<void>,
    released: yield* Queue.unbounded<void>(),
    readable: true,
  };

  const put = (id: ThreadId, shell: Shell) => {
    revisions.set(id, (revisions.get(id) ?? 0) + 1);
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
    getThreadShell: (id: ThreadId) =>
      Effect.sync(() => shells.get(id) ?? null).pipe(Effect.tap(() => input.afterRead(id))),
    getShellSnapshot: (options?: ProjectionStore.ShellSnapshotOptions) =>
      Effect.sync(() => {
        const selected =
          options?.threadIds === undefined
            ? [...shells.values()]
            : options.threadIds.flatMap((id) => {
                const shell = shells.get(id);
                return shell === undefined ? [] : [shell];
              });
        return {
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: selected.filter((entry) => !entry.archivedAt),
          archivedThreads: selected.filter((entry) => !!entry.archivedAt),
        };
      }),
  };
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestrators-" });
  const layerStore = Layer.effect(
    OrchestratorStore.OrchestratorStore,
    OrchestratorStore.make(threads),
  ).pipe(Layer.provideMerge(layerConfig));
  const launch = (input: ThreadLaunch.ThreadLaunchInput) =>
    queuedLaunch.before(input).pipe(
      Effect.andThen(
        insertThread(input.threadId!, {
          projectId: input.projectId,
          title: input.title,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
      ),
      Effect.andThen(Queue.offer(started, input)),
      Effect.as({
        projection: { messages: [{ attachments: input.initialMessage?.attachments ?? [] }] },
      } as unknown as ThreadLaunch.ThreadLaunchResult),
    );
  const layerIntake = Layer.mergeAll(
    Layer.succeed(ThreadLaunch.ThreadLaunchService, {
      launch,
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
    DocumentText.layer,
  );
  const makeService = Effect.gen(function* () {
    const intake =
      yield* Effect.context<Effect.Services<ReturnType<typeof ThreadMessageIntake.launchThread>>>();
    return yield* Orchestrators.make({
      threads: {
        ...threads,
        getMessagesById: (threadId, ids) =>
          queuedLaunch.readable
            ? Effect.sync(() => new Map([...messages].filter(([id]) => ids.includes(id))))
            : Effect.fail(
                new OrchestratorProjectionError({ threadId, cause: "The database is busy" }),
              ),
        streamDomainEvents: Stream.fromQueue(events),
        getThreadEventSequence: (id) => Effect.sync(() => revisions.get(id) ?? 0),
        getThreadRecords: (id, _records, options) =>
          Effect.sync(() => ({
            ...idleThreadProjection(liveThreadShell(id)),
            messages: (options?.messageIds ?? []).flatMap(
              (messageId) => delivered.get(messageId) ?? [],
            ),
            runs:
              id === lead && input.queued && options?.runStatuses?.includes("queued")
                ? [{ status: "queued", queueHeld: true } as OrchestrationV2Run]
                : (options?.runIds ?? []).flatMap((runId) => {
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
            turnItems:
              id === lead && input.steering && options?.turnItemStatuses?.includes("pending")
                ? [
                    {
                      type: "user_message",
                      inputIntent: "steer",
                      status: "pending",
                    } as OrchestrationV2TurnItem,
                  ]
                : (options?.turnItemRunIds ?? []).flatMap((runId) => {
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
                    if (
                      preparation !== undefined &&
                      (types?.includes("command_execution") ?? true)
                    ) {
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
        dispatch: (command, expected) => {
          if (command.type === "message.dispatch" && command.notification) {
            input.beforeReport();
            if (expected !== undefined && expected !== revisions.get(command.threadId))
              return new OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "thread changed",
              });
          }
          return (
            command.type !== "message.dispatch"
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
                : Queue.offer(reports, command).pipe(
                    Effect.tap(() =>
                      Effect.sync(() =>
                        delivered.set(command.messageId, {
                          id: command.messageId,
                          text: command.text,
                        } as OrchestrationV2ConversationMessage),
                      ),
                    ),
                  )
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] }));
        },
      },
      launches: { launch },
      intake: {
        claim: (...args) =>
          queuedLaunch.copying.pipe(
            Effect.andThen(ThreadMessageIntake.claimLaunch(...args)),
            Effect.provideContext(intake),
          ),
        launch: (...args) =>
          ThreadMessageIntake.launchClaimed(...args).pipe(Effect.provideContext(intake)),
        release: (...args) =>
          AttachmentClaims.releaseLaunchCopies(...args).pipe(
            Effect.ensuring(Queue.offer(queuedLaunch.released, undefined)),
            Effect.provideContext(intake),
          ),
      },
      providers: {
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
      },
      scheduledTasks: {
        subscribeList: () => Stream.fromQueue(scheduledTasks),
      },
      projects: {
        withProjectLock: (_projectId, effect) => effect,
        listShells: () => Effect.succeed([]),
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
      },
    });
  });
  const layer = Layer.effect(Orchestrators.OrchestratorService, makeService).pipe(
    Layer.provide(layerIntake),
    Layer.provideMerge(layerStore),
    Layer.provide(ServerSettings.layerTest()),
  );
  return {
    layer,
    put,
    change,
    replies,
    messages,
    activatedAt,
    preparedAt,
    runs,
    reports,
    input,
    refuse,
    started,
    queuedLaunch,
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

it.effect("suppresses repeated reports but preserves a changed result beyond the excerpt", () =>
  Effect.gen(function* () {
    const { layer, put, change, replies, reports } = yield* setup;
    yield* Effect.gen(function* () {
      put(ann, working("run:1"));
      yield* launched(ann);
      const body = "Completed changes. ".repeat(140);
      replies.set("run:1", body + "check one");
      replies.set("run:2", body + "check one");
      replies.set("run:3", body + "check two");
      yield* change(ann, finished("run:1"));
      const first = yield* Queue.take(reports);
      expect(first.text).toContain("cut off");
      yield* change(ann, finished("run:2"));
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(ann, finished("run:3"));
      expect((yield* Queue.take(reports)).commandId).not.toBe(first.commandId);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("recovers unfinished work a bounded number of times and respects explicit stops", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      put(ann, working("run:investigate"));
      yield* launched(ann);
      const plan = { outcome: "verified", nextAction: "Implement the approved fix" } as const;
      yield* service.updateTask(lead, ann, { plan: { ...plan, waitFor: "approval" } });
      yield* change(ann, finished("run:investigate"));
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* service.updateTask(lead, ann, { plan });
      expect((yield* Queue.take(reports)).text).toContain("Implement the approved fix");
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(ann, finished("run:resumed"));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 2 of 2");
      yield* service.updateTask(lead, ann, { plan: { ...plan, nextAction: "Implement this fix" } });
      yield* TestClock.adjust("6 minutes");
      expect((yield* store.task(ann))?.attempts).toBe(2);
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(
        ann,
        finished("run:stop", { latestRunStopRequested: true, status: "interrupted" }),
      );
      yield* service.updateTask(lead, ann, {
        evidence: { stage: "implemented", detail: "Change in commit abc" },
      });
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(ann, finished("run:resume"));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("unblocks the other project's owner only after confirmation on the intended device", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const other = ThreadId.make("orchestrator:other");
      const projectId = ProjectId.make("other");
      put(other, finished("run:other", { projectId }));
      put(ann, working("run:ann"));
      put(bob, working("run:bob", { projectId }));
      yield* Effect.flip(
        service.setAgent({ threadId: bob, orchestratorThreadId: other }, undefined, lead),
      );
      yield* Effect.flip(
        service.setAgent({ threadId: bob, orchestratorThreadId: lead }, undefined, lead),
      );
      yield* Effect.flip(
        service.launchAgent(
          { threadId: bob, orchestratorThreadId: lead },
          Effect.die("Foreign worker started"),
        ),
      );
      expect(yield* store.ownerOf(bob)).toBeNull();
      yield* launched(ann);
      yield* service.launchAgent({ threadId: bob, orchestratorThreadId: other }, Effect.void);
      const target = "Test iPhone";
      const plan = {
        outcome: "confirmed",
        target,
        nextAction: "Check login",
        waitFor: "install",
      } as const;
      yield* service.updateTask(lead, ann, { plan });
      yield* service.updateTask(other, bob, {
        plan: { outcome: "implemented", nextAction: "Ship compatibility fix", dependsOn: [ann] },
      });
      yield* Effect.flip(service.updateTask(lead, ann, { plan: { ...plan, dependsOn: [bob] } }));
      yield* Effect.flip(service.updateTask(other, ann, { plan: null }));
      yield* Effect.flip(
        service.setAgent({ threadId: ann, orchestratorThreadId: other }, undefined, other),
      );
      yield* change(ann, finished("run:ann"));
      yield* change(bob, finished("run:bob", { projectId }));
      const installed = { stage: "installed", target, detail: "Build 23" } as const;
      const confirmed = { stage: "confirmed", target, detail: "Signed in with build 23" } as const;
      yield* Effect.flip(service.updateTask(ann, ann, { evidence: confirmed }));
      yield* Effect.flip(
        service.updateTask(ann, ann, { evidence: { ...installed, target: "Simulator" } }),
      );
      yield* service.updateTask(ann, ann, { evidence: installed });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* service.updateTask(ann, ann, { evidence: confirmed });
      const news = [yield* Queue.take(reports), yield* Queue.take(reports)];
      expect(news.find((item) => item.threadId === other)?.text).toContain(
        "Ship compatibility fix",
      );
      expect(news.find((item) => item.threadId === lead)?.text).toContain("combined result");
      expect((yield* store.task(bob))?.dependsOn).toBeUndefined();
      expect((yield* store.task(ann))?.evidence).toHaveLength(2);
      const { waitFor: _, ...unheld } = plan;
      yield* service.updateTask(lead, ann, { plan: unheld });
      expect((yield* store.task(ann))?.evidence).toHaveLength(2);
      yield* service.updateTask(ann, ann, { evidence: { ...installed, detail: "Build 24" } });
      expect((yield* store.task(ann))?.evidence).toHaveLength(1);
      yield* service.updateTask(ann, ann, { evidence: confirmed });
      yield* service.updateTask(lead, ann, { plan: { ...plan, nextAction: "Check logout" } });
      yield* service.updateTask(other, bob, {
        plan: { outcome: "verified", nextAction: "Retest both changes", dependsOn: [ann] },
      });
      yield* TestClock.adjust("1 minute");
      expect((yield* store.task(ann))?.evidence).toEqual([]);
      expect((yield* store.task(bob))?.dependsOn).toEqual([ann]);
      yield* Effect.flip(service.updateTask(ann, ann, { evidence: confirmed }));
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

it.effect(
  "yields to a concurrent user send, queued input and unread steers, then coalesces current reports",
  () =>
    Effect.gen(function* () {
      const { layer, put, change, reports, input, replies } = yield* setup;
      yield* Effect.gen(function* () {
        for (const id of [ann, bob]) {
          put(id, working(`run:${id}`));
          yield* launched(id);
        }
        input.beforeReport = () => {
          input.beforeReport = () => {};
          put(lead, working("run:conversation"));
        };
        yield* change(ann, finished("run:first"));
        yield* TestClock.adjust("15 seconds");
        yield* change(bob, finished("run:second"));
        replies.set("run:newest", "Updated after the conversation began.");
        yield* change(ann, finished("run:newest"));
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        input.queued = true;
        yield* change(lead, finished("run:conversation"));
        yield* TestClock.adjust("15 seconds");
        expect(yield* Queue.size(reports)).toBe(0);
        input.queued = false;
        input.steering = true;
        yield* change(lead, finished("run:queued"));
        yield* TestClock.adjust("15 seconds");
        expect(yield* Queue.size(reports)).toBe(0);
        input.steering = false;
        yield* change(lead, finished("run:steer"));
        const batch = yield* Queue.take(reports);
        expect(batch.notification?.summary).toBe("2 agents have news");
        expect(batch.text).toContain("Updated after the conversation began.");
        yield* TestClock.adjust("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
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

it.effect(
  "searches every project task without a lead, skips unrelated chats and pages past equal timestamps",
  () =>
    Effect.gen(function* () {
      const { layer, put } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const projectId = liveThreadShell(lead).projectId;
        for (let i = 0; i < 127; i++) {
          const id = ThreadId.make(`thread:${String(i).padStart(3, "0")}`);
          yield* insertThread(id, { projectId, title: `Migration ${i}`, archived: i === 126 });
          put(
            id,
            finished(`run:${i}`, { stage: "done", ...(i === 126 ? { archivedAt: at(1) } : {}) }),
          );
        }
        const quiet = ThreadId.make("thread:quiet");
        yield* insertThread(quiet, { projectId });
        put(quiet, finished("run:conversation"));
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, { projectId, title: "Migration in progress" });
        put(ann, working("run:active", { stage: "testing" }));
        const sql = yield* SqlClient.SqlClient;
        for (const [ordinal, agent] of ["codex", "devin", "codex", "claudeAgent"].entries()) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
            run_id: `run:history:${ordinal}`,
            thread_id: ann,
            ordinal,
            provider: agent,
            provider_instance_id: agent,
            status: "completed",
            requested_at: "2026-01-01T00:00:00.000Z",
            payload_json: "{}",
          })}`;
        }
        yield* insertThread(bob, { projectId: "another", title: "Migration elsewhere" });
        put(bob, working("run:other"));
        const input = { projectId, query: "" };
        const first = yield* service.projectTasks(input);
        expect(first.items).toHaveLength(40);
        const second = yield* service.projectTasks({ ...input, cursor: first.nextCursor! });
        const third = yield* service.projectTasks({ ...input, cursor: second.nextCursor! });
        const fourth = yield* service.projectTasks({ ...input, cursor: third.nextCursor! });
        const ids = [...first.items, ...second.items, ...third.items, ...fourth.items].map(
          (item) => item.threadId,
        );
        expect(ids).toHaveLength(128);
        expect(new Set(ids).size).toBe(128);
        expect(fourth.nextCursor).toBeNull();
        expect(ids).not.toContain(quiet);
        expect(ids).not.toContain(lead);
        expect(ids).not.toContain(bob);
        expect(
          (yield* service.projectTasks({ ...input, query: "MIGRATION 126" })).items,
        ).toMatchObject([{ state: "archived" }]);
        expect((yield* service.projectTasks({ ...input, state: "working" })).items).toMatchObject([
          { threadId: ann, stage: "testing", userStarted: true },
        ]);
        expect(yield* service.projectTasks({ ...input, group: "open" })).toMatchObject({
          items: [{ threadId: ann, agents: ["claudeAgent", "codex", "devin"] }],
          nextCursor: null,
        });
        const closed = yield* service.projectTasks({ ...input, group: "finished" });
        expect(closed.items).toHaveLength(40);
        expect(closed.items.some((item) => item.threadId === ann)).toBe(false);
        put(ann, finished("run:active", { status: "interrupted", latestRunStopRequested: true }));
        expect((yield* service.projectTasks({ ...input, state: "stopped" })).items).toMatchObject([
          { threadId: ann },
        ]);
        put(
          ann,
          finished("run:next", { stage: "building", snoozedAt: at(0), snoozedUntil: at(3) }),
        );
        expect((yield* service.projectTasks({ ...input, state: "snoozed" })).items).toMatchObject([
          { threadId: ann },
        ]);
        yield* TestClock.adjust("4 minutes");
        expect((yield* service.projectTasks({ ...input, state: "waiting" })).items).toMatchObject([
          { threadId: ann },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

const link = (checksState: string, state = "open", watch?: object, number = 7) =>
  ({
    host: "example.com",
    repository: "org/repo",
    number,
    url: `https://example.com/org/repo/pull/${number}`,
    source: "created",
    snapshot: {
      state,
      checksState,
      mergeability: "mergeable",
      reviewDecision: "approved",
      isDraft: false,
    },
    watch,
  }) as ThreadPullRequestLink;

it.effect("a recovery report keeps a merge observed by another agent in the same sweep", () =>
  Effect.gen(function* () {
    const { layer, put, change, input, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const projectId = liveThreadShell(lead).projectId;
      yield* insertThread(ann, { projectId });
      put(ann, working("run:merge"));
      put(bob, working("run:verify"));
      yield* launched(ann);
      yield* launched(bob);
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge the first change" },
      });
      yield* service.updateTask(lead, bob, {
        plan: { outcome: "verified", nextAction: "Verify the change", dependsOn: [ann] },
      });
      yield* TestClock.adjust("15 seconds");
      const merged = link("passing", "merged");
      // The worker needs recovery when read, but its dependent sees a newer projection.
      input.afterRead = (id) =>
        Effect.sync(() => {
          if (id !== ann) return;
          input.afterRead = () => Effect.void;
          put(ann, finished("run:merge", { pullRequests: [merged] }));
        });
      yield* change(ann, finished("run:merge"));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      put(ann, finished("run:merge"));
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge the second change", waitFor: "review" },
      });
      expect((yield* store.task(bob))?.dependsOn).toBeUndefined();
      const relinked = { ...merged, url: merged.url + "/files" };
      put(ann, finished("run:merge", { pullRequests: [relinked] }));
      expect((yield* service.projectTasks({ projectId, query: "" })).items).toMatchObject([
        { threadId: ann, state: "ready", reason: "review" },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("keeps Work prerequisites consistent with the project task page", () =>
  Effect.gen(function* () {
    const { layer, put } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const environmentId = EnvironmentId.make("work");
      const projectId = liveThreadShell(lead).projectId;
      const input = { projectId, query: "" };
      for (const id of [lead, ann, bob]) yield* insertThread(id, { projectId });
      for (const id of [ann, bob]) {
        put(id, working(id));
        yield* launched(id);
      }
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge after review" },
      });
      yield* service.updateTask(lead, bob, {
        plan: { outcome: "verified", nextAction: "Verify after merge", dependsOn: [ann] },
      });
      const arrangement = arrangeOrchestrators([[environmentId, yield* service.list]]);
      const host = arrangement.orchestrators.find((row) => row.threadId === lead)!;
      const compare = Effect.fnUntraced(function* (
        pullRequests: readonly ThreadPullRequestLink[],
        state: ProjectTaskState,
        reason: NonNullable<ProjectTask["reason"]>,
        question = false,
      ) {
        const shell = {
          ...liveThreadShell(ann),
          ...finished("run:gate", { pullRequests, pendingDecisionCount: question ? 1 : 0 }),
        };
        put(ann, shell);
        const chats = [presentThreadShell(environmentId, shell)];
        const standing = projectStandings(chats, arrangement.ownerByThreadKey);
        const index = workDependencyIndex(environmentId, chats, arrangement);
        for (const canWrite of [true, false]) {
          const page = yield* service.projectTasks(input, canWrite);
          const root = page.items.find((row) => row.threadId === bob);
          expect(root?.task?.dependsOn).toEqual([ann]);
          const expected =
            !canWrite && reason === "workflow"
              ? { state: "waiting", reason: "approval" }
              : { state, reason };
          expect(page.items.find((row) => row.threadId === ann)).toMatchObject(expected);
          const online = projectWorkPage(
            environmentId,
            input,
            page,
            standing,
            arrangement,
            canWrite,
          );
          expect(online.items.find((row) => row.threadId === ann)).toMatchObject(expected);
          const offline = projectWorkPage(
            environmentId,
            input,
            null,
            standing,
            arrangement,
            canWrite,
          );
          expect(offline.items.find((row) => row.threadId === ann)?.state).toBe(expected.state);
          const [parent] = orchestratorWork(host, chats, arrangement, canWrite);
          expect(parent?.section === "ready" ? "ready" : parent?.state).toBe(expected.state);
          const wait = { environmentId, threadId: bob, task: root?.task };
          expect(workBranches(index, wait, [], canWrite)).toMatchObject([
            {
              target: { environmentId, threadId: ann },
              state: expected.state,
            },
          ]);
          if (canWrite && reason === "workflow") {
            const revoked = projectWorkPage(
              environmentId,
              input,
              page,
              standing,
              arrangement,
              false,
            );
            expect(revoked.items.find((row) => row.threadId === ann)).toMatchObject({
              state: "waiting",
              reason: "approval",
            });
          }
        }
      });

      const start = DateTime.formatIso(at(1));
      const after = DateTime.formatIso(at(2));
      const green = {
        host: "example.com",
        repository: "org/repo",
        number: 7,
        url: "https://example.com/org/repo/pull/7",
        source: "created",
        linkedAt: start,
        stack: null,
        snapshot: {
          state: "open",
          title: "Release",
          headBranch: "release",
          baseBranch: "main",
          updatedAt: after,
          syncedAt: after,
          isDraft: false,
          checksState: "passing",
          mergeability: "mergeable",
          reviewDecision: "approved",
        },
      } as const satisfies ThreadPullRequestLink;
      const watch = {
        startedAt: start,
        headSha: "abcdef",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: start,
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: false,
      } as const satisfies ThreadPullRequestWatch;
      const hold = {
        ...watch,
        checksPending: true,
        awaitingApproval: ["Deploy"],
        viewerCanApproveWorkflows: true,
      } as const;
      const approval = { ...green, watch: hold };
      const withoutViewer = { ...watch, checksPending: true, awaitingApproval: ["Deploy"] };
      yield* compare([{ ...green, watch: withoutViewer }], "waiting", "approval");
      yield* compare([approval], "needs-you", "workflow");
      // A failed read retains the previous viewer permission and approval names.
      const failed = { ...green, watch: { ...hold, readIssue: "unavailable" as const } };
      yield* compare([failed], "waiting", "approval");
      yield* compare([failed], "needs-you", "question", true);
      yield* compare(
        [{ ...green, watch: { ...hold, readIssue: "rate-limited" } }],
        "waiting",
        "approval",
      );
      const partial = { ...hold, readIssue: "incomplete" as const };
      yield* compare(
        [{ ...green, watch: { ...partial, approvalObserved: false } }],
        "waiting",
        "approval",
      );
      yield* compare(
        [{ ...green, watch: { ...partial, approvalObserved: true } }],
        "needs-you",
        "workflow",
      );
      yield* compare([approval], "needs-you", "workflow");

      const review = {
        ...green,
        snapshot: { ...green.snapshot, reviewDecision: "review-required" as const },
      };
      const stale = { ...watch, checksInvalidatedAt: start, checksUpdatedAt: start };
      const stopped = { ...review, endedWatch: stale };
      yield* compare([stopped], "blocked", "checks");
      yield* compare([stopped], "needs-you", "question", true);
      yield* compare([{ ...review, watch: stale }], "waiting", "checks");
      const unsynced = {
        ...stopped,
        number: 8,
        url: "https://example.com/org/repo/pull/8",
        snapshot: null,
      };
      yield* compare([review, unsynced], "blocked", "checks");
      yield* compare([unsynced, green], "blocked", "checks");
      const verified = { ...stale, checksUpdatedAt: after, passed: true };
      yield* compare([{ ...review, endedWatch: verified }], "ready", "review");
      yield* compare([green], "ready", "merge");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "wakes the owner once when a reviewed change clears CI and keeps release separate from merge",
  () =>
    Effect.gen(function* () {
      const { layer, put, change, reports, input, started } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const projectId = liveThreadShell(lead).projectId;
        const page = { projectId, query: "release" };
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, { projectId, title: "Review the update" });
        put(ann, working("run:pr"));
        yield* launched(ann);
        const update = (pr: ThreadPullRequestLink) =>
          change(ann, finished("run:pr", { pullRequests: [pr] }));
        const plan = {
          outcome: "released",
          nextAction: "Release after authorized merge",
          instructions: "Temporary workspace",
        } as const;
        yield* service.updateTask(lead, ann, { plan });
        yield* update(
          link("pending", "open", {
            awaitingApproval: ["ci"],
            viewerCanApproveWorkflows: true,
            failedChecks: [],
          }),
        );
        expect((yield* service.projectTasks(page, false)).items).toMatchObject([
          { state: "waiting", reason: "approval" },
        ]);
        expect((yield* service.projectTasks(page, true)).items).toMatchObject([
          { state: "needs-you", reason: "workflow" },
        ]);
        yield* update(link("pending"));
        yield* TestClock.adjust("1 minute");
        expect((yield* service.projectTasks(page)).items).toMatchObject([
          { state: "waiting", reason: "checks", ownerThreadId: lead },
        ]);
        expect(
          (yield* service.projectTasks({ ...page, query: "Temporary workspace" })).items,
        ).toEqual([]);
        yield* update(link("passing", "open", { awaitingBaseline: "all", failedChecks: [] }));
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        const read = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        input.afterRead = (id) =>
          id === ann
            ? Deferred.succeed(read, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void;
        yield* update(link("pending"));
        yield* Deferred.await(read);
        // The PR clears while the sweep still holds its stale snapshot.
        yield* update(link("passing"));
        yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(release, undefined);
        input.afterRead = () => Effect.void;
        expect((yield* Queue.take(reports)).text).toContain("before merging");
        yield* TestClock.adjust("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        const merged = link("passing", "merged");
        yield* update(merged);
        expect((yield* Queue.take(reports)).text).toContain("Release after authorized merge");
        expect((yield* service.projectTasks(page)).items).toMatchObject([
          { state: "ready", delivery: "merged" },
        ]);
        yield* service.updateTask(ann, ann, { evidence: { stage: "merged", detail: merged.url } });
        yield* service.updateTask(ann, ann, {
          evidence: { stage: "released", detail: "Release 2.1" },
        });
        expect((yield* service.projectTasks(page)).items).toMatchObject([
          { state: "complete", delivery: "released" },
        ]);
        const pending = link("pending", "open", undefined, 8);
        put(ann, finished("run:pr", { stage: "released", pullRequests: [merged, pending] }));
        yield* service.updateTask(lead, ann, {
          plan: { outcome: "merged", nextAction: "Merge the release follow-up", waitFor: "review" },
        });
        const recordMerge = (caller: ThreadId, detail: string) =>
          service.updateTask(caller, ann, { evidence: { stage: "merged", detail } });
        yield* Effect.flip(recordMerge(ann, "Pending change"));
        yield* Effect.flip(recordMerge(lead, pending.url));
        const [next] = (yield* service.projectTasks(page)).items;
        expect(next?.state).toBe("ready");
        expect(next?.stage).toBeUndefined();
        expect(next?.delivery).toBeUndefined();
        const queueCheck = (threadId: ThreadId) =>
          service.launchAgent(
            { threadId, orchestratorThreadId: lead },
            Effect.die("Started before the follow-up merged"),
            launchOf(threadId),
            false,
            { outcome: "verified", nextAction: "Check both changes", dependsOn: [ann] },
          );
        yield* queueCheck(bob);
        const late = { ...pending, snapshot: merged.snapshot, url: pending.url + "/files" };
        yield* change(ann, finished("run:pr", { pullRequests: [merged, late] }));
        yield* Effect.flip(recordMerge(ann, "Pending change"));
        yield* Effect.flip(recordMerge(ann, late.url));
        yield* Effect.flip(recordMerge(lead, "Pending change"));
        yield* TestClock.adjust("1 minute");
        expect((yield* service.projectTasks(page)).items[0]?.delivery).toBeUndefined();
        expect(yield* Queue.size(started)).toBe(0);
        expect(
          (yield* service.projectTasks({ projectId, query: "", state: "queued" })).items,
        ).toMatchObject([{ threadId: bob, task: { dependsOn: [ann] } }]);
        yield* change(ann, finished("run:next", { stage: "testing", pullRequests: [merged] }));
        yield* TestClock.adjust("1 second");
        expect((yield* service.projectTasks(page)).items[0]?.stage).toBe("testing");
        const fresh = link("passing", "merged", undefined, 9);
        // Queue admission sees the new projection before the worker's event or explicit report.
        put(ann, finished("run:next", { pullRequests: [merged, late, fresh] }));
        yield* service.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 2 });
        expect((yield* Queue.take(started)).threadId).toBe(bob);
        yield* Effect.flip(recordMerge(ann, late.url));
        expect((yield* service.projectTasks(page)).items).toMatchObject([
          { state: "complete", delivery: "merged" },
        ]);
        put(ann, finished("run:next", { pullRequests: [] }));
        yield* service.updateTask(lead, ann, {
          plan: { outcome: "merged", nextAction: "Merge a separate release", waitFor: "review" },
        });
        const check = ThreadId.make("thread:next-check");
        yield* queueCheck(check);
        yield* Effect.flip(recordMerge(ann, fresh.url));
        yield* Effect.flip(recordMerge(lead, fresh.url));
        const relinked = { ...fresh, url: fresh.url + "/files" };
        yield* change(ann, finished("run:next", { pullRequests: [merged, relinked] }));
        expect((yield* service.projectTasks(page)).items[0]?.delivery).toBeUndefined();
        yield* Effect.flip(recordMerge(ann, merged.url));
        yield* Effect.flip(recordMerge(ann, relinked.url));
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(started)).toBe(0);
        expect(
          (yield* service.projectTasks({ projectId, query: "", state: "queued" })).items,
        ).toMatchObject([{ threadId: check, task: { dependsOn: [ann] } }]);
        yield* recordMerge(lead, relinked.url);
        expect((yield* Queue.take(started)).threadId).toBe(check);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "opens one environment coordinator, keeps project ownership and scopes history and preferences",
  () =>
    Effect.gen(function* () {
      const { layer, put, reports } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const projectId = liveThreadShell(lead).projectId;
        const other = ProjectId.make("project:other");
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, { projectId });
        yield* insertThread(bob, { projectId: other, archived: true, title: "Old release" });
        put(ann, working("active"));
        put(bob, finished("old", { projectId: other, archivedAt: at(0) }));
        yield* launched(ann);
        const [global, again] = yield* Effect.all(
          [service.open(projectId, true), service.open(other, true)],
          { concurrency: "unbounded" },
        );
        expect(global).toBe(again);
        expect(isGlobalOrchestratorThreadId(global)).toBe(true);
        put(global, working("global"));
        expect(yield* service.open(projectId)).toBe(lead);
        yield* Effect.flip(service.setAgent({ threadId: ann, orchestratorThreadId: global }));
        expect(yield* store.ownerOf(ann)).toBe(lead);
        yield* service.writeFile({
          orchestratorThreadId: global,
          path: "preferences.md",
          expectedVersion: null,
          text: "Keep updates concise",
        });
        yield* service.updateTask(lead, ann, {
          plan: {
            outcome: "verified",
            nextAction: "Check login",
            instructions: "Use a temporary account",
          },
        });
        expect(yield* store.turnNote(global)).toContain("all projects on this environment");
        expect(yield* store.turnNote(lead)).toContain("Keep updates concise");
        expect(yield* store.turnNote(ann)).toContain("Use a temporary account");
        expect(yield* store.sharedRoots(lead)).not.toContain(store.globalDirectory);
        const index = yield* service.list;
        expect(index.global?.threadId).toBe(global);
        expect(index.orchestrators.map((item) => item.threadId)).toEqual([lead]);
        expect(index.orchestrators[0]?.agents[0]?.task?.instructions).toBeUndefined();
        const query = { query: "Release", offset: 0 };
        expect((yield* service.history({ orchestratorThreadId: lead, ...query })).items).toEqual(
          [],
        );
        expect(
          (yield* service.history({ orchestratorThreadId: global, ...query })).items,
        ).toMatchObject([{ threadId: bob, archived: true }]);
        const page = yield* service.status(
          { orchestratorThreadId: global, query: "login", offset: 0 },
          false,
        );
        expect(page.items).toMatchObject([
          { threadId: ann, ownerThreadId: lead, state: "working", nextAction: "Check login" },
        ]);
        expect(page.items[0]?.task?.instructions).toBeUndefined();
        for (const _ of [1, 2])
          expect(yield* service.handoff(global, projectId, "login", "Review login")).toBe(lead);
        const first = yield* Queue.take(reports);
        expect(first.threadId).toBe(lead);
        expect(yield* Queue.size(reports)).toBe(0);
        yield* service.writeFile({
          orchestratorThreadId: lead,
          path: "preferences.md",
          expectedVersion: null,
          text: "Run all integration tests",
        });
        expect(yield* store.turnNote(global)).not.toContain("Run all integration tests");
        expect(yield* store.turnNote(ann)).toContain("Run all integration tests");
        put(global, working("global", { runtimeMode: "approval-required" }));
        expect(yield* store.turnNote(lead)).not.toContain("Keep updates concise");
        const restricted = yield* Effect.flip(
          service.handoff(global, projectId, "second", "Start follow-up"),
        );
        expect(restricted.message).toContain("permissions");
        put(global, working("global"));
        const followUp = service.handoff(global, projectId, "third", "Start follow-up");
        put(lead, finished("lead", { status: "interrupted", latestRunStopRequested: true }));
        expect((yield* Effect.flip(followUp)).message).toContain("stopped");
        expect(yield* service.handoff(global, projectId, "login", "Review login")).toBe(lead);
        const reused = service.handoff(global, projectId, "login", "Review logout");
        expect((yield* Effect.flip(reused)).message).toContain("new key");
        expect(yield* Queue.size(reports)).toBe(0);
        put(lead, finished("lead", { settledOverride: "settled" }));
        expect((yield* Effect.flip(followUp)).message).toContain("finished");
        put(lead, finished("lead", { snoozedUntil: at(10) }));
        expect((yield* Effect.flip(followUp)).message).toContain("snoozed");
        const request = { id: RuntimeRequestId.make("request"), createdAt: at(0) };
        for (const kind of ["user_input", "command"] as const) {
          put(lead, working("wake", { pendingRuntimeRequest: { ...request, kind } }));
          expect((yield* Effect.flip(followUp)).message).toContain("blocking request");
        }
        put(
          lead,
          working("wake", {
            pendingRuntimeRequest: { ...request, kind: "user_input", blocking: false },
          }),
        );
        expect(yield* Queue.size(reports)).toBe(0);
        expect(yield* followUp).toBe(lead);
        expect(yield* Queue.take(reports)).toMatchObject({
          threadId: lead,
          dispatchMode: { type: "queue_after_active" },
        });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = created_at, created_at = '2025-01-01T00:00:00.000Z' WHERE thread_id = ${global}`;
        const replacement = yield* service.open(projectId, true);
        put(replacement, working("replacement"));
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${global}`;
        put(lead, finished("lead"));
        expect((yield* service.list).global?.threadId).toBe(replacement);
        expect(yield* store.turnNote(global)).toBeUndefined();
        expect(yield* store.sharedRoots(global)).toEqual([]);
        yield* Effect.flip(service.handoff(global, projectId, "fourth", "Start follow-up"));
        expect(yield* service.handoff(replacement, projectId, "fourth", "Start follow-up")).toBe(
          lead,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("lists every open agent but only the newest settled ones", () =>
  Effect.gen(function* () {
    const { layer, scheduledTasks, put } = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const agents = Array.from({ length: 25 }, (_, index) => ThreadId.make(`thread:${index}`));
      const worker = agents[1]!;
      const attached = agents[2]!;
      put(worker, finished("worker"));
      put(attached, finished("attached"));
      for (const id of [lead, ...agents, bob]) {
        yield* insertThread(id, {
          projectId: liveThreadShell(lead).projectId,
          archived: id === bob,
          payload: id === lead || id === agents[0] ? {} : { settledOverride: "settled" },
        });
        if (!isOrchestratorThreadId(id)) {
          yield* store.add({
            threadId: id,
            orchestratorThreadId: lead,
            addedBy: id === worker ? "orchestrator" : "user",
            reported: null,
            ...(id === agents[0]
              ? {
                  task: {
                    outcome: "verified" as const,
                    nextAction: "Check results",
                    dependsOn: [worker, attached],
                    evidence: [],
                    attempts: 0,
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                }
              : {}),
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
      expect(listed[0]?.agents[0]?.task?.launchedDependencies).toEqual([worker]);
      const history = yield* orchestrators.history({
        orchestratorThreadId: lead,
        query: "",
        offset: 0,
      });
      expect(history.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: worker, addedBy: "orchestrator" }),
          expect.objectContaining({ threadId: attached, addedBy: "user" }),
        ]),
      );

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
    const { layer, put } = yield* setup;
    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig;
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

const launchOf = (
  threadId: ThreadId,
  attachments: ReadonlyArray<ChatAttachment> = [],
  sourceThreadIds: ReadonlyArray<ThreadId> = [],
) =>
  OrchestratorStore.queueableLaunch(
    {
      commandId: CommandId.make(`launch:${threadId}`),
      threadId,
      projectId: liveThreadShell(lead).projectId,
      title: `Fix ${threadId}`,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(`message:${threadId}`),
        text: "Fix it.",
        attachments,
      },
      createdBy: "agent",
      creationSource: "mcp",
    },
    sourceThreadIds,
  );

it.effect(
  "a combined check waits for both tracked outcomes even when bypassing the concurrency limit",
  () =>
    Effect.gen(function* () {
      const { layer, put, started } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        const integration = ThreadId.make("thread:combined");
        const abandoned = ThreadId.make("thread:abandoned");
        const plan = {
          outcome: "verified",
          nextAction: "Check the combined build",
          dependsOn: [ann, bob],
        } as const;
        const launch = (threadId: ThreadId) =>
          service.launchAgent(
            { threadId, orchestratorThreadId: lead },
            Effect.die("Started before the prerequisites"),
            launchOf(threadId),
            true,
            plan,
          );
        yield* insertThread(lead, { projectId });
        for (const id of [ann, bob]) {
          yield* insertThread(id, { projectId });
          put(id, working("run:" + id));
          yield* launched(id);
          yield* service.updateTask(lead, id, {
            plan: { outcome: "implemented", nextAction: "Build the change" },
          });
        }
        expect(yield* launch(integration)).toBeNull();
        expect(yield* launch(integration)).toBeNull();
        yield* launch(abandoned);
        yield* service.updateTask(lead, abandoned, { plan: null });
        yield* Effect.flip(
          service.updateTask(lead, ann, { plan: { ...plan, dependsOn: [integration] } }),
        );
        const evidence = { stage: "implemented", detail: "Committed the change" } as const;
        yield* service.updateTask(ann, ann, { evidence });
        yield* service.subscribe.pipe(
          Stream.filter((list) => list.orchestrators[0]?.queue?.[0]?.task?.dependsOn?.length === 1),
          Stream.runHead,
        );
        expect(yield* Queue.size(started)).toBe(0);
        expect(
          (yield* service.projectTasks({ projectId, query: "", state: "queued" })).items,
        ).toMatchObject([
          { threadId: integration, reason: "dependencies", task: { dependsOn: [bob] } },
        ]);
        yield* service.updateTask(bob, bob, { evidence });
        expect((yield* Queue.take(started)).threadId).toBe(integration);
        expect((yield* store.task(integration))?.dependsOn).toBeUndefined();
        expect((yield* store.task(integration))?.outcome).toBe("verified");
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(started)).toBe(0);
        expect(yield* store.queue).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("the lead's snooze expiry wakes a queue with no other workers or events", () =>
  Effect.gen(function* () {
    const { layer, put, started } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      yield* insertThread(lead, { projectId: liveThreadShell(lead).projectId });
      put(lead, finished("run:lead", { snoozedAt: at(0), snoozedUntil: at(3) }));
      yield* service.launchAgent(
        { threadId: ann, orchestratorThreadId: lead },
        Effect.die("Launched during snooze"),
        launchOf(ann),
      );
      yield* TestClock.adjust("2 minutes");
      expect(yield* Queue.size(started)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.takeAll(started)).toMatchObject([{ threadId: ann }]);
    }).pipe(Effect.provide(layer));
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
        expect(
          (yield* orchestrators.projectTasks({ projectId, query: "", state: "queued" })).items,
        ).toMatchObject([{ threadId: bob, ownerThreadId: lead, queuedLaunch: true }]);
        const note = yield* store.turnNote(lead);
        expect(note).toContain("at most 1 of your agents");
        expect(note).toContain(`"Fix thread:bob" ${bob}: queued`);
        // Only the orchestrator that queued it may drop it.
        const dropped = yield* Effect.exit(
          orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null }, undefined, ann),
        );
        expect(Exit.isFailure(dropped)).toBe(true);
        expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);

        const plan = { outcome: "verified", nextAction: "Run the integration checks" } as const;
        yield* orchestrators.updateTask(lead, bob, { plan: { ...plan, waitFor: "approval" } });
        yield* change(ann, finished("run:1"));
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(started)).toBe(0);
        yield* orchestrators.updateTask(lead, bob, { plan });
        expect(yield* Queue.take(started)).toMatchObject({
          threadId: bob,
          initialMessage: { text: "Fix it.", attachments: [] },
        });
        expect(yield* store.ownerOf(bob)).toBe(lead);
        expect(yield* store.task(bob)).toMatchObject(plan);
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
        yield* Effect.flip(
          orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null, queuedOnly: true }),
        );
        expect(yield* store.ownerOf(bob)).toBe(lead);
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

const forwardedNotes = {
  type: "file",
  id: "thread-source-7c9e6679-7425-40de-944b-e07fc1f90ae7-txt",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
} as const satisfies ChatAttachment;

/** Queues `thread:bob` behind a full limit with these files, then frees the place. */
const queueWithFiles = Effect.fnUntraced(function* (
  { put, change }: Effect.Success<typeof setup>,
  attachments: ReadonlyArray<ChatAttachment>,
  whileQueued: Effect.Effect<void, PlatformError.PlatformError> = Effect.void,
  sourceThreadIds?: ReadonlyArray<ThreadId>,
) {
  const orchestrators = yield* Orchestrators.OrchestratorService;
  const store = yield* OrchestratorStore.OrchestratorStore;
  const { projectId } = liveThreadShell(lead);
  yield* insertThread(lead, { projectId });
  yield* insertThread(ann, { projectId });
  yield* orchestrators.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 1 });
  put(ann, working("run:1"));
  yield* launched(ann);
  expect(
    yield* orchestrators.launchAgent(
      { threadId: bob, orchestratorThreadId: lead },
      Effect.die("Started past the limit"),
      launchOf(bob, attachments, sourceThreadIds),
    ),
  ).toBeNull();
  expect((yield* store.queue)[0]?.launch.initialMessage.attachments).toEqual(attachments);
  yield* whileQueued;
  yield* change(ann, finished("run:1"));
});

it.effect("a launch with a forwarded file waits its turn and copies the file when it starts", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig;
      const at = (id: string) => `${attachmentsDir}/${id}.txt`;
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(at(forwardedNotes.id), "notes");
      yield* queueWithFiles(
        harness,
        [forwardedNotes],
        Effect.gen(function* () {
          expect(yield* fs.readDirectory(attachmentsDir)).toEqual([`${forwardedNotes.id}.txt`]);
        }),
      );

      const start = yield* Queue.take(harness.started);
      const [copy] = start.initialMessage!.attachments;
      expect(copy).toMatchObject({ ...forwardedNotes, id: expect.stringMatching(/^thread-bob-/) });
      expect(yield* fs.readFileString(at(copy!.id))).toBe("notes");
      // The report on ann follows the drain, so the launch has finished cleaning up by then.
      expect((yield* Queue.take(harness.reports)).text).toContain("thread:ann");
      expect((yield* fs.readDirectory(attachmentsDir)).toSorted()).toEqual(
        [`${copy!.id}.txt`, `${forwardedNotes.id}.txt`].toSorted(),
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each([
  ["a forwarded file", forwardedNotes, "is no longer available in its thread"],
  [
    "an upload",
    { ...forwardedNotes, id: "pending-7c9e6679-7425-40de-944b-e07fc1f90ae7-txt" },
    "cannot be sent: attachment not found",
  ],
] as const)("reports a queued launch that lost %s while it waited", ([, attachment, reason]) =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      yield* queueWithFiles(harness, [attachment]);
      const reports = yield* Effect.all([Queue.take(harness.reports), Queue.take(harness.reports)]);
      const report = reports.find(({ text }) => text.includes("could not start"));
      expect(report?.threadId).toBe(lead);
      expect(report?.text).toContain(`Attachment 'notes.txt' ${reason}`);
      // The report goes out before the launch leaves the queue, under the lock this waits for.
      const orchestrators = yield* Orchestrators.OrchestratorService;
      yield* orchestrators.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 1 });
      expect(yield* Queue.size(harness.started)).toBe(0);
      expect(yield* store.queue).toEqual([]);
      expect(yield* store.ownerOf(bob)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a launch repeated after a crash keeps the files its accepted message claimed", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const claimed = { ...forwardedNotes, id: "thread-bob-7c9e6679-7425-40de-944b-e07fc1f90ae7" };
      harness.messages.set(MessageId.make(`message:${bob}`), {
        attachments: [claimed],
      } as unknown as OrchestrationV2ConversationMessage);
      // The source is gone, so staging it again would fail the launch.
      yield* queueWithFiles(harness, [forwardedNotes]);
      const start = yield* Queue.take(harness.started);
      expect(start.initialMessage?.attachments).toEqual([claimed]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

/** Stores the file `forwardedNotes` names, and gives the files stored besides it. */
const storeNotes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig;
  const source = `${forwardedNotes.id}.txt`;
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* fs.writeFileString(`${attachmentsDir}/${source}`, "notes");
  return fs
    .readDirectory(attachmentsDir)
    .pipe(Effect.map((names) => names.filter((name) => name !== source)));
});

it.effect.each([
  ["leaves nothing", false],
  ["can be launched again, and starts once", true],
] as const)("a launch removed while its files are copied %s", ([, again]) =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const orchestrators = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const copies = yield* storeNotes;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      harness.queuedLaunch.copying = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      yield* queueWithFiles(harness, [forwardedNotes]);
      yield* Deferred.await(entered);
      // Removing takes the lock every orchestrator shares, so the copy must not hold it.
      yield* orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null });
      if (again) {
        const launch = yield* orchestrators.launchAgent(
          { threadId: bob, orchestratorThreadId: lead },
          Effect.die("Started beside the copy in progress"),
          launchOf(bob, [forwardedNotes]),
        );
        expect(launch).toBeNull();
        expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);
      }
      yield* Deferred.succeed(release, undefined);
      yield* Queue.take(harness.queuedLaunch.released);
      if (again) expect((yield* Queue.take(harness.started)).threadId).toBe(bob);
      expect(yield* Queue.size(harness.started)).toBe(0);
      expect(yield* copies).toHaveLength(again ? 1 : 0);
      expect(yield* store.ownerOf(bob)).toBe(again ? lead : null);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a queued launch does not copy files from a chat deleted while it waited", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const copies = yield* storeNotes;
      const source = ThreadId.make("thread:source");
      harness.put(source, {});
      yield* queueWithFiles(
        harness,
        [forwardedNotes],
        Effect.sync(() => harness.put(source, { deletedAt: at(1) })),
        [source],
      );
      const reports = yield* Effect.all([Queue.take(harness.reports), Queue.take(harness.reports)]);
      expect(reports.map(({ text }) => text)).toContainEqual(
        expect.stringContaining("A chat its files come from was deleted."),
      );
      expect(yield* copies).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a launch tried again after a crash replaces the copy it left", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig;
      const copies = yield* storeNotes;
      const claim = AttachmentClaims.claimLaunchAttachments(
        bob,
        [forwardedNotes],
        `launch:${bob}`,
      ).pipe(Effect.provide(DocumentText.layer));
      const { claimedPaths } = yield* claim;
      const [left] = yield* copies;
      yield* fs.writeFileString(`${attachmentsDir}/${left!}`, "no");
      expect(claimedPaths).toEqual([`${attachmentsDir}/${left!}`]);
      yield* queueWithFiles(harness, [forwardedNotes]);
      yield* Queue.take(harness.started);
      expect(yield* copies).toEqual([left]);
      expect(yield* fs.readFileString(`${attachmentsDir}/${left!}`)).toBe("notes");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a full disk keeps a launch queued and says so once", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    const disk = { free: 0 };
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      const copies = yield* storeNotes;
      yield* queueWithFiles(harness, [forwardedNotes]);
      const texts = (yield* Effect.all([
        Queue.take(harness.reports),
        Queue.take(harness.reports),
      ])).map(({ text }) => text);
      expect(texts).toContainEqual(
        expect.stringMatching(/is still waiting: There is not enough free disk space/),
      );
      expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);
      expect(yield* copies).toEqual([]);
      disk.free = Number.MAX_SAFE_INTEGER;
      yield* TestClock.adjust("6 minutes");
      expect((yield* Queue.take(harness.started)).threadId).toBe(bob);
    }).pipe(
      Effect.provide(
        harness.layer.pipe(
          Layer.provide(Layer.succeed(FreeDiskBytes, () => Effect.sync(() => disk.free))),
        ),
      ),
    );
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a launch waits when it cannot tell whether its message was accepted", () =>
  Effect.gen(function* () {
    const harness = yield* setup;
    harness.queuedLaunch.readable = false;
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      const copies = yield* storeNotes;
      yield* queueWithFiles(harness, [forwardedNotes]);
      expect((yield* Queue.take(harness.reports)).text).toContain("thread:ann");
      expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);
      expect(yield* copies).toEqual([]);
      harness.queuedLaunch.readable = true;
      yield* TestClock.adjust("6 minutes");
      expect((yield* Queue.take(harness.started)).threadId).toBe(bob);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("canceling and requeuing a launch invalidates its old place in line", () =>
  Effect.gen(function* () {
    const { layer } = yield* setup;
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      const { projectId } = liveThreadShell(lead);
      const reviewPullRequest = {
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
      };
      const pending = (threadId: ThreadId) =>
        OrchestratorStore.queueableLaunch({
          commandId: CommandId.make(`launch:${threadId}`),
          threadId,
          projectId,
          reviewPullRequest,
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
      expect(yield* store.queuedAssignment(original!.id)).toBeNull();
      expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob, ann]);
      expect((yield* store.queue)[0]?.launch.reviewPullRequest).toEqual(reviewPullRequest);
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
