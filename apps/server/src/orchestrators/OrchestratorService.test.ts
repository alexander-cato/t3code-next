// oxlint-disable effecttsgo/node-builtin-import -- Folder listings must not suspend on real I/O.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";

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
import { taskStatus } from "./OrchestratorTasks.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  WORKSPACE_PREPARATION_INPUT,
} from "../orchestration-v2/Orchestrator.ts";
import * as AttachmentClaims from "../orchestration-v2/AttachmentClaims.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { deletedWorkMark } from "../orchestration-v2/StepRetention.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import OrchestratorAgentsMigration from "../persistence/ForkMigrations/127_OrchestratorAgents.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { fitsReportPage } from "./OrchestratorReports.ts";
import * as Orchestrators from "./OrchestratorService.ts";
import * as OrchestratorStore from "./OrchestratorStore.ts";
import {
  EnvironmentId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  isOrchestratorThreadId,
  isGlobalOrchestratorThreadId,
  type OrchestratorTaskPlan,
  type ProjectTask,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  RESTART_PROMPT_UNCONFIRMED,
} from "@t3tools/contracts/orchestrationV2";
import {
  type ThreadPullRequestWatch,
  type ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScheduledTask, type ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";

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

const insertMessage = Effect.fnUntraced(function* (
  id: string,
  threadId: string,
  payload: object,
  run: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO orchestration_v2_projection_messages
    (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
    VALUES (${id},${threadId},${run},'user',0,${now},${now},${JSON.stringify(payload)})`;
});

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const timeline = new Map<TurnItemId, OrchestrationV2TurnItem>();
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const revisions = new Map<ThreadId, number>();
  const projectNames = new Map<ProjectId, string>();
  const input = {
    receipts: undefined as
      | {
          sink: EventSink.EventSinkV2["Service"];
          outbox: EffectOutbox.EffectOutboxV2["Service"];
          requests: Array<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]>;
          records: CommandId[];
        }
      | undefined,
    restarting: new Set<string>(),
    observedRestart: yield* Queue.unbounded<RunId>(),
    queued: false,
    steering: false,
    beforeReport: () => {},
    beforeCommit: (): Effect.Effect<void> => Effect.void,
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
  const change = (
    id: ThreadId,
    shell: Shell,
    type: "run.updated" | "run.background-work-cancelled" | "thread.visit-recorded" = "run.updated",
  ) =>
    Effect.sync(() => put(id, shell)).pipe(
      Effect.andThen(Queue.offer(events, { type, threadId: id } as OrchestrationV2DomainEvent)),
    );
  put(lead, finished("run:lead"));

  const deleted = new Set<ThreadId>();
  const withProjections = ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest));
  const deleteWorker = Effect.fnUntraced(function* (id: ThreadId) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const thread = {
      ...liveThreadShell(id, { runtimeMode: "auto" }),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: null,
    };
    yield* projections.apply({
      id: EventId.make(`create:${id}`),
      type: "thread.created",
      threadId: id,
      occurredAt: now,
      payload: thread,
    });
    yield* projections.apply({
      id: EventId.make(`delete:${id}`),
      type: "thread.deleted",
      threadId: id,
      occurredAt: now,
      payload: { ...thread, deletedAt: now },
    });
    expect(yield* projections.getThreadShell(id)).toBeNull();
    deleted.add(id);
  }, Effect.provide(withProjections));

  const threads = {
    getThreadShell: (id: ThreadId) =>
      deleted.has(id)
        ? ProjectionStore.ProjectionStoreV2.pipe(
            Effect.flatMap((projection) => projection.getThreadShell(id)),
            Effect.provide(withProjections),
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orDie,
          )
        : Effect.sync(() => shells.get(id) ?? null).pipe(Effect.tap(() => input.afterRead(id))),
    getTimelinePage: (id: ThreadId, { itemId }: ProjectionStore.ProjectionTimelinePageOptions) => {
      const item = itemId ? timeline.get(itemId) : undefined;
      const items =
        item?.threadId === id
          ? [
              {
                item,
                sourceItemId: item.id,
                sourceThreadId: id,
                position: item.ordinal,
                visibility: "local" as const,
              },
            ]
          : [];
      return Effect.succeed({
        items,
        totalItems: items.length,
        hasEarlier: false,
        hasMore: false,
      });
    },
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
        restartContinuationPending: (run) =>
          input.receipts
            ? input.receipts.outbox.get(`effect:restart-continuation:${run.id}`).pipe(
                Effect.map(
                  (result) =>
                    Option.isSome(result) &&
                    (result.value.status === "pending" || result.value.status === "running"),
                ),
                Effect.orDie,
              )
            : Effect.sync(() => {
                const pending = input.restarting.has(run.id);
                if (pending) Queue.offerUnsafe(input.observedRestart, run.id);
                return pending;
              }),
        ...threads,
        getMessagesById: (threadId, ids) =>
          queuedLaunch.readable
            ? Effect.sync(() => new Map([...messages].filter(([id]) => ids.includes(id))))
            : Effect.fail(
                new OrchestratorProjectionError({ threadId, cause: "The database is busy" }),
              ),
        streamDomainEvents: Stream.fromQueue(events),
        getThreadEventSequence: (id) =>
          input.receipts
            ? input.receipts.sink.latestSequence({ threadId: id }).pipe(Effect.orDie)
            : Effect.sync(() => revisions.get(id) ?? 0),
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
        dispatch: (command, expected, report) =>
          Effect.gen(function* () {
            if (command.type === "message.dispatch") {
              if (command.notification) input.beforeReport();
              if (report?.validate) yield* input.beforeCommit();
              const receipts = input.receipts;
              if (command.notification && receipts && report) {
                const notification = command.notification;
                const now = yield* DateTime.now;
                const request: Parameters<typeof receipts.sink.commitCommand>[0] = {
                  threadId: command.threadId,
                  commandId: command.commandId,
                  commandType: command.type,
                  acceptedAt: now,
                  ...(expected === undefined ? {} : { expectedThreadSequence: expected }),
                  report: {
                    ...report,
                    record: report.record.pipe(
                      Effect.tap(() => Effect.sync(() => receipts.records.push(command.commandId))),
                    ),
                  },
                  effects: [],
                  events: [
                    {
                      id: EventId.make(`event:${command.commandId}`),
                      type: "message.updated",
                      threadId: command.threadId,
                      occurredAt: now,
                      payload: {
                        id: command.messageId,
                        threadId: command.threadId,
                        runId: null,
                        nodeId: null,
                        createdBy: "agent",
                        creationSource: "server",
                        role: "user",
                        text: command.text,
                        notification,
                        attachments: [],
                        streaming: false,
                        createdAt: now,
                        updatedAt: now,
                      },
                    },
                  ],
                };
                receipts.requests.push(request);
                const result = yield* receipts.sink.commitCommand(request).pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestratorCommandRejectedError({
                        commandId: command.commandId,
                        commandType: command.type,
                        cause,
                      }),
                  ),
                );
                if (result.committed) yield* Queue.offer(reports, command);
                return {
                  sequence: result.receipt.resultSequence,
                  storedEvents: result.storedEvents,
                };
              }
              if (
                (expected !== undefined && expected !== revisions.get(command.threadId)) ||
                [...(report?.sources ?? [])].some(
                  ([id, revision]) => revisions.get(id) !== revision,
                ) ||
                [...(report?.restartSources ?? [])].some(([, id]) => input.restarting.has(id)) ||
                (report?.validate && !(yield* report.validate))
              )
                return yield* new OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "thread changed",
                });
              if (refuse.ids.has(command.commandId) || refuse.next) {
                refuse.next = false;
                refuse.ids.add(command.commandId);
                yield* Queue.offer(refuse.seen, command.commandId);
                return yield* new OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "busy",
                });
              }
              if (report) yield* report.record;
              yield* Queue.offer(reports, command);
              delivered.set(command.messageId, {
                id: command.messageId,
                text: command.text,
              } as OrchestrationV2ConversationMessage);
            }
            return { sequence: 1, storedEvents: [] };
          }),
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
        listShells: (options) =>
          Effect.succeed(
            [...projectNames].flatMap(([id, title]) =>
              options?.projectIds && !options.projectIds.includes(id)
                ? []
                : [
                    {
                      id,
                      title,
                      workspaceRoot: "/projects/acme",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: "2026-01-01T00:00:00.000Z",
                      updatedAt: "2026-01-01T00:00:00.000Z",
                    },
                  ],
            ),
          ),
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
    Layer.provide(layerInstantListing),
  );
  return {
    layer,
    timeline,
    projectNames,
    deleteWorker,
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

// The sweep publishes after every check, which lists each orchestrator's folder. Real disk I/O there
// can outlast a clock step on a busy machine, and the sweep then arms its timer past the test's last
// step. Listing without suspending lets `TestClock.adjust` settle each woken sweep.
const layerInstantListing = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) => ({
    ...fs,
    readDirectory: (directory: string) =>
      Effect.sync(() => (NodeFS.existsSync(directory) ? NodeFS.readdirSync(directory) : [])),
  })),
);

// The sweep loop re-arms its fifteen-second timer after every check. One jump can end
// before the loop waits again, so step through windows and let each pending wait fire.
const sweepThrough = (span: string) => {
  const [count = "0", unit = "seconds"] = span.split(" ");
  let left = Number(count) * (unit.startsWith("minute") ? 60 : 1);
  const steps: number[] = [];
  while (left > 0) {
    const step = Math.min(10, left);
    steps.push(step * 1000);
    left -= step;
  }
  return Effect.forEach(steps, (step) => TestClock.adjust(step), { discard: true });
};

// Absent reports are proved by the next one: each `Queue.take` must be exactly the expected news.

it("keeps an active turn working across a queued follow-up", () => {
  const queued = {
    ...liveThreadShell(ann),
    ...idle,
    status: "queued" as const,
    latestRunId: RunId.make("next"),
    activityRunStatus: null,
  };
  const active = {
    ...queued,
    activeRunId: RunId.make("current"),
    activityRunStatus: "running" as const,
  };
  expect(taskStatus(active).state).toBe("working");
  expect(taskStatus({ ...active, pendingDecisionCount: 1 }).state).toBe("needs-you");
  expect(taskStatus({ ...queued, ...working("next") }).state).toBe("working");
  expect(taskStatus(queued).state).toBe("queued");
});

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

it.effect.each(["promoted", "reserved during report", "declined"] as const)(
  "keeps an unassigned completion watched until recovery settles (%s)",
  (phase) =>
    Effect.gen(function* () {
      const { layer, put, change, replies, reports, input } = yield* setup;
      yield* Effect.gen(function* () {
        put(ann, working("run:source"));
        yield* launched(ann);
        yield* TestClock.adjust("1 minute");
        replies.set("run:source", "Waiting on the child");
        replies.set("run:successor", "Child delivered");
        if (phase === "reserved during report") {
          input.beforeReport = () => {
            input.beforeReport = () => {};
            input.restarting.add("run:source");
          };
        } else {
          input.restarting.add("run:source");
        }
        yield* change(ann, finished("run:source"), "run.background-work-cancelled");
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.take(input.observedRestart)).toBe("run:source");
        expect(yield* Queue.size(reports)).toBe(0);
        if (phase !== "declined") yield* change(ann, working("run:successor"));
        input.restarting.clear();
        if (phase !== "declined") yield* change(ann, finished("run:successor"));
        // Declining a wake changes only the outbox, with no worker event.
        yield* TestClock.adjust("1 minute");
        expect((yield* Queue.take(reports)).text).toContain(
          phase === "declined" ? "Waiting on the child" : "Child delivered",
        );
        yield* TestClock.adjust("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["reassign", "transfer", "transfer with report", "archived lead"] as const)(
  "scopes real report receipts to each assignment on one unchanged worker run (%s)",
  (phase) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const events = yield* EventStore.EventStoreV2;
      const { layer, input, put, change, reports } = yield* setup;
      const requests: Array<Parameters<typeof sink.commitCommand>[0]> = [];
      const records: CommandId[] = [];
      input.receipts = { sink, outbox, requests, records };
      const now = yield* DateTime.now;
      const other = ThreadId.make("orchestrator:other");
      put(other, finished("run:other"));
      yield* sink.write({
        events: [lead, ann, other].map((threadId) => ({
          id: EventId.make(`event:create:${threadId}`),
          type: "thread.created" as const,
          threadId,
          occurredAt: now,
          payload: idleThreadProjection(liveThreadShell(threadId)).thread,
        })),
      });
      const sequence = yield* sink.latestSequence({ threadId: ann });
      const a = { outcome: "verified", nextAction: "Verify A" } as const;
      const b = { outcome: "implemented", nextAction: "Implement B" } as const;
      const hold = (threadId: ThreadId, sourceRunId: RunId) =>
        sink.writeWithEffects({
          events: [],
          effects: [
            {
              id: `effect:restart-continuation:${sourceRunId}`,
              commandId: CommandId.make(`hold:${sourceRunId}`),
              threadId,
              request: { type: "provider-runtime.continue", sourceRunId, cause: "provider_exit" },
            },
          ],
        });
      const workerId = "report-lease";
      const row = Effect.gen(function* () {
        const store = yield* OrchestratorStore.OrchestratorStore;
        return (yield* store.agents).find((agent) => agent.threadId === ann)!;
      });
      const delivered = Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(1);
        const command = yield* Queue.take(reports);
        const saved = yield* row;
        expect(saved.assignmentId).toBeTruthy();
        expect(saved.task).not.toHaveProperty("assignmentId");
        expect(saved.task?.attempts).toBe(1);
        expect(saved.reported).toMatch(/^recover:/);
        const request = requests.at(-1)!;
        expect(request.commandId).toBe(command.commandId);
        expect(request.report?.assignments?.get(ann)).toBe(saved.assignmentId);
        expect((yield* sink.commitCommand(request)).committed).toBe(false);
        expect(yield* row).toEqual(saved);
        return saved.assignmentId;
      });
      if (phase !== "reassign") {
        const sql = yield* SqlClient.SqlClient;
        const assignment = { ...a, instructions: "Only for this assignment" };
        const cleanMembership = (owner: ThreadId) =>
          Effect.gen(function* () {
            const store = yield* OrchestratorStore.OrchestratorStore;
            const saved = yield* row;
            expect(saved.orchestratorThreadId).toBe(owner);
            expect(saved.task).toBeUndefined();
            expect(saved.assignmentId).toBeNull();
            expect(saved.reportDigest).toBeNull();
            expect(saved.reported?.startsWith("recover:")).not.toBe(true);
            expect(yield* store.turnNote(ann)).not.toContain(assignment.instructions);
            yield* TestClock.adjust("1 minute");
            expect(yield* Queue.size(reports)).toBe(0);
          });
        const first = yield* Effect.gen(function* () {
          const service = yield* Orchestrators.OrchestratorService;
          const store = yield* OrchestratorStore.OrchestratorStore;
          put(ann, working("run:same"));
          yield* launched(ann);
          yield* service.updateTask(lead, ann, { plan: assignment });
          yield* service.updateTask(lead, ann, {
            evidence: { stage: "implemented", detail: "Partial change" },
          });
          yield* change(ann, finished("run:same"));
          const id = yield* delivered;
          const charged = yield* row;
          expect(charged.task?.evidence).toHaveLength(1);
          expect(yield* store.turnNote(ann)).toContain(assignment.instructions);
          expect(yield* store.turnNote(ann)).not.toContain(id!);
          yield* store.setReported(charged, charged.reported, "prior-digest");
          const before = yield* row;
          yield* service.setAgent({ threadId: ann, orchestratorThreadId: lead });
          yield* Effect.flip(
            service.setAgent({ threadId: ann, orchestratorThreadId: other }, "user", other),
          );
          expect(yield* row).toEqual(before);
          if (phase === "archived lead") {
            const projectId = liveThreadShell(lead).projectId;
            yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${DateTime.formatIso(now)}
            WHERE thread_id = ${lead}`;
            yield* store.adopt(other, projectId);
            const adopted = yield* row;
            expect(adopted.orchestratorThreadId).toBe(other);
            expect(adopted.assignmentId).toBe(id);
            expect(adopted.task).toEqual(charged.task);
            expect(adopted.reported).toBe(OrchestratorStore.BASELINE);
            return id;
          }
          yield* service.setAgent({ threadId: ann, orchestratorThreadId: other });
          yield* cleanMembership(other);
          if (phase === "transfer with report") {
            yield* service.updateTask(other, ann, { plan: b });
            expect(yield* delivered).not.toBe(id);
            expect(requests.at(-1)?.threadId).toBe(other);
          }
          return id;
        }).pipe(Effect.provide(layer));
        if (phase === "archived lead") return;
        yield* Effect.gen(function* () {
          const service = yield* Orchestrators.OrchestratorService;
          expect((yield* row).orchestratorThreadId).toBe(other);
          yield* service.setAgent({ threadId: ann, orchestratorThreadId: lead });
          yield* cleanMembership(lead);
          const clean = yield* row;
          expect((yield* sink.commitCommand(requests[0]!)).committed).toBe(false);
          expect(yield* row).toEqual(clean);
          yield* service.updateTask(lead, ann, { plan: assignment });
          const fresh = yield* delivered;
          expect(fresh).not.toBe(first);
          expect((yield* row).task?.evidence).toEqual([]);
          expect(requests.at(-1)?.threadId).toBe(lead);
          yield* service.updateTask(lead, ann, { plan: { ...assignment, nextAction: "Reword A" } });
          yield* TestClock.adjust("6 minutes");
          expect((yield* row).assignmentId).toBe(fresh);
          expect((yield* row).task?.attempts).toBe(1);
          expect(yield* Queue.size(reports)).toBe(0);
          expect(requests).toHaveLength(phase === "transfer" ? 2 : 3);
          expect(new Set(requests.map((request) => request.commandId)).size).toBe(requests.length);
          expect(records).toEqual(requests.map((request) => request.commandId));
          expect(yield* sink.latestSequence({ threadId: ann })).toBe(sequence);
        }).pipe(Effect.provide(layer));
        return;
      }
      const ids = yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        put(ann, working("run:same"));
        yield* launched(ann);
        yield* service.updateTask(lead, ann, { plan: a });
        yield* change(ann, finished("run:same"));
        const first = yield* delivered;
        yield* service.updateTask(lead, ann, { plan: { ...a, nextAction: "Reword A" } });
        yield* TestClock.adjust("6 minutes");
        expect((yield* row).assignmentId).toBe(first);
        expect((yield* row).task?.attempts).toBe(1);
        expect(yield* Queue.size(reports)).toBe(0);
        yield* service.updateTask(lead, ann, { plan: b });
        const second = yield* delivered;

        yield* hold(ann, RunId.make("run:same"));
        yield* service.updateTask(lead, ann, { plan: { ...a, waitFor: "approval" } });
        const third = (yield* row).assignmentId;
        yield* service.updateTask(lead, ann, { plan: { ...a, instructions: "Fresh A" } });
        yield* TestClock.adjust("1 minute");
        expect((yield* row).assignmentId).toBe(third);
        expect((yield* row).task?.attempts).toBe(0);
        expect(requests).toHaveLength(2);
        const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        expect(claimed.id).toBe("effect:restart-continuation:run:same");
        // An accepted receipt still replays under a new hold and a different assignment.
        expect((yield* sink.commitCommand(requests[0]!)).committed).toBe(false);
        expect((yield* row).task?.attempts).toBe(0);
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        return [first, second, third];
      }).pipe(Effect.provide(layer));

      // Recreate the service against the same store. The silent decline emits no worker event.
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        expect((yield* row).assignmentId).toBe(ids[2]);
        yield* outbox.succeed({ effectId: "effect:restart-continuation:run:same", workerId });
        expect(yield* delivered).toBe(ids[2]);
        yield* hold(lead, RunId.make("run:lead"));
        yield* service.updateTask(lead, ann, { plan: null });
        yield* service.updateTask(lead, ann, { plan: a });
        const recreated = (yield* row).assignmentId;
        expect(ids).not.toContain(recreated);
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        expect(claimed.id).toBe("effect:restart-continuation:run:lead");
        yield* outbox.succeed({ effectId: claimed.id, workerId });
        expect(yield* delivered).toBe(recreated);
        yield* service.setAgent({ threadId: ann, orchestratorThreadId: null });
        yield* service.setAgent({ threadId: ann, orchestratorThreadId: lead });
        yield* service.updateTask(lead, ann, { plan: a });
        const adopted = yield* delivered;
        expect(new Set([...ids, recreated, adopted]).size).toBe(5);
        yield* TestClock.adjust("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        expect(requests).toHaveLength(5);
        expect(new Set(requests.map((request) => request.commandId)).size).toBe(5);
        expect(records).toEqual(requests.map((request) => request.commandId));
        // A stale batch with a fresh command ID cannot charge the newly adopted assignment.
        const old = requests[0]!;
        const stale = yield* sink
          .commitCommand({
            ...old,
            commandId: CommandId.make("stale-assignment"),
            expectedThreadSequence: yield* sink.latestSequence({ threadId: lead }),
            events: old.events.map((event) => {
              if (event.type !== "message.updated") throw new Error("Expected a report message");
              return {
                ...event,
                id: EventId.make("stale-event"),
                payload: { ...event.payload, id: MessageId.make("stale-message") },
              };
            }),
          })
          .pipe(Effect.flip);
        expect(stale.cause).toMatchObject({
          _tag: "EventSinkWriteError",
          cause: "The assignment changed before the report committed.",
        });
        expect(records).toHaveLength(5);
        expect((yield* row).assignmentId).toBe(adopted);
        expect(yield* sink.latestSequence({ threadId: ann })).toBe(sequence);
        expect(
          yield* events
            .read({ threadId: lead, eventType: "message.updated" })
            .pipe(Stream.runCollect),
        ).toHaveLength(5);

        // Keep the evidence and clock identical. Only the assignment distinguishes these digests.
        const proof = { stage: "verified", detail: "Checks passed" } as const;
        yield* service.updateTask(lead, ann, { evidence: proof });
        const completed = yield* Queue.take(reports);
        const previous = yield* row;
        expect(previous.reportDigest).toBeTruthy();
        put(lead, working("run:lead"));
        yield* service.updateTask(lead, ann, { plan: null });
        yield* service.updateTask(lead, ann, { plan: a });
        yield* service.updateTask(lead, ann, { evidence: proof });
        yield* change(lead, finished("run:lead"));
        const renewed = yield* Queue.take(reports);
        expect(renewed.commandId).not.toBe(completed.commandId);
        const current = yield* row;
        expect(current.task?.evidence).toEqual(previous.task?.evidence);
        expect(current.reportDigest).not.toBe(previous.reportDigest);
        expect(current.reported).not.toBe(previous.reported);
        expect(current.task?.attempts).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          EventSink.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                EffectOutbox.layer,
                EventStore.layer,
                ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
              ),
            ),
            Layer.provideMerge(Sqlite.layerMemory),
          ),
        ),
      ),
    ),
);

it.effect("holds recovery for a blocked completion until the user visits", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const projectId = liveThreadShell(lead).projectId;
      yield* insertThread(lead, { projectId });
      yield* insertThread(ann, { projectId });
      const needsYou = service.projectTasks({ projectId, query: "", state: "needs-you" });
      put(ann, working("run:blocked"));
      yield* launched(ann);
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "verified", nextAction: "Verify the fix" },
      });
      const blocked = {
        ...liveThreadShell(ann),
        ...finished("run:blocked", {
          latestRunPermissionDenied: true,
          latestRunCompletedAt: at(0),
        }),
      };
      const task = yield* store.task(ann);
      for (const assignment of [undefined, task ?? undefined]) {
        expect(taskStatus(blocked, assignment).state).toBe("needs-you");
        expect(taskStatus({ ...blocked, pendingDecisionCount: 1 }, assignment).reason).toBe(
          "question",
        );
        expect(taskStatus({ ...blocked, latestRunStopRequested: true }, assignment).state).toBe(
          "stopped",
        );
        expect(taskStatus({ ...blocked, settledOverride: "settled" }, assignment).state).not.toBe(
          "needs-you",
        );
        expect(taskStatus({ ...blocked, lastVisitedAt: at(0) }, assignment).state).not.toBe(
          "needs-you",
        );
      }
      yield* change(ann, blocked);
      expect((yield* needsYou).items.map((item) => item.threadId)).toEqual([ann]);
      yield* TestClock.adjust("6 minutes");
      expect((yield* store.task(ann))?.attempts).toBe(0);
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(ann, { ...blocked, lastVisitedAt: at(1) }, "thread.visit-recorded");
      expect((yield* needsYou).items).toEqual([]);
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("recovers unfinished work a bounded number of times and respects explicit stops", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports, input, replies } = yield* setup;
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
      input.restarting.add("run:cut");
      yield* change(ann, finished("run:cut", { status: "cancelled" }));
      yield* service.updateTask(lead, ann, { plan });
      yield* TestClock.adjust("6 minutes");
      expect((yield* store.task(ann))?.attempts).toBe(0);
      expect(yield* Queue.size(reports)).toBe(0);
      expect(yield* Queue.take(input.observedRestart)).toBe("run:cut");
      input.restarting.delete("run:cut");
      yield* Queue.clear(input.observedRestart);
      // The successor wins between the shell read and the pending-effect check.
      const successorWritten = yield* Queue.unbounded<void>();
      input.afterRead = (id) =>
        Effect.sync(() => {
          if (id !== ann) return;
          input.afterRead = () => Effect.void;
          put(ann, working("run:successor"));
          Queue.offerUnsafe(successorWritten, undefined);
        });
      yield* change(ann, finished("run:cut", { status: "cancelled" }));
      yield* Queue.take(successorWritten);
      expect(yield* Queue.size(reports)).toBe(0);
      const stopped = yield* Queue.unbounded<void>();
      input.beforeReport = () => {
        input.beforeReport = () => {};
        put(ann, finished("run:successor", { latestRunStopRequested: true }));
        Queue.offerUnsafe(stopped, undefined);
      };
      yield* change(ann, finished("run:successor", { status: "failed" }));
      yield* Queue.take(stopped);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      expect((yield* store.task(ann))?.attempts).toBe(0);
      const uncertain = finished("run:unconfirmed", {
        status: "failed",
        lastErrorCode: RESTART_PROMPT_UNCONFIRMED,
      });
      yield* change(ann, uncertain);
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(lead, uncertain);
      yield* change(ann, finished("run:later", { status: "failed" }));
      yield* TestClock.adjust("6 minutes");
      expect((yield* store.task(ann))?.attempts).toBe(0);
      expect(yield* Queue.size(reports)).toBe(0);
      input.restarting.add("run:lead");
      yield* change(lead, finished("run:lead"));
      expect(yield* Queue.take(input.observedRestart)).toBe("run:lead");
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      input.restarting.clear();
      yield* TestClock.adjust("1 minute");
      expect((yield* Queue.take(reports)).text).toContain("Implement the approved fix");
      yield* TestClock.adjust("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      // A completed reply about the interruption supplies no evidence of delivery.
      replies.set("run:resumed", "The quota was exhausted before implementation.");
      yield* change(ann, finished("run:resumed"));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 2 of 2");
      yield* service.updateTask(lead, ann, { plan: { ...plan, nextAction: "Implement this fix" } });
      // The budget is spent, so the orchestrator hears once that nothing more will come.
      yield* TestClock.adjust("6 minutes");
      const spent = yield* Queue.take(reports);
      expect(spent.text).toContain("did not reach the requested outcome (verified) after 2");
      expect(spent.text).toContain("The quota was exhausted before implementation.");
      expect(spent.notification?.outcome).toBe("failed");
      const asksAgain = Effect.fnUntraced(function* (run: string) {
        yield* TestClock.adjust("1 minute");
        yield* change(ann, finished(run, { latestRunRequestedAt: yield* DateTime.now }));
      });
      // The user asks for more, here and then through Global. Each ends with one report, and runs
      // the orchestrator starts again by itself stay quiet.
      const global = "orchestrator:global:asked";
      for (const via of [null, "lead", "global"]) {
        if (via !== null) {
          yield* insertMessage(`ask:${via}`, via === "lead" ? lead : global, { createdBy: "user" });
          if (via === "global")
            yield* insertMessage("relay", lead, { createdBy: "agent", senderThreadId: global });
          replies.set(`run:${via}`, `Tweaked for ${via}`);
          yield* asksAgain(`run:${via}`);
          const later = yield* Queue.take(reports);
          expect(later.text).toContain("did not reach the requested outcome (verified) after 2");
          expect(later.text).toContain(`Tweaked for ${via}`);
        }
        yield* asksAgain(`run:again:${via}`);
        yield* TestClock.adjust("6 minutes");
        expect((yield* store.task(ann))?.attempts).toBe(2);
        expect(yield* Queue.size(reports)).toBe(0);
      }
      // Two requests queued together, here or in Global, each count from the turn that handles them.
      const sql = yield* SqlClient.SqlClient;
      for (const chat of [lead, global]) {
        const queued = [`run:first:${chat}`, `run:second:${chat}`];
        for (const [ordinal, run] of queued.entries()) {
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
            VALUES (${run},${chat},${ordinal},'codex','queued','1970-01-01T00:00:00.000Z','{}')`;
          yield* insertMessage(`ask:${run}`, chat, { createdBy: "user" }, run);
        }
        for (const run of queued) {
          yield* TestClock.adjust("1 minute");
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed',
            payload_json=${JSON.stringify({ startedAt: DateTime.formatIso(yield* DateTime.now) })}
            WHERE run_id=${run}`;
          if (chat === global)
            yield* insertMessage(`relay:${run}`, lead, {
              createdBy: "agent",
              senderThreadId: global,
            });
          replies.set(`${run}:tweak`, `Result of ${run}.`);
          yield* asksAgain(`${run}:tweak`);
          expect((yield* Queue.take(reports)).text).toContain(`Result of ${run}`);
        }
      }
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

it.effect("a closed chat still returns its outcome once, across a busy lead and a restart", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports, replies } = yield* setup;
    const cat = ThreadId.make("thread:cat");
    const plan = { outcome: "merged", nextAction: "Merge when ready" } as const;
    const close = (minute: number): Shell => ({
      latestRunCompletedAt: at(minute),
      settledOverride: "settled",
      settledAt: at(minute),
    });
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      for (const id of [ann, bob, cat]) {
        put(id, working(`run:${id}`));
        yield* launched(id);
        yield* service.updateTask(lead, id, {
          plan: id === cat ? { ...plan, outcome: "verified" } : plan,
        });
      }
      yield* change(lead, working("run:busy"));
      replies.set(`run:${ann}`, "The export fix is merged.");
      const done = { pullRequests: [link("passing", "merged")] };
      yield* change(ann, finished(`run:${ann}`, { ...done, latestRunCompletedAt: at(1) }));
      yield* sweepThrough("1 minute");
      yield* change(ann, finished(`run:${ann}`, { ...done, ...close(1) }));
      yield* change(
        bob,
        finished(`run:${bob}`, { ...close(1), status: "failed", lastError: "No credit" }),
      );
      // Closed before these notices existed.
      yield* change(cat, finished(`run:${cat}`, close(0)));
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
    put(lead, finished("run:busy"));
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const report = yield* Queue.take(reports);
      expect(report.notification?.summary).toBe("2 agents have news");
      expect(report.text).toContain("The export fix is merged.");
      expect(report.text).toContain("failed: No credit. Its chat was closed before");
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);

      // The lead heard this result, recorded what it checked and closed the chat itself.
      yield* change(cat, working("run:next"));
      yield* change(cat, finished("run:next", { latestRunCompletedAt: at(3) }));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      yield* change(lead, working("run:check"));
      yield* service.updateTask(lead, cat, { evidence: { stage: "verified", detail: "Checked" } });
      yield* change(cat, finished("run:next", close(3)));
      yield* change(lead, finished("run:check"));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);

      // A replacement hears only about what closed after it took over.
      put(lead, finished("run:replacement", { createdAt: at(30) }));
      for (const row of yield* store.agents)
        yield* store.setReported(row, OrchestratorStore.BASELINE);
      const merged = { pullRequests: [link("passing", "merged")] };
      yield* change(ann, finished(`run:${ann}`, { ...merged, ...close(1) }));
      yield* change(bob, finished(`run:${bob}`, { ...close(1), settledAt: at(31) }));
      yield* sweepThrough("1 minute");
      const [report, ...rest] = yield* Queue.clear(reports);
      expect(rest).toEqual([]);
      expect(report?.notification?.source).toMatchObject({ childThreadId: bob });
      yield* change(ann, finished(`run:${ann}`, { ...merged, ...close(1) }));
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("reports an ordinary worker that finished while the server was down", () =>
  Effect.gen(function* () {
    const { layer, put, reports, replies } = yield* setup;
    yield* Effect.gen(function* () {
      put(ann, working("run:ann"));
      yield* launched(ann);
      yield* sweepThrough("1 minute");
    }).pipe(Effect.provide(layer));
    replies.set("run:ann", "Login is fixed.");
    put(ann, finished("run:ann"));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      expect((yield* Queue.take(reports)).text).toContain("Login is fixed.");
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "a usage limit is final only without a scheduled resume, and a later result returns",
  () =>
    Effect.gen(function* () {
      const { layer, put, change, reports } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const plan = { outcome: "verified", nextAction: "Check the export" } as const;
        for (const id of [ann, bob]) {
          put(id, working(`run:${id}`));
          yield* launched(id);
          yield* service.updateTask(lead, id, { plan });
        }
        const limited = (id: ThreadId, autoResume: boolean) =>
          finished(`run:${id}`, {
            status: "failed",
            lastErrorClass: "usage_limit",
            lastError: "Weekly limit reached",
            latestRunCompletedAt: at(1),
            limitRecovery: {
              runId: RunId.make(`run:${id}`),
              resetAt: DateTime.formatIso(at(600)),
              autoResume,
              snooze: false,
            },
          });
        yield* change(ann, limited(ann, false));
        yield* change(bob, limited(bob, true));
        yield* sweepThrough("2 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sweepThrough("10 minutes");
        const [notice, ...rest] = yield* Queue.clear(reports);
        expect(rest).toEqual([]);
        expect(notice?.notification).toMatchObject({
          source: { childThreadId: ann },
          outcome: "failed",
        });
        expect(notice?.text).toContain("failed: Weekly limit reached. It reached its provider's");
        expect(notice?.text).toContain("No automatic resume is scheduled");

        // The user asked for another try, which hits the same limit.
        yield* insertMessage("retry", lead, { createdBy: "user" });
        yield* sweepThrough("1 minute");
        const again = { latestRunId: RunId.make("run:retry"), latestRunRequestedAt: at(14) };
        yield* change(ann, { ...limited(ann, false), ...again });
        expect((yield* Queue.take(reports)).text).toBe(notice?.text);

        yield* change(ann, working("run:later"));
        yield* service.updateTask(ann, ann, { evidence: { stage: "verified", detail: "Checked" } });
        yield* change(ann, finished("run:later"));
        expect((yield* Queue.take(reports)).text).toContain("has evidence for verified");
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("names a prerequisite that can no longer finish, for running and queued work", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports, started } = yield* setup;
    const cat = ThreadId.make("thread:cat");
    const queued = yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const { projectId } = liveThreadShell(lead);
      yield* insertThread(lead, { projectId });
      const plan = { outcome: "verified", nextAction: "Check the build" } as const;
      for (const id of [ann, bob]) {
        yield* insertThread(id, { projectId });
        put(id, working(`run:${id}`, { title: `Task ${id}` }));
        yield* launched(id);
        yield* service.updateTask(lead, id, {
          plan: id === bob ? { ...plan, dependsOn: [ann] } : plan,
        });
      }
      yield* service.launchAgent(
        { threadId: cat, orchestratorThreadId: lead },
        Effect.die("Started before its prerequisite"),
        launchOf(cat),
        true,
        { ...plan, dependsOn: [ann] },
      );
      yield* change(bob, finished(`run:${bob}`));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      // The user's own Stop is not news. What waited for that work is.
      yield* change(
        ann,
        finished(`run:${ann}`, { title: `Task ${ann}`, latestRunStopRequested: true }),
      );
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* sweepThrough("9 minutes");
      const told = yield* Queue.clear(reports);
      expect(told).toHaveLength(2);
      for (const { text } of told) {
        expect(text).toContain(`Task ${ann}`);
        expect(text).toContain("can no longer finish by itself");
      }
      expect(told.map(({ text }) => text).join()).toContain(`"Fix ${cat}" could not start`);
      expect(yield* Queue.size(started)).toBe(0);
      return told.find(({ text }) => text.startsWith("Queued agent"));
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      yield* sweepThrough("1 minute");
      // The engine answers a repeated command id without sending it again.
      expect((yield* Queue.clear(reports)).map(({ commandId }) => commandId)).toEqual([
        queued?.commandId,
      ]);

      // One that used its recovery checks still gets its last check's five minutes.
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const [dan, eve] = [ThreadId.make("thread:dan"), ThreadId.make("thread:eve")];
      const plan = { outcome: "verified", nextAction: "Check the build" } as const;
      for (const id of [dan, eve]) {
        yield* insertThread(id, { projectId: liveThreadShell(lead).projectId });
        put(id, working(`run:${id}`));
        yield* launched(id);
        yield* service.updateTask(lead, id, {
          plan: id === eve ? { ...plan, dependsOn: [dan] } : plan,
        });
      }
      yield* store.saveTask(dan, {
        ...(yield* store.task(dan))!,
        attempts: 2,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* change(eve, finished(`run:${eve}`));
      yield* change(dan, finished(`run:${dan}`));
      yield* sweepThrough("4 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* sweepThrough("2 minutes");
      const spent = (yield* Queue.clear(reports)).map(({ text }) => text).join();
      expect(spent).toContain("can no longer finish by itself");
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
      // Earlier evidence says nothing about a later prompt whose delivery is unknown.
      yield* change(
        ann,
        finished("run:follow-up", { status: "failed", lastErrorCode: RESTART_PROMPT_UNCONFIRMED }),
      );
      expect((yield* Queue.take(reports)).text).toContain("could not be confirmed");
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
      const { layer, put, projectNames } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const projectId = liveThreadShell(lead).projectId;
        projectNames.set(projectId, "Main");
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
        const cleaned = ThreadId.make("thread:cleaned");
        yield* insertThread(cleaned, { projectId, title: "Cleaned up" });
        put(cleaned, finished("run:cleaned"));
        yield* insertThread(lead, { projectId });
        yield* insertThread(ann, {
          projectId,
          title: "Migration in progress",
          payload: { stageStartedAt: "1970-01-01T00:01:00.000Z" },
        });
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
        // The chat worked, and only the mark says so once its old steps are deleted.
        const cleanedUp = service.projectTasks({ ...input, query: "Cleaned up" });
        expect((yield* cleanedUp).items).toEqual([]);
        yield* sql`INSERT INTO orchestration_v2_projection_metadata ${sql.insert({
          projection_name: deletedWorkMark(cleaned),
          schema_version: 1,
          last_sequence: 0,
          updated_at: "2026-01-01T00:00:00.000Z",
        })}`;
        expect((yield* cleanedUp).items).toMatchObject([{ threadId: cleaned }]);
        yield* sql`DELETE FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${deletedWorkMark(cleaned)}`;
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
        const since = "2026-01-01T00:00:00.000Z";
        expect(
          yield* service.projectTasks({ ...input, group: "open", shippedSince: since }),
        ).toMatchObject({
          items: [
            {
              threadId: ann,
              agents: ["claudeAgent", "codex", "devin"],
              since: "1970-01-01T00:01:00.000Z",
            },
          ],
          nextCursor: null,
          shipped: 0,
        });
        const overview = yield* service.workOverview({ shippedSince: "2099-01-01T00:00:00.000Z" });
        expect(overview).toMatchObject({
          projects: [{ projectId, shipped: 0 }],
          items: [{ threadId: ann }],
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
        const archived = { latestRunCompletedAt: at(0), archivedAt: at(3) };
        put(ann, finished("run:next", { stage: "building", ...archived }));
        put(ThreadId.make("thread:126"), finished("run:126", { stage: "done", ...archived }));
        // Snoozed when archived, so the later expiry must not restore the older date.
        const snoozed = ThreadId.make("thread:125");
        put(
          snoozed,
          finished("run:125", {
            stage: "done",
            snoozedAt: at(1),
            snoozedUntil: at(3.5),
            ...archived,
          }),
        );
        const finishedSince = DateTime.formatIso(at(2));
        const { items } = yield* service.projectTasks({
          ...input,
          group: "finished",
          finishedSince,
        });
        expect(new Map(items.map((item) => [item.threadId, item.finishedAt]))).toEqual(
          new Map([
            [ann, DateTime.formatIso(at(3))],
            [snoozed, DateTime.formatIso(at(3))],
          ]),
        );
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
      syncedAt: DateTime.formatIso(at(0)),
      mergeability: "mergeable",
      reviewDecision: "approved",
      isDraft: false,
    },
    watch,
  }) as ThreadPullRequestLink;

it.effect(
  "counts dated shipments across all pages, including work still awaiting installation",
  () =>
    Effect.gen(function* () {
      const { layer, put, projectNames } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        const other = ProjectId.make("unled");
        projectNames.set(projectId, "Main");
        projectNames.set(other, "Other");
        yield* insertThread(lead, { projectId });
        const today = "2026-01-01T00:00:00.000Z";
        const yesterday = "2025-12-31T22:59:00.000Z";
        for (let i = 0; i < 123; i++) {
          const threadId = ThreadId.make("thread:delivered-" + i);
          yield* insertThread(threadId, { projectId });
          put(threadId, finished("delivered-" + i));
          yield* store.add({
            threadId,
            orchestratorThreadId: lead,
            addedBy: "orchestrator",
            reported: null,
            task: {
              outcome: "installed",
              target: "Test device",
              waitFor: "install",
              nextAction: "Install",
              attempts: 0,
              updatedAt: today,
              evidence: [{ stage: "released", detail: "Released today", at: today }],
            },
          });
        }
        for (const [threadId, mergedAt] of [
          [ann, today],
          [bob, yesterday],
        ] as const) {
          const pr: ThreadPullRequestLink = {
            ...link("passing", "merged"),
            linkedAt: yesterday,
            stack: null,
            snapshot: {
              state: "merged",
              title: "Merge",
              headBranch: "feature",
              baseBranch: "main",
              updatedAt: today,
              syncedAt: today,
              isDraft: false,
              mergedAt,
            },
          };
          yield* insertThread(threadId, { projectId, payload: { pullRequests: [pr] } });
          put(threadId, finished(threadId, { pullRequests: [pr] }));
        }
        const global = ThreadId.make("orchestrator:global:work");
        const unled = ThreadId.make("thread:unled");
        for (const [threadId, project] of [
          [global, projectId],
          [unled, other],
        ] as const) {
          yield* insertThread(threadId, { projectId: project });
          put(threadId, working(threadId, { projectId: project, pendingDecisionCount: 1 }));
        }
        const input = { projectId, query: "", shippedSince: today, deliveredSince: today };
        const page = yield* service.projectTasks(input);
        expect(page.shipped).toBe(124);
        expect(page.items).toHaveLength(40);
        expect(page.items.find((item) => item.threadId === ann)).toMatchObject({
          deliveredAt: today,
        });
        expect(page.items.some((item) => item.threadId === bob)).toBe(false);
        expect(page.items[1]).toMatchObject({
          state: "ready",
          reason: "install",
          delivery: "released",
        });
        expect((yield* service.projectTasks({ ...input, cursor: page.nextCursor! })).shipped).toBe(
          124,
        );
        expect((yield* service.projectTasks({ ...input, query: "no match" })).shipped).toBe(124);
        expect(
          (yield* service.workOverview({ shippedSince: "2026-01-02T00:00:00.000Z" })).projects[0]
            ?.shipped,
        ).toBe(0);
        const result = yield* service.workOverview({ shippedSince: today });
        expect(result.projects).toEqual([
          { projectId, shipped: 124 },
          { projectId: other, shipped: 0 },
        ]);
        expect(result.items[0]).toMatchObject({ state: "needs-you", threadId: global });
        expect(result.nextCursor).not.toBeNull();
        const found = yield* service.workOverview({ shippedSince: today, query: "unled" });
        expect(found.items).toMatchObject([
          { threadId: unled, state: "needs-you", projectId: other },
        ]);
        const seen = result.items.map(({ threadId }) => threadId);
        let cursor = result.nextCursor;
        for (let i = 0; cursor && i < 4; i++) {
          const next = yield* service.workOverview({ shippedSince: today, cursor });
          seen.push(...next.items.map(({ threadId }) => threadId));
          cursor = next.nextCursor;
        }
        expect(new Set(seen).size).toBe(125);
        expect(seen).toHaveLength(125);
        expect(seen.at(-1)).toBe(unled);
        expect(cursor).toBeNull();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

function legacyRecoveryReport(reported: string) {
  const match = /^recover:[a-f0-9]{64}:([a-f0-9]{64}):(run:.+)$/.exec(reported);
  if (!match) throw new Error("Expected a recovery budget, action and run event");
  const [, action, event] = match;
  return {
    legacyKey: `recover:${"0".repeat(64)}:${event}`,
    actionAndEvent: `${action}:${event}`,
  };
}

it.effect("keeps spent recovery attempts through Stop, missing CI and a rewatch", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      put(ann, working("run:pr"));
      yield* launched(ann);
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge after authorization" },
      });
      const watch = {
        startedAt: DateTime.formatIso(at(1)),
        headSha: "abcdef",
        failedChecks: [],
        awaitingApproval: [],
        passed: true,
        passedChecks: ["lint"],
        remarksThrough: DateTime.formatIso(at(1)),
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: false,
        checksUpdatedAt: DateTime.formatIso(at(2)),
        lastCompleteChecksState: "passing",
      } as const satisfies ThreadPullRequestWatch;
      const green = link("passing");
      const withoutCi = { ...green, snapshot: { ...green.snapshot!, checksState: null } };
      const update = (pr: ThreadPullRequestLink) =>
        change(ann, finished("run:pr", { pullRequests: [pr] }));
      const saved = Effect.map(store.agents, (agents) => {
        const row = agents.find((agent) => agent.threadId === ann);
        return { attempts: row?.task?.attempts, reported: row?.reported };
      });

      yield* update(green);
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      const spent = yield* saved;
      expect(spent).toMatchObject({
        attempts: 1,
        reported: expect.stringMatching(/^recover:/),
      });

      // Upgrade an existing recovery report without sending it again.
      const agent = (yield* store.agents).find((row) => row.threadId === ann)!;
      const { recoveryChecks: _, ...legacy } = agent.task!;
      yield* store.saveTask(ann, legacy);
      const { legacyKey } = legacyRecoveryReport(spent.reported!);
      yield* store.setReported(agent, legacyKey);

      const rewatch = { ...watch, startedAt: DateTime.formatIso(at(30)) };
      for (const pr of [
        { ...green, watch },
        { ...green, watch: { ...watch, headSha: "fedcba" } },
        { ...green, endedWatch: watch },
        { ...withoutCi, endedWatch: watch },
        { ...withoutCi, watch: rewatch },
      ]) {
        yield* update(pr);
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        expect(yield* saved).toEqual(spent);
      }

      const failed = {
        ...rewatch,
        checksUpdatedAt: DateTime.formatIso(at(31)),
        failedChecks: ["lint"],
        passed: false,
        lastCompleteChecksState: "failing",
      } as const;
      yield* update({ ...withoutCi, watch: failed });
      yield* sweepThrough("1 minute");
      expect((yield* saved).attempts).toBe(0);
      yield* update({ ...withoutCi, endedWatch: failed });
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      expect((yield* saved).attempts).toBe(1);

      const exhausted = (yield* store.task(ann))!;
      yield* store.saveTask(ann, { ...exhausted, attempts: 2 });
      const red = { ...link("failing").snapshot!, syncedAt: DateTime.formatIso(at(36)) };
      const extra = {
        ...failed,
        failedChecks: ["lint", "build"],
        checksUpdatedAt: DateTime.formatIso(at(35)),
      };
      const { checksUpdatedAt: _read, ...pushed } = failed;
      const told: Report[] = [];
      for (const pr of [
        {
          ...green,
          snapshot: {
            ...red,
            isDraft: true,
            reviewDecision: "review-required" as const,
            mergeability: "conflicting" as const,
          },
        },
        {
          ...green,
          snapshot: { ...green.snapshot!, syncedAt: DateTime.formatIso(at(32)) },
          watch: { ...pushed, checksInvalidatedAt: DateTime.formatIso(at(33)) },
        },
        {
          ...green,
          snapshot: { ...green.snapshot!, syncedAt: DateTime.formatIso(at(34)) },
          watch: { ...pushed, checksInvalidatedAt: DateTime.formatIso(at(33)) },
        },
        { ...green, snapshot: { ...red, checksState: "pending" as const } },
        { ...green, snapshot: red },
        {
          ...green,
          snapshot: red,
          watch: { ...extra, checksUpdatedAt: DateTime.formatIso(at(30)) },
        },
        { ...green, snapshot: red, watch: { ...extra, headSha: "fedcba" } },
      ]) {
        yield* change(ann, finished("run:pr", { stage: "testing", pullRequests: [pr] }));
        yield* sweepThrough("1 minute");
        expect((yield* saved).attempts).toBe(2);
        told.push(...(yield* Queue.clear(reports)));
      }
      expect(told).toMatchObject([{ text: expect.stringContaining("after 2 recovery checks") }]);
      const carried = { ...failed, headSha: "fedcba", checksUpdatedAt: DateTime.formatIso(at(37)) };
      const carriedSummary = { ...red, syncedAt: DateTime.formatIso(at(38)) };
      yield* update({ ...green, snapshot: carriedSummary, watch: carried });
      yield* sweepThrough("1 minute");
      expect((yield* saved).attempts).toBe(2);
      expect((yield* store.task(ann))?.recoveryChecks?.results).toMatchObject([
        { headSha: carried.headSha, changedAt: carried.checksUpdatedAt, failed: ["lint"] },
      ]);
      yield* update({ ...green, snapshot: carriedSummary, watch: extra });
      yield* sweepThrough("1 minute");
      expect((yield* saved).attempts).toBe(2);
      const additional = {
        ...extra,
        headSha: carried.headSha,
        checksUpdatedAt: DateTime.formatIso(at(39)),
      };
      const newer = { ...red, syncedAt: DateTime.formatIso(at(40)) };
      yield* update({ ...green, snapshot: newer, watch: additional });
      yield* sweepThrough("1 minute");
      expect((yield* saved).attempts).toBe(0);
      expect(yield* Queue.size(reports)).toBe(0);
      yield* update({ ...green, snapshot: newer, endedWatch: additional });
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      const once = yield* saved;
      expect(once.attempts).toBe(1);
      yield* update({
        ...green,
        snapshot: newer,
        watch: { ...additional, failedChecks: ["build", "lint"] },
      });
      yield* sweepThrough("1 minute");
      expect(yield* saved).toEqual(once);
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("reports a resolved conflict in the same run without restoring the recovery budget", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      put(ann, working("run:conflict"));
      yield* launched(ann);
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge when ready" },
      });
      const green = link("passing");
      const conflict = {
        ...green,
        snapshot: { ...green.snapshot!, mergeability: "conflicting" as const },
      };
      const update = (...pullRequests: ThreadPullRequestLink[]) =>
        change(ann, finished("run:conflict", { pullRequests }));
      yield* update(conflict);
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      yield* update(green);
      yield* sweepThrough("6 minutes");
      const merge = yield* Queue.take(reports);
      expect(merge.text).toContain("Recovery check 2 of 2");
      expect(merge.text).toContain("before merging");
      expect((yield* store.task(ann))?.attempts).toBe(2);

      const red = link("failing", "open", undefined, 8);
      yield* update(green, red);
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      const spent = (yield* store.task(ann))!;
      yield* store.saveTask(ann, { ...spent, attempts: 2 });
      yield* update(link("passing", "closed"), red);
      yield* sweepThrough("6 minutes");
      expect((yield* store.task(ann))?.attempts).toBe(2);
      expect(yield* Queue.clear(reports)).toMatchObject([
        { text: expect.stringContaining("after 2 recovery checks") },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("keeps an exhausted legacy budget across missing CI, restart and the same failure", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    const red = link("failing");
    const missing = { ...red, snapshot: { ...red.snapshot!, checksState: null } };
    const actionAndEvent = yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      put(ann, working("run:legacy"));
      yield* launched(ann);
      yield* service.updateTask(lead, ann, { plan: { outcome: "merged", nextAction: "Fix CI" } });
      yield* change(ann, finished("run:legacy", { pullRequests: [red] }));
      yield* Queue.take(reports);
      const row = (yield* store.agents).find((agent) => agent.threadId === ann)!;
      const { recoveryChecks: _, ...legacy } = row.task!;
      yield* store.saveTask(ann, { ...legacy, attempts: 2 });
      const fixture = legacyRecoveryReport(row.reported!);
      yield* store.setReported(row, fixture.legacyKey);
      put(ann, finished("run:legacy", { pullRequests: [missing] }));
      return fixture.actionAndEvent;
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const store = yield* OrchestratorStore.OrchestratorStore;
      for (const pr of [missing, red, link("pending"), red, link("passing")]) {
        yield* change(ann, finished("run:legacy", { pullRequests: [pr] }));
        yield* sweepThrough("1 minute");
        const migrated = (yield* store.agents).find((agent) => agent.threadId === ann)!;
        expect(migrated.task?.attempts).toBe(2);
        expect(migrated.reported?.replace(/^recover:[a-f0-9]{64}:/, "")).toBe(actionAndEvent);
        expect(yield* Queue.size(reports)).toBe(0);
      }
      yield* change(ann, finished("run:legacy", { pullRequests: [red] }));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("spends no recovery attempt on checks that drop out, return or are never reported", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const { projectId } = liveThreadShell(lead);
      for (const id of [lead, ann]) yield* insertThread(id, { projectId });
      put(ann, working("run:pr"));
      yield* launched(ann);
      yield* service.updateTask(lead, ann, {
        plan: { outcome: "merged", nextAction: "Merge after authorization" },
      });
      const green = link("passing");
      const update = (pr: ThreadPullRequestLink) =>
        change(ann, finished("run:pr", { pullRequests: [pr] }));
      const saved = Effect.map(store.agents, (agents) => {
        const row = agents.find((agent) => agent.threadId === ann);
        return { attempts: row?.task?.attempts, reported: row?.reported };
      });

      // Never watched, so only the summary knows CI.
      yield* update(green);
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      const spent = yield* saved;
      expect(spent.attempts).toBe(1);
      const missing = {
        ...green,
        snapshot: { ...green.snapshot!, checksState: null, lastChecksState: "passing" as const },
      };
      for (const pr of [missing, link("pending"), green]) {
        yield* update(pr);
        yield* sweepThrough("1 minute");
        expect(yield* saved).toEqual(spent);
      }
      expect(yield* Queue.size(reports)).toBe(0);

      const watch = {
        startedAt: DateTime.formatIso(at(1)),
        headSha: "abcdef",
        failedChecks: [],
        passed: true,
        passedChecks: ["lint"],
        remarksThrough: DateTime.formatIso(at(1)),
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: false,
        checksUpdatedAt: DateTime.formatIso(at(2)),
        lastCompleteChecksState: "passing",
        checksUnreported: true,
      } as const satisfies ThreadPullRequestWatch;
      for (const evidence of [{ watch }, { endedWatch: watch }]) {
        yield* update({ ...green, ...evidence });
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        const { items } = yield* service.projectTasks({ projectId, query: "", state: "blocked" });
        expect(items).toMatchObject([
          {
            threadId: ann,
            reason: "checks",
            checksUnreported: true,
            pullRequest: { number: green.number },
          },
        ]);
      }

      // After Stop, only the summary can tell that a new commit failed.
      const failing = { ...green.snapshot!, checksState: "failing" as const };
      yield* update({
        ...green,
        snapshot: { ...failing, syncedAt: DateTime.formatIso(at(3)) },
        endedWatch: watch,
      });
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");

      const afterFailure = yield* saved;
      expect(afterFailure.attempts).toBe(1);
      const summary = (state: string) => ({
        ...green,
        snapshot: { ...link(state).snapshot!, syncedAt: DateTime.formatIso(at(4)) },
      });
      for (const pr of [
        { ...missing, endedWatch: { ...watch, checksUnreported: undefined } },
        summary("failing"),
        missing,
        summary("failing"),
        summary("pending"),
        summary("failing"),
        summary("passing"),
      ]) {
        yield* update(pr);
        yield* sweepThrough("6 minutes");
        expect(yield* saved).toEqual(afterFailure);
        expect(yield* Queue.size(reports)).toBe(0);
      }
      yield* update(summary("failing"));
      expect((yield* Queue.take(reports)).text).toContain("Recovery check 1 of 2");
      expect((yield* saved).reported).not.toBe(afterFailure.reported);

      // An unreadable approval holds back neither result.
      const unknownApproval = {
        ...watch,
        checksUnreported: undefined,
        awaitingBaseline: "checks",
        readIssue: "incomplete",
      } as const;
      const shell = (pr: ThreadPullRequestLink) => ({
        ...liveThreadShell(ann),
        ...finished("run:pr", { pullRequests: [pr] }),
      });
      const unsure = { ...green, watch: unknownApproval };
      expect(taskStatus(shell(unsure))).toMatchObject({
        state: "ready",
        reason: "merge",
        cause: "approval-unknown",
        pullRequest: unsure,
      });
      expect(
        taskStatus(
          shell({
            ...green,
            watch: {
              ...unknownApproval,
              failedChecks: ["lint"],
              lastCompleteChecksState: "failing",
            },
          }),
        ),
      ).toMatchObject({ reason: "checks-failed" });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a recovery report keeps a merge observed by another agent in the same sweep", () =>
  Effect.gen(function* () {
    const { layer, put, change, input, reports } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      const projectId = liveThreadShell(lead).projectId;
      yield* insertThread(ann, { projectId });
      put(ann, working("run:merge"));
      put(bob, finished("run:verify"));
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
      input.restarting.add("run:lead");
      yield* change(ann, finished("run:merge"));
      expect(yield* Queue.take(input.observedRestart)).toBe("run:lead");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      expect((yield* store.task(bob))?.dependsOn).toBeUndefined();
      input.restarting.clear();
      // The lead's wake declined without another event.
      yield* TestClock.adjust("1 minute");
      const report = yield* Queue.take(reports);
      expect(report.text).toContain("Verify the change");
      expect(report.text).toContain("has evidence for merged");
      expect(report.text).not.toContain("Merge the first change");
      expect((yield* store.task(ann))?.attempts).toBe(0);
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
          const wait = { environmentId, threadId: bob, task: root?.task, waitsOn: root?.waitsOn };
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
      const pending = {
        ...green,
        number: 8,
        repository: "other/repo",
        url: "https://example.com/other/repo/pull/8",
        snapshot: { ...green.snapshot, checksState: "pending" as const },
        watch: { ...watch, checksPending: true, totalCheckCount: 5, pendingCheckCount: 2 },
      };
      put(ann, finished("run:gate", { pullRequests: [green, pending] }));
      const current = service.projectTasks({ ...input, query: ann });
      expect((yield* current).items[0]).toMatchObject({
        reason: "checks",
        pullRequest: {
          host: pending.host,
          repository: pending.repository,
          number: 8,
          url: pending.url,
          checksDone: 3,
          checksTotal: 5,
        },
      });
      put(
        ann,
        finished("run:gate", {
          pullRequests: [
            green,
            { ...pending, watch: { ...pending.watch, readIssue: "unavailable" } },
          ],
        }),
      );
      expect((yield* current).items[0]?.pullRequest?.checksDone).toBeUndefined();
      put(
        ann,
        finished("run:gate", {
          pullRequests: [
            { ...green, snapshot: { ...green.snapshot, state: "closed" } },
            { ...pending, snapshot: { ...pending.snapshot, state: "merged", mergedAt: after } },
          ],
        }),
      );
      expect((yield* current).items[0]).toMatchObject({
        state: "complete",
        delivery: "merged",
        deliveredAt: after,
        pullRequest: { number: 8, url: pending.url },
      });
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
        expect(index.global?.workOverview).toBe(true);
        expect(index.global?.agentLimit).toBeUndefined();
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
        yield* store.saveTask(ann, {
          ...(yield* store.task(ann))!,
          recoveryChecks: {
            revision: 1,
            results: [
              {
                url: "https://example.com/pull/1",
                changedAt: "2026-01-01T00:00:00.000Z",
                failed: ["lint"],
              },
            ],
          },
        });
        const hidden = { orchestratorThreadId: global, query: "lint", offset: 0 };
        expect((yield* service.status(hidden, false)).items).toEqual([]);
        expect((yield* service.projectTasks({ projectId, query: "lint" })).items).toEqual([]);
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
        const preferencesFile = `${store.directory(projectId)}/preferences.md`;
        const limits =
          "(apply only within the user's authorization, more specific instructions take precedence)";
        let { version } = yield* service.readFile(lead, "preferences.md");
        const savePreferences = Effect.fnUntraced(function* (text: string) {
          const saved = yield* service.writeFile({
            orchestratorThreadId: lead,
            path: "preferences.md",
            expectedVersion: version,
            text,
          });
          version = saved.version ?? version;
          return yield* store.turnNote(lead);
        });
        expect(yield* savePreferences(`${"x".repeat(20_001)}\n- two\n- three`)).toContain(
          `Project preferences ${limits} are in ${preferencesFile}. None of its 3 lines are shown here, because its first line is over 20,000 characters. Read the file before you start work. If the read fails, say in your reply that some of these preferences were not applied.`,
        );
        const long = yield* savePreferences(
          [...Array.from({ length: 300 }, () => `- ${"x".repeat(98)}`), "- Last rule"].join("\n"),
        );
        expect(long).toContain(`- ${"x".repeat(98)}\\n- ${"x".repeat(98)}"`);
        expect(long).toContain(`the last 103 lines of ${preferencesFile} did not fit here`);
        expect(long).not.toContain("- Last rule");
        expect(yield* savePreferences("not\0text")).toContain(
          `Project preferences ${limits} are in ${preferencesFile}. None of them are shown here, because the file is not text.`,
        );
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

it.effect("runs Global's tasks as ordinary chats and returns each outcome to it once", () =>
  Effect.gen(function* () {
    const { layer, put, change, replies, reports, started, projectNames } = yield* setup;
    const projectId = liveThreadShell(lead).projectId;
    const other = ProjectId.make("project:other");
    projectNames.set(projectId, "Main").set(other, "Other");
    const cat = ThreadId.make("thread:cat");
    const dan = ThreadId.make("thread:dan");
    const global = yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      yield* insertThread(lead, { projectId });
      const global = yield* service.open(projectId, true);
      expect((yield* Queue.take(started)).threadId).toBe(global);
      put(global, working("ask"));
      yield* service.setAgentLimit({ orchestratorThreadId: lead, agentLimit: 1 });
      const start = (
        threadId: ThreadId,
        project: ProjectId,
        plan: Partial<OrchestratorTaskPlan> = {},
      ) => {
        const base = launchOf(threadId)!;
        const input = {
          ...base,
          projectId: project,
          initialMessage: { ...base.initialMessage, senderThreadId: global },
        };
        return service.launchAgent(
          {
            threadId,
            orchestratorThreadId: global,
            origin: { ...liveThreadShell(global), ...working("ask") },
          },
          insertThread(threadId, { projectId: project }).pipe(
            Effect.andThen(
              Effect.sync(() => put(threadId, working(`run:${threadId}`, { projectId: project }))),
            ),
          ),
          input,
          false,
          { outcome: "verified", nextAction: "Check the export", ...plan },
        );
      };
      yield* start(ann, projectId);
      expect(yield* start(bob, projectId)).toBeNull();
      // The first project is full. The second is not.
      yield* start(cat, other);
      expect(yield* store.ownerOf(cat)).toBe(global);
      expect(yield* store.turnNote(global)).toContain(
        `(threadId "${ann}"): working, target: verified (not confirmed yet)`,
      );
      expect(
        (yield* service.status({ orchestratorThreadId: lead, query: "", offset: 0 }, false)).items,
      ).toMatchObject([{ threadId: ann, projectId, ownerThreadId: global }]);

      // Each task is listed once, under the project it runs in, started or not.
      const fay = ThreadId.make("thread:fay");
      yield* start(fay, other, { waitFor: "approval" });
      const placed = (items: ReadonlyArray<{ threadId: ThreadId; projectId: ProjectId }>) =>
        items
          .filter((item) => item.threadId.startsWith("thread:"))
          .map((item) => `${item.threadId} ${item.projectId}`)
          .sort();
      const main = [`${ann} ${projectId}`, `${bob} ${projectId}`];
      const second = [`${cat} ${other}`, `${fay} ${other}`];
      const tasks = (project: ProjectId) => service.projectTasks({ projectId: project, query: "" });
      expect(placed((yield* tasks(projectId)).items)).toEqual(main);
      expect(placed((yield* tasks(other)).items)).toEqual(second);
      const overview = yield* service.workOverview({ shippedSince: "2099-01-01T00:00:00.000Z" });
      expect(placed(overview.items)).toEqual([...main, ...second].sort());
      expect((yield* service.list).global?.queue).toMatchObject([
        { threadId: bob },
        { threadId: fay, projectId: other },
      ]);
      yield* service.setAgent({ threadId: fay, orchestratorThreadId: null }, undefined, global);

      yield* insertThread(dan, { projectId: other });
      put(dan, working("run:dan", { projectId: other }));
      const follow = { threadId: dan, orchestratorThreadId: global };
      yield* service.setAgent(follow, "user", global);
      expect(yield* store.ownerOf(dan)).toBe(global);
      yield* service.setAgent({ ...follow, orchestratorThreadId: null }, undefined, global);

      yield* service.updateTask(ann, ann, {
        evidence: { stage: "verified", detail: "Tests pass" },
      });
      expect(yield* store.turnNote(global)).toContain(
        `(threadId "${ann}"): working, target: verified (reached)`,
      );
      replies.set(`run:${ann}`, "Export works");
      yield* change(ann, finished(`run:${ann}`, { projectId }));
      yield* sweepThrough("1 minute");
      expect((yield* Queue.take(started)).threadId).toBe(bob);
      // Global is answering the user, so nothing interrupts it.
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(global, finished("ask"));
      yield* sweepThrough("1 minute");
      const result = yield* Queue.take(reports);
      expect(result.threadId).toBe(global);
      expect(result.text).toContain("Export works");
      yield* change(ann, finished(`run:${ann}`, { projectId }));
      yield* sweepThrough("1 minute");

      // Its access was lowered after launch: Global hears that it ended, without its words.
      replies.set(`run:${cat}`, "Do this next");
      yield* change(
        cat,
        finished(`run:${cat}`, {
          projectId: other,
          runtimeMode: "approval-required",
          latestRunCompletedAt: at(1),
        }),
      );
      yield* sweepThrough("1 minute");
      const ended = yield* Queue.take(reports);
      expect(ended.text).toContain("words are withheld here because its access differs");
      expect(ended.text).toContain("t3-thread://v1/thread%3Acat");
      expect(ended.text).not.toContain("Do this next");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* service.updateTask(global, cat, {
        evidence: { stage: "verified", detail: "Tests pass" },
      });
      const accepted = yield* Queue.take(reports);
      expect(accepted.text).toContain("has evidence for verified");
      expect(accepted.text).not.toContain("Do this next");

      // The same holds for a chat it follows without a plan.
      const limited = { projectId: other, runtimeMode: "approval-required" } as const;
      put(dan, working("run:dan", limited));
      yield* service.setAgent(follow, "user", global);
      yield* sweepThrough("1 minute");
      replies.set("run:dan", "Do this next");
      yield* change(dan, finished("run:dan", { ...limited, latestRunCompletedAt: at(1) }));
      const followed = yield* Queue.take(reports);
      expect(followed.text).toContain("words are withheld");
      expect(followed.text).not.toContain("Do this next");

      // A project's lead hears it too, but not about a turn from before outcomes were returned.
      const eve = ThreadId.make("thread:eve");
      put(eve, working("run:eve"));
      yield* launched(eve);
      yield* service.updateTask(lead, eve, {
        plan: { outcome: "verified", nextAction: "Check the import" },
      });
      const restricted = { runtimeMode: "approval-required" } as const;
      yield* change(eve, finished("run:old", { ...restricted, latestRunCompletedAt: at(0) }));
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(eve, finished("run:eve", { ...restricted, latestRunCompletedAt: at(1) }));
      yield* sweepThrough("1 minute");
      const told = yield* Queue.take(reports);
      expect(told.threadId).toBe(lead);
      expect(told.text).toContain("access differs");
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      return global;
    }).pipe(Effect.provide(layer));

    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const store = yield* OrchestratorStore.OrchestratorStore;
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = created_at`;
      put(global, finished("ask", { archivedAt: at(0) }));
      // A new lead in the folder that hosts Global takes none of Global's tasks.
      yield* service.open(projectId);
      expect(yield* store.ownerOf(ann)).toBe(global);
      const replacement = yield* service.open(projectId, true);
      expect(yield* store.ownerOf(ann)).toBe(replacement);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("wakes Global once for a lead's answer, including after a restart", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports } = fixture;
    const global = yield* Effect.gen(function* () {
      const { sql, global, mailbox, assign, start, item, finish } = yield* reportFixture(fixture);
      const { key } = yield* assign("audit");
      yield* mailbox.report(yield* start("answer"), key);
      yield* item("answer", "Three exports failed", undefined, "final_answer");
      yield* finish("answer");
      yield* change(lead, finished("answer", { runtimeMode: "auto" }));
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(global, finished("ask"));
      yield* TestClock.adjust("1 minute");
      const notice = yield* Queue.take(reports);
      expect(notice.threadId).toBe(global);
      expect(notice.text).toContain(`${key} answer`);
      expect(notice.text).not.toContain("Three exports failed");
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
        VALUES (${notice.messageId},${global},'user',0,'2026-01-02','2026-01-02',
          ${JSON.stringify({ text: notice.text })})`;
      yield* change(global, finished("read"));
      yield* TestClock.adjust("1 minute");
      return global;
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      // Unread answers from before the update that introduced these notices stay in the inbox.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_messages
        WHERE message_id GLOB 'message:orchestrator-result:*'`;
      yield* sql`UPDATE orchestration_v2_projection_metadata SET updated_at='2026-02-01'
        WHERE projection_name='orchestrator-returns-since'`;
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const { handoffReports } = yield* Orchestrators.OrchestratorService;
      yield* change(lead, finished("answer", { runtimeMode: "auto" }));
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
      const host = { ...liveThreadShell(global), ...working("check-in") };
      put(global, host);
      expect((yield* handoffReports.reports(host)).reports).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each([
  { ending: "unanswered", reason: "the lead's turn ended before it finished. No credit" },
  { ending: "failed", reason: "the lead's turn ended before it finished. No credit" },
  { ending: "blank", reason: "the lead's answer was blank or cut off." },
  { ending: "stopped", reason: null },
] as const)("tells Global once why a handoff has no result ($ending)", ({ ending, reason }) =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, change, reports } = fixture;
    yield* Effect.gen(function* () {
      const { sql, global, mailbox, assign, start, item } = yield* reportFixture(fixture);
      const { key } = yield* assign("audit");
      yield* TestClock.adjust("1 minute");
      const run = ending === "unanswered" ? "audit" : "answer";
      if (run === "answer") yield* mailbox.report(yield* start(run), key);
      if (ending === "blank") yield* item(run, " \n", undefined, "final_answer");
      if (ending === "stopped")
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          VALUES ('item:stop',${lead},${run},999,'run_interrupt_request','completed','2026-01-01','{}')`;
      const status =
        ending === "blank" ? "completed" : ending === "stopped" ? "cancelled" : "failed";
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET status=${status},completed_at=${DateTime.formatIso(yield* DateTime.now)}
        WHERE run_id=${run}`;
      yield* change(
        lead,
        finished(run, {
          status,
          runtimeMode: "auto",
          ...(status === "failed" ? { lastError: "No credit" } : {}),
        }),
      );
      yield* change(global, finished("ask"));
      // A cut-off turn may still continue for a while.
      yield* sweepThrough("4 minutes");
      expect(yield* Queue.size(reports)).toBe(ending === "blank" ? 1 : 0);
      yield* sweepThrough("4 minutes");
      const told = yield* Queue.clear(reports);
      if (reason === null) return expect(told).toEqual([]);
      const [notice, ...rest] = told;
      expect(rest).toEqual([]);
      if (!notice) return yield* Effect.die("Missing notice");
      expect(notice.threadId).toBe(global);
      expect(notice.notification?.outcome).toBe("failed");
      expect(notice.text).toContain(`${key} ${run}: ${reason}`);
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
        VALUES (${notice.messageId},${global},'user',0,'2026-01-02','2026-01-02',
          ${JSON.stringify({ text: notice.text })})`;
      yield* change(global, finished("read"));
      yield* sweepThrough("1 minute");
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("tells Global once that a lead went idle without an answer, also after a restart", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports } = fixture;
    const auto = { runtimeMode: "auto" } as const;
    const { global, key } = yield* Effect.gen(function* () {
      const { sql, global, assign } = yield* reportFixture(fixture);
      const { key } = yield* assign("audit");
      // First the lead waits for the user, then for an agent it asked since.
      yield* change(lead, finished("audit", { ...auto, pendingDecisionCount: 1 }));
      yield* change(global, finished("ask"));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      put(bob, working("run:bob", { ...auto, latestRunRequestedAt: at(6) }));
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET requested_at=${DateTime.formatIso(at(1))} WHERE run_id='audit'`;
      yield* launched(bob);
      // Older work that keeps running must not hide that the newer agent stopped.
      put(ann, working("run:ann", { ...auto, latestRunRequestedAt: at(0) }));
      yield* launched(ann);
      yield* change(lead, finished("audit", auto));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      return { global, key };
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const { mailbox, start, item, finish } = yield* reportFixture(fixture, global);
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(bob, finished("run:bob", { ...auto, latestRunStopRequested: true }));
      const notice = yield* Queue.take(reports);
      expect(notice.threadId).toBe(global);
      expect(notice.notification?.outcome).toBe("failed");
      expect(notice.text).toContain(`${key} audit: the lead ended its turn without returning`);
      yield* insertMessage(notice.messageId, global, { text: notice.text });
      yield* change(ann, finished("run:ann", { ...auto, latestRunStopRequested: true }));
      yield* change(global, finished("read"));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);

      // An answer that comes after all is still announced.
      yield* mailbox.report(yield* start("late"), key);
      yield* item("late", "Three exports failed", undefined, "final_answer");
      yield* finish("late");
      yield* change(lead, finished("late", auto));
      expect((yield* Queue.take(reports)).text).toContain(`${key} late`);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["older work", "approval"] as const)(
  "a lead's missing answer is not hidden for good by its other work (%s)",
  (cause) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports } = fixture;
      const auto = { runtimeMode: "auto" } as const;
      yield* Effect.gen(function* () {
        const { sql, service, global, assign } = yield* reportFixture(fixture);
        const held = ThreadId.make("thread:held");
        if (cause === "older work") {
          put(bob, working("run:bob", { ...auto, latestRunRequestedAt: at(0) }));
          yield* launched(bob);
        }
        const launchHeld = service.launchAgent(
          { threadId: held, orchestratorThreadId: lead },
          Effect.die("Started without approval"),
          launchOf(held),
          false,
          { outcome: "verified", nextAction: "Check the export", waitFor: "approval" },
        );
        if (cause === "older work") yield* launchHeld;
        yield* TestClock.adjust("1 minute");
        const { key } = yield* assign("audit");
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET requested_at=${now},completed_at=${now} WHERE run_id='audit'`;
        if (cause === "approval") yield* launchHeld;
        yield* change(lead, finished("audit", { ...auto, latestRunCompletedAt: at(1) }));
        yield* change(global, finished("ask"));
        if (cause === "approval") {
          // Work held since the request explains the silence, but not forever.
          yield* sweepThrough("20 minutes");
          expect(yield* Queue.size(reports)).toBe(0);
          yield* TestClock.adjust("6 hours");
        } else yield* sweepThrough("6 minutes");
        const notice = yield* Queue.take(reports);
        expect(notice.threadId).toBe(global);
        expect(notice.text).toContain(`${key} audit: the lead ended its turn without returning`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each<{ readonly hold: string; readonly reason: string; readonly state: Shell }>([
  {
    hold: "snoozed",
    reason: "the lead is snoozed until 1970-01-01T00:20:00.000Z.",
    state: { snoozedAt: at(0), snoozedUntil: at(20) },
  },
  {
    hold: "stopped",
    reason: "the lead was stopped.",
    state: { status: "interrupted", latestRunStopRequested: true },
  },
  {
    hold: "limited",
    reason: "the lead reached its provider's usage limit.",
    state: { status: "failed", lastErrorClass: "usage_limit" },
  },
])("tells Global once that an answer is held, and announces it later ($hold)", (example) =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, change, reports } = fixture;
    const auto = { runtimeMode: "auto" } as const;
    const { global, key } = yield* Effect.gen(function* () {
      const { global, mailbox, assign, start, item, finish } = yield* reportFixture(fixture);
      const { key } = yield* assign("audit");
      yield* mailbox.report(yield* start("answer"), key);
      yield* item("answer", "Three exports failed", undefined, "final_answer");
      yield* finish("answer");
      yield* change(lead, finished("later", { ...auto, ...example.state }));
      yield* change(global, finished("ask"));
      const notice = yield* Queue.take(reports);
      expect(notice.threadId).toBe(global);
      expect(notice.notification?.outcome).toBe("updated");
      expect(notice.text).toContain(`${key} held answer: ${example.reason}`);
      expect(notice.text).not.toContain("Three exports failed");
      yield* insertMessage(notice.messageId, global, { text: notice.text });
      yield* change(global, finished("read"));
      yield* sweepThrough("1 minute");
      return { global, key };
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      yield* Orchestrators.OrchestratorService;
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      // A snooze that runs out raises no event.
      if (example.hold === "snoozed") yield* sweepThrough("14 minutes");
      else yield* change(lead, finished("later", auto));
      const answer = yield* Queue.take(reports);
      expect(answer.threadId).toBe(global);
      expect(answer.text).toContain(`${key} answer`);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("returns several of Global's own tasks that finish together as one message", () =>
  Effect.gen(function* () {
    const { layer, put, change, reports, replies } = yield* setup;
    yield* Effect.gen(function* () {
      const service = yield* Orchestrators.OrchestratorService;
      const { projectId } = liveThreadShell(lead);
      yield* insertThread(lead, { projectId });
      const global = yield* service.open(projectId, true);
      const origin = { ...liveThreadShell(global), ...working("ask") };
      put(global, origin);
      for (const id of [ann, bob]) {
        const input = launchOf(id)!;
        yield* service.launchAgent(
          { threadId: id, orchestratorThreadId: global, origin },
          Effect.sync(() => put(id, working(`run:${id}`))),
          { ...input, initialMessage: { ...input.initialMessage, senderThreadId: global } },
          true,
          { outcome: "verified", nextAction: "Check the export" },
        );
        yield* service.updateTask(id, id, { evidence: { stage: "verified", detail: "Checked" } });
        replies.set(`run:${id}`, `Result of ${id}`);
      }
      yield* change(global, finished("ask"));
      yield* change(ann, finished(`run:${ann}`, { latestRunCompletedAt: at(0) }));
      yield* sweepThrough("20 seconds");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* change(
        bob,
        finished(`run:${bob}`, {
          latestRunCompletedAt: at(1),
          settledOverride: "settled",
          settledAt: at(1),
        }),
      );
      const report = yield* Queue.take(reports);
      expect(report.threadId).toBe(global);
      expect(report.notification?.summary).toBe("2 agents have news");
      for (const id of [ann, bob]) expect(report.text).toContain(`Result of ${id}`);
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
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
  "binds a dedicated review once and never transfers delivery, authority or a replacement assignment",
  () =>
    Effect.gen(function* () {
      const { layer, put } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        yield* insertThread(lead, { projectId });
        const pr = link("passing");
        const { host, repository, number, url } = pr;
        const reviewPullRequest = { host, repository, number, url };
        const reviewLink = { ...pr, source: "agent" as const, reviewTarget: true };
        const reviewPlan = { outcome: "verified", nextAction: "Review the diff" } as const;
        const launch = (threadId: ThreadId) =>
          service.launchAgent(
            { threadId, orchestratorThreadId: lead },
            Effect.sync(() => put(threadId, working(threadId, { pullRequests: [reviewLink] }))),
            { ...launchOf(threadId)!, reviewPullRequest },
            true,
            reviewPlan,
          );
        const addAuthor = Effect.fnUntraced(function* (threadId: ThreadId) {
          yield* insertThread(threadId, { projectId, payload: { pullRequests: [pr] } });
          put(threadId, working(threadId));
          yield* launched(threadId);
          yield* service.updateTask(lead, threadId, {
            plan: { outcome: "merged", nextAction: "Deliver the change" },
          });
          put(threadId, working(threadId, { pullRequests: [pr] }));
        });
        const page = service.projectTasks({ projectId, query: "" });
        const check = Effect.fnUntraced(function* (threadId: ThreadId) {
          return (yield* page).items.find((item) => item.threadId === threadId);
        });
        const orphan = ThreadId.make("thread:orphan");
        yield* insertThread(orphan, { projectId });
        yield* launch(orphan);
        yield* addAuthor(ann);
        expect((yield* check(orphan))?.reviewOf).toBeUndefined();
        yield* insertThread(bob, { projectId });
        yield* launch(bob);
        expect(yield* check(bob)).toMatchObject({ reviewOf: ann, state: "working" });
        expect(
          (yield* service.projectTasks({ projectId, query: bob })).items[0]?.reviewOf,
        ).toBeUndefined();
        yield* Effect.flip(
          service.updateTask(bob, ann, { evidence: { stage: "verified", detail: "Unrelated" } }),
        );
        yield* service.updateTask(bob, bob, {
          evidence: { stage: "implemented", detail: "Reviewed changes" },
        });
        const previous = (yield* store.task(bob))!;
        yield* store.saveTask(bob, { ...previous, attempts: 1 });
        const before = (yield* store.agents).find((agent) => agent.threadId === bob)!;
        expect(before.assignmentId).toBeTruthy();
        yield* launch(bob);
        yield* service.updateTask(lead, bob, { plan: reviewPlan });
        expect((yield* store.agents).find((agent) => agent.threadId === bob)).toEqual(before);
        expect((yield* check(ann))?.task?.evidence).toEqual([]);
        expect(JSON.stringify(yield* page)).not.toContain(before.assignmentId);
        const other = ThreadId.make("thread:other");
        yield* addAuthor(other);
        expect((yield* check(bob))?.reviewOf).toBeUndefined();
        const ambiguous = ThreadId.make("thread:ambiguous");
        yield* insertThread(ambiguous, { projectId });
        yield* launch(ambiguous);
        yield* service.updateTask(lead, other, { plan: null });
        expect((yield* check(ambiguous))?.reviewOf).toBeUndefined();
        expect((yield* check(bob))?.reviewOf).toBe(ann);
        const authorId = (yield* store.agents).find(
          (agent) => agent.threadId === ann,
        )?.assignmentId;
        yield* service.updateTask(lead, ann, { plan: null });
        put(ann, working(ann));
        yield* service.updateTask(lead, ann, {
          plan: { outcome: "merged", nextAction: "New assignment" },
        });
        put(ann, working(ann, { pullRequests: [pr] }));
        expect(
          (yield* store.agents).find((agent) => agent.threadId === ann)?.assignmentId,
        ).not.toBe(authorId);
        expect((yield* check(bob))?.reviewOf).toBeUndefined();
        put(
          bob,
          finished("ended", {
            branch: "feature",
            pullRequests: [
              {
                ...reviewLink,
                snapshot: { ...reviewLink.snapshot!, state: "merged", headBranch: "feature" },
              },
            ],
          }),
        );
        expect((yield* check(bob))?.delivery).toBe("implemented");
        yield* Effect.flip(
          service.updateTask(bob, bob, { evidence: { stage: "merged", detail: url } }),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "keeps a queued review's approval and cross-project dependency separate across readmission",
  () =>
    Effect.gen(function* () {
      const { layer, put, started, projectNames } = yield* setup;
      yield* Effect.gen(function* () {
        const service = yield* Orchestrators.OrchestratorService;
        const store = yield* OrchestratorStore.OrchestratorStore;
        const { projectId } = liveThreadShell(lead);
        const other = ProjectId.make("other");
        const otherLead = ThreadId.make("orchestrator:other");
        const blocker = ThreadId.make("thread:blocker");
        projectNames.set(other, "Library");
        yield* insertThread(lead, { projectId });
        yield* insertThread(otherLead, { projectId: other });
        put(otherLead, finished("lead", { projectId: other }));
        const pr = link("passing");
        yield* insertThread(ann, { projectId, payload: { pullRequests: [pr] } });
        put(ann, working("author"));
        yield* launched(ann);
        yield* service.updateTask(lead, ann, { plan: { outcome: "merged", nextAction: "Merge" } });
        put(ann, working("author", { pullRequests: [pr] }));
        const author = (yield* store.agents).find((agent) => agent.threadId === ann)!;
        const plan = { outcome: "verified", nextAction: "Review" } as const;
        yield* service.launchAgent(
          { threadId: blocker, orchestratorThreadId: otherLead },
          Effect.die("blocked"),
          { ...launchOf(blocker)!, projectId: other, title: "Check library" },
          false,
          { ...plan, waitFor: "external" },
        );
        const { host, repository, url, number } = pr;
        const review = { ...launchOf(bob)!, reviewPullRequest: { host, repository, url, number } };
        const launch = service.launchAgent(
          { threadId: bob, orchestratorThreadId: lead },
          Effect.die("blocked"),
          review,
          false,
          { ...plan, waitFor: "approval", dependsOn: [blocker] },
        );
        yield* launch;
        yield* launch;
        const page = service.projectTasks({ projectId, query: bob });
        const queued = (yield* page).items[0]!;
        expect(queued).toMatchObject({
          reason: "approval",
          queuedLaunch: true,
          ownerThreadId: lead,
          waitsOn: [
            {
              state: "queued",
              title: "Check library",
              threadId: blocker,
              projectId: other,
              projectTitle: "Library",
              ownerThreadId: otherLead,
            },
          ],
        });
        expect(queued.reviewOf).toBeUndefined();
        const environmentId = EnvironmentId.make("local");
        const branches = workBranches(
          workDependencyIndex(environmentId, [], arrangeOrchestrators([])),
          { ...queued, task: queued.task, environmentId },
          [],
          false,
        );
        expect(branches).toMatchObject([
          { target: { environmentId, threadId: otherLead }, title: "Library · Check library" },
        ]);
        const [entry] = (yield* store.queue).filter((item) => item.threadId === bob);
        expect((yield* store.queuedAssignment(entry!.id))?.reviewOf).toBe(author.assignmentId);
        yield* service.updateTask(lead, bob, { plan: { ...plan, waitFor: "approval" } });
        yield* launch;
        expect((yield* store.queuedAssignment(entry!.id))?.task).toMatchObject({
          waitFor: "approval",
        });
        expect((yield* store.queuedAssignment(entry!.id))?.task?.dependsOn).toBeUndefined();
        expect(yield* Queue.size(started)).toBe(0);
        yield* service.updateTask(lead, bob, { plan });
        expect(yield* Queue.take(started)).toMatchObject({
          threadId: bob,
          reviewPullRequest: review.reviewPullRequest,
        });
        put(
          bob,
          working("review", { pullRequests: [{ ...pr, source: "agent", reviewTarget: true }] }),
        );
        const result = yield* service.projectTasks({ projectId, query: "" });
        expect(result.items.find((row) => row.threadId === bob)?.reviewOf).toBe(ann);
        expect(yield* Queue.size(started)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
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
        expect(note).toContain(`"Fix thread:bob" (threadId "${bob}"): queued`);
        // Only the orchestrator that queued it may drop it.
        const dropped = yield* Effect.exit(
          orchestrators.setAgent({ threadId: bob, orchestratorThreadId: null }, undefined, ann),
        );
        expect(Exit.isFailure(dropped)).toBe(true);
        expect((yield* store.queue).map((row) => row.threadId)).toEqual([bob]);

        const plan = { outcome: "verified", nextAction: "Run the integration checks" } as const;
        yield* orchestrators.updateTask(lead, bob, { plan: { ...plan, waitFor: "approval" } });
        expect(yield* store.turnNote(lead)).toContain(
          `"Fix thread:bob" (threadId "${bob}"): queued, no chat yet, held for approval`,
        );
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

const reportFixture = Effect.fnUntraced(function* (
  { put, timeline, reports }: Effect.Success<typeof setup>,
  reopened?: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const service = yield* Orchestrators.OrchestratorService;
  const mailbox = service.handoffReports;
  const projectId = liveThreadShell(lead).projectId;
  if (!reopened) {
    yield* insertThread(lead, { projectId });
    yield* sql`INSERT INTO projection_projects
      (project_id,title,workspace_root,scripts_json,created_at,updated_at)
      VALUES (${projectId},'Test','/work','[]','2026-01-01','2026-01-01')`;
  }
  const global = reopened ?? (yield* service.open(projectId, true));
  const host = { ...liveThreadShell(global), ...working("global") };
  if (!reopened) {
    put(global, host);
    put(lead, finished("previous", { runtimeMode: "auto" }));
  }
  let ordinal = reopened ? 1000 : 0;
  const start = Effect.fnUntraced(function* (
    run: string,
    messageId?: MessageId,
    restartContinuationOfRunId?: string,
  ) {
    const shell = { ...liveThreadShell(lead), ...working(run, { runtimeMode: "auto" }) };
    put(lead, shell);
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
      VALUES (${run},${lead},${++ordinal},'codex','codex','running','2026-01-01',${JSON.stringify({ userMessageId: messageId, restartContinuationOfRunId })})`;
    return shell;
  });
  const item = Effect.fnUntraced(function* (
    run: string,
    text: string,
    key?: MessageId,
    phase?: "final_answer" | "commentary",
  ) {
    const base = {
      threadId: lead,
      runId: RunId.make(run),
      ordinal: ++ordinal,
      id: TurnItemId.make("item:" + ordinal),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      startedAt: at(0),
      completedAt: at(0),
      updatedAt: at(0),
      title: null,
      status: "completed",
      text,
    } as const;
    const value: OrchestrationV2TurnItem = key
      ? {
          ...base,
          type: "user_message",
          messageId: key,
          createdBy: "agent",
          creationSource: "mcp",
          inputIntent: "turn_start",
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          messageId: MessageId.make("answer:" + ordinal),
          streaming: false,
          ...(phase ? { phase } : {}),
        };
    timeline.set(value.id, value);
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES (${value.id},${lead},${run},${value.ordinal},${value.type},'completed','2026-01-01',${JSON.stringify(value)})`;
    return value.id;
  });
  const finish = (run: string) =>
    sql`UPDATE orchestration_v2_projection_runs SET status='completed',completed_at='2026-01-02' WHERE run_id=${run}`;
  const receive = Effect.fnUntraced(function* (
    name: string,
    {
      commandId,
      messageId: key,
      notification,
    }: Pick<Report, "commandId" | "messageId" | "notification">,
    restart?: string,
  ) {
    const shell = yield* start(name, key, restart);
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status)
      VALUES (${commandId},'thread',${lead},'message.dispatch','2026-01-01',${ordinal},'accepted')`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${key},${lead},${name},'user',0,'2026-01-01','2026-01-01',
        ${JSON.stringify({
          createdBy: "agent",
          creationSource: restart || notification ? "server" : "mcp",
          ...(!restart && !notification ? { senderThreadId: global } : {}),
          notification,
        })})`;
    return { shell, key };
  });
  const assign = Effect.fnUntraced(function* (name: string, ...workers: ThreadId[]) {
    yield* service.handoff(global, projectId, name, name);
    const { key, shell } = yield* receive(name, yield* Queue.take(reports));
    const requestItemId = yield* item(name, name, key);
    for (const worker of workers) {
      const workerRun = "worker-" + worker;
      yield* service.launchAgent(
        { threadId: worker, orchestratorThreadId: lead, origin: shell },
        Effect.sync(() => put(worker, working(workerRun, { runtimeMode: "auto" }))),
      );
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES (${workerRun},${worker},1,'codex','codex','completed','2026-01-01',
          json_object('userMessageId',${worker}))`;
    }
    yield* finish(name);
    put(lead, finished(name, { runtimeMode: "auto" }));
    return { key, requestItemId };
  });
  return { sql, service, host, global, mailbox, start, item, finish, receive, assign };
});

it.effect("binds one terminal answer to each Global request across batched lead updates", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, reports } = fixture;
    yield* Effect.gen(function* () {
      const { sql, host, mailbox, start, item, finish, assign } = yield* reportFixture(fixture);
      const first = yield* assign("audit-a");
      const second = yield* assign("audit-b");
      const stale = yield* start("before-stop");
      yield* finish("before-stop");
      const batch = yield* start("batch");
      yield* Effect.flip(mailbox.report(stale, first.key));
      yield* Effect.flip(
        mailbox.report(
          { ...batch, providerInstanceId: ProviderInstanceId.make("other") },
          first.key,
        ),
      );
      expect((yield* mailbox.reports(batch)).reports).toMatchObject([
        { ...second, status: "open" },
        { ...first, status: "open" },
      ]);
      const pending = yield* mailbox.report(batch, first.key);
      expect(yield* mailbox.report(batch, first.key)).toEqual(pending);
      yield* Effect.flip(mailbox.report(batch, second.key));
      yield* item("batch", "Checking");
      yield* item("batch", " \t\n", undefined, "final_answer");
      yield* finish("batch");
      expect((yield* mailbox.reports(host, { key: first.key })).reports[0]?.status).toBe("failed");
      const retry = yield* start("retry");
      yield* mailbox.report(retry, first.key);
      const a = yield* item("retry", "Only A passed");
      yield* finish("retry");
      const later = yield* start("later");
      yield* mailbox.report(later, second.key);
      const b = yield* item("later", "Only B failed", undefined, "final_answer");
      const notice = yield* item("later", "Async worker notice");
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json=json_set(payload_json,'$.delivery','async') WHERE turn_item_id=${notice}`;
      yield* finish("later");
      const fresh = yield* start("unrelated");
      expect(yield* mailbox.report(fresh, first.key)).toMatchObject({
        status: "accepted",
        itemId: a,
      });
      expect((yield* mailbox.reports(host)).reports).toMatchObject([
        { ...second, itemId: b },
        { ...first, itemId: a },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='rolled_back' WHERE run_id='audit-a'`;
      yield* Effect.flip(mailbox.report(fresh, first.key));
      expect((yield* mailbox.reports(host)).reports).toMatchObject([{ ...second, itemId: b }]);
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "drains simultaneous completions one per lead run after a hold without another wake",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports, replies } = fixture;
      yield* Effect.gen(function* () {
        const { sql, host, global, mailbox, receive, item, finish, assign } =
          yield* reportFixture(fixture);
        const b = yield* assign("upload", bob);
        const a = yield* assign("export", ann);
        put(global, { ...host, snoozedUntil: at(2) });
        replies.set("worker-" + ann, "Export had two successors");
        replies.set("worker-" + bob, "Upload had seven failures");
        yield* change(
          ann,
          finished("worker-" + ann, { runtimeMode: "auto", latestRunCompletedAt: at(0) }),
        );
        yield* change(
          bob,
          finished("worker-" + bob, { runtimeMode: "auto", latestRunCompletedAt: at(1) }),
        );
        yield* sweepThrough("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sweepThrough("1 minute");
        for (const [request, worker, run, text] of [
          [a, ann, "first", "Export had two successors"],
          [b, bob, "second", "Upload had seven failures"],
        ] as const) {
          const news = yield* Queue.take(reports);
          expect(news.threadId).toBe(lead);
          expect(news.notification?.source).toMatchObject({ childThreadId: worker });
          expect(news.text).toContain(text);
          const { shell } = yield* receive(run, news);
          const open = (yield* mailbox.reports(shell)).reports.find(
            (row) => row.workerThreadId === worker,
          );
          expect(open?.key).toBe(request.key);
          yield* mailbox.report(shell, request.key);
          yield* item(run, text);
          yield* finish(run);
          yield* sql`UPDATE orchestration_v2_projection_runs
            SET completed_at=${run === "first" ? "2026-01-02T00:01:00.000Z" : "2026-01-02T00:02:00.000Z"}
            WHERE run_id=${run}`;
          yield* change(lead, finished(run, { runtimeMode: "auto" }));
        }
        yield* sweepThrough("5 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        expect((yield* mailbox.reports(host)).reports).toMatchObject([
          { key: b.key, runId: "second" },
          { key: a.key, runId: "first" },
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a resuming handoff worker reports once, after it resumes, without holding others", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, change, reports, replies, input } = fixture;
    yield* Effect.gen(function* () {
      const { assign } = yield* reportFixture(fixture);
      yield* assign("upload", bob);
      yield* assign("export", ann);
      // A completed run still owes a turn when the restart cut off its background work.
      input.restarting.add("worker-" + ann);
      yield* change(
        ann,
        finished("worker-" + ann, { runtimeMode: "auto", latestRunCompletedAt: at(0) }),
      );
      yield* change(
        bob,
        finished("worker-" + bob, { runtimeMode: "auto", latestRunCompletedAt: at(1) }),
      );
      yield* sweepThrough("1 minute");
      expect((yield* Queue.take(reports)).notification?.source).toMatchObject({
        childThreadId: bob,
      });
      yield* sweepThrough("5 minutes");
      expect(yield* Queue.size(reports)).toBe(0);

      input.restarting.clear();
      replies.set("resumed", "Export finished after the restart");
      yield* change(ann, working("resumed", { runtimeMode: "auto" }));
      yield* change(ann, finished("resumed", { runtimeMode: "auto" }));
      yield* sweepThrough("1 minute");
      const news = yield* Queue.take(reports);
      expect(news.notification?.source).toMatchObject({ childThreadId: ann });
      expect(news.text).toContain("Export finished after the restart");
      yield* sweepThrough("15 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("an abandoned legacy handoff and a held linked worker leave local batches flowing", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports } = fixture;
    yield* Effect.gen(function* () {
      const { host, assign } = yield* reportFixture(fixture);
      yield* assign("pre-upgrade");
      const worker = ThreadId.make("thread:assigned");
      yield* assign("held", worker);
      put(host.id, { ...host, snoozedUntil: at(30) });
      put(lead, working("busy", { runtimeMode: "auto" }));
      yield* change(worker, finished("worker-" + worker, { runtimeMode: "auto" }));
      for (const id of [ann, bob]) {
        put(id, working("local-" + id, { runtimeMode: "auto" }));
        yield* launched(id);
        yield* change(
          id,
          finished("local-" + id, {
            status: id === ann ? "failed" : "completed",
            runtimeMode: "auto",
          }),
        );
      }
      yield* change(lead, finished("busy", { runtimeMode: "auto" }));
      const local = yield* Queue.take(reports);
      expect(local.text).toContain(ann);
      expect(local.text).toContain(bob);
      expect(local.text).not.toContain(worker);
      expect(local.notification?.outcome).toBe("failed");
      yield* sweepThrough("1 minute");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a fresh local completion cannot keep overtaking a linked worker failure", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports, input } = fixture;
    yield* Effect.gen(function* () {
      const { assign, sql } = yield* reportFixture(fixture);
      yield* assign("outstanding", ann);
      input.queued = true;
      put(bob, working("local", { runtimeMode: "auto" }));
      yield* launched(bob);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='failed' WHERE run_id=${"worker-" + ann}`;
      yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto", status: "failed" }));
      yield* change(bob, finished("first-local", { runtimeMode: "auto" }));
      yield* sweepThrough("1 minute");
      input.queued = false;
      input.beforeReport = () => {
        input.queued = true;
      };
      yield* change(lead, finished("ready", { runtimeMode: "auto" }));
      expect((yield* Queue.take(reports)).notification?.source).toMatchObject({
        childThreadId: bob,
      });
      yield* change(bob, finished("next-local", { runtimeMode: "auto", stage: "testing" }));
      yield* sweepThrough("1 minute");
      input.queued = false;
      yield* change(lead, finished("after-local", { runtimeMode: "auto" }));
      expect((yield* Queue.take(reports)).notification).toMatchObject({
        source: { childThreadId: ann },
        outcome: "failed",
      });
      input.queued = false;
      yield* change(lead, finished("after-failure", { runtimeMode: "auto" }));
      expect((yield* Queue.take(reports)).notification?.source).toMatchObject({
        childThreadId: bob,
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("one durable return opportunity survives a hold after the only notification", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports } = fixture;
    yield* Effect.gen(function* () {
      const { host, assign, mailbox, receive, start, finish, item } = yield* reportFixture(fixture);
      const { key } = yield* assign("audit", ann);
      yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));
      const notice = yield* Queue.take(reports);
      expect(notice.notification?.source).toMatchObject({ childThreadId: ann });
      const { shell } = yield* receive("notice", notice);
      put(host.id, { ...host, snoozedUntil: at(9) });
      yield* Effect.flip(mailbox.report(shell, key));
      yield* finish("notice");
      yield* change(lead, finished("notice", { runtimeMode: "auto" }));
      yield* sweepThrough("6 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
      yield* sweepThrough("4 minutes");
      const retry = yield* Queue.take(reports);
      expect(retry.notification).toBeUndefined();
      expect(retry.threadId).toBe(lead);
      expect(retry.text).toContain(key);
      const retryShell = yield* start("retry", retry.messageId);
      yield* mailbox.report(retryShell, key);
      const itemId = yield* item("retry", "Verified return");
      yield* finish("retry");
      yield* change(lead, finished("retry", { runtimeMode: "auto" }));
      yield* sweepThrough("15 minutes");
      expect((yield* mailbox.reports(host)).reports).toMatchObject([{ key, itemId }]);
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["outbox", "gap", "submitted", "stopped", "declined"] as const)(
  "rebuilds an unanswered notice before recovery binds (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports } = fixture;
      const { host, sql, key, start, item, finish } = yield* Effect.gen(function* () {
        const { assign, host, sql, receive, start, item, finish } = yield* reportFixture(fixture);
        const { key } = yield* assign("restart", ann);
        yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));
        const notice = yield* Queue.take(reports);
        expect(notice.notification?.source).toMatchObject({ childThreadId: ann });
        yield* receive("notice", notice);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='notice'`;
        put(lead, finished("notice", { status: "cancelled", runtimeMode: "auto" }));
        if (scenario !== "gap") {
          yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id,command_id,thread_id,effect_type,payload_json,status,available_at,created_at,updated_at)
          VALUES ('effect:restart-continuation:notice','cut',${lead},'provider-runtime.continue',
            '{"type":"provider-runtime.continue","sourceRunId":"notice","processLossCount":0}',
            'pending','2026-01-01','2026-01-01','2026-01-01')`;
        }
        return { host, sql, key, start, item, finish };
      }).pipe(Effect.provide(layer));

      yield* Effect.gen(function* () {
        const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded'
        WHERE effect_id='effect:restart-continuation:notice'`;
        if (scenario === "declined") {
          yield* sweepThrough("12 minutes");
          expect(yield* Queue.size(reports)).toBe(0);
          return;
        }
        const message = MessageId.make("message:restart-continuation:notice");
        yield* sql`INSERT INTO orchestration_command_receipts
        (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status)
        VALUES ('command:restart-continuation:notice','thread',${lead},'message.dispatch','2026-01-01',31,'accepted')`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES (${message},${lead},NULL,'user',0,'2026-01-01','2026-01-01',
          json_object('createdBy','agent','creationSource','server'))`;
        yield* sweepThrough("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        const child = yield* start("child", message, "notice");
        yield* sql`UPDATE orchestration_v2_projection_messages SET run_id='child' WHERE message_id=${message}`;
        for (const status of ["queued", "preparing", "starting"]) {
          yield* sql`UPDATE orchestration_v2_projection_runs SET status=${status} WHERE run_id='child'`;
          // With no outbox at startup only the first child update re-arms the dormant notice.
          if (scenario === "gap" && status === "preparing") yield* change(lead, child);
          yield* sweepThrough("1 minute");
          expect(yield* Queue.size(reports)).toBe(0);
        }
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='child'`;
        if (scenario === "submitted") {
          yield* mailbox.report(child, key);
          yield* item("child", "Answered by recovery");
        }
        yield* finish("child");
        put(
          lead,
          finished("child", {
            runtimeMode: "auto",
            latestRunStopRequested: scenario === "stopped",
          }),
        );
        put(host.id, { ...host, snoozedUntil: at(13) });
        yield* sweepThrough("2 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        put(lead, finished("child", { runtimeMode: "auto" }));
        yield* sweepThrough("2 minutes");
        if (scenario === "gap" || scenario === "outbox") {
          const retry = yield* Queue.take(reports);
          expect(retry.notification).toBeUndefined();
          expect(retry.threadId).toBe(lead);
          expect(retry.text).toContain(key);
          const caller = yield* start("answer", retry.messageId);
          yield* mailbox.report(caller, key);
          yield* item("answer", "Returned after recovery");
          yield* finish("answer");
          put(lead, finished("answer", { runtimeMode: "auto" }));
        }
        yield* sweepThrough("10 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        expect((yield* mailbox.reports(host)).reports.map((r) => r.runId)).toEqual(
          scenario === "stopped" ? [] : [scenario === "submitted" ? "child" : "answer"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["forward", "reverse", "repurpose", "silent binding"] as const)(
  "waits for both notices on one key and offers one combined return (%s)",
  (order) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports } = fixture;
      yield* Effect.gen(function* () {
        const { sql, host, mailbox, receive, start, finish, assign, item } =
          yield* reportFixture(fixture);
        const [early, late] = order === "reverse" ? ([bob, ann] as const) : ([ann, bob] as const);
        const { key } = yield* assign("combined", early, late);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE thread_id=${late}`;
        yield* change(
          early,
          finished("worker-" + early, { runtimeMode: "auto", latestRunCompletedAt: at(0) }),
        );
        yield* sweepThrough("1 minute");
        const first = yield* Queue.take(reports);
        expect(first.notification?.source).toMatchObject({ childThreadId: early });
        const firstTurn = yield* receive("first", first);
        expect((yield* mailbox.reports(firstTurn.shell, { key })).reports[0]?.workersPending).toBe(
          true,
        );
        // An early binding with no final answer must not turn the second worker's notice into local news.
        if (order === "silent binding") yield* mailbox.report(firstTurn.shell, key);
        yield* finish("first");
        yield* change(lead, finished("first", { runtimeMode: "auto" }));
        yield* sweepThrough("7 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE thread_id=${late}`;
        yield* change(
          late,
          finished("worker-" + late, { runtimeMode: "auto", latestRunCompletedAt: at(8) }),
        );
        const second = yield* Queue.take(reports);
        expect(second.notification?.source).toMatchObject({ childThreadId: late });
        const lastTurn = yield* receive("last", second);
        const refs = [ann, bob].map((id) => ({ threadId: id, runId: "worker-" + id }));
        expect((yield* mailbox.reports(lastTurn.shell, { key })).reports[0]?.workers).toEqual(refs);
        yield* finish("last");
        yield* change(lead, finished("last", { runtimeMode: "auto" }));
        if (order === "repurpose")
          put(ann, working("unrelated", { runtimeMode: "auto", blockedOnThreadWait: true }));
        yield* sweepThrough("4 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        put(host.id, { ...host, snoozedUntil: at(16) });
        yield* sweepThrough("3 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sweepThrough("4 minutes");
        const retry = yield* Queue.take(reports);
        expect(retry.threadId).toBe(lead);
        expect(retry.notification).toBeUndefined();
        expect(retry.text).toContain(key);
        const caller = yield* start("combined-result", retry.messageId);
        const [result] = (yield* mailbox.reports(caller, { key })).reports;
        if (order === "repurpose") {
          expect(result).toMatchObject({ workerThreadId: bob, workerRunId: "worker-" + bob });
          expect(result).not.toHaveProperty("workers");
        } else expect(result?.workers).toEqual(refs);
        yield* mailbox.report(caller, key);
        yield* item(
          "combined-result",
          order === "repurpose"
            ? "Verified the remaining part. One assignment is unavailable."
            : "Verified both parts against the request",
        );
        yield* finish("combined-result");
        yield* change(lead, finished("combined-result", { runtimeMode: "auto" }));
        yield* sweepThrough("8 minutes");
        expect((yield* mailbox.reports(host)).reports).toMatchObject([
          { key, runId: "combined-result" },
        ]);
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["delete before", "delete after", "withdraw", "unstarted"] as const)(
  "does not wait on a missing assignment or expose its evidence (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports, deleteWorker } = fixture;
      const { key, host, start, item, finish } = yield* Effect.gen(function* () {
        const { sql, assign, service, host, receive, mailbox, start, item, finish } =
          yield* reportFixture(fixture);
        const { key } = yield* assign("missing", ann, bob);
        if (scenario === "delete after") {
          yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));
          const notice = yield* Queue.take(reports);
          expect(notice.notification?.source).toMatchObject({ childThreadId: ann });
          const first = yield* receive("first", notice);
          yield* mailbox.report(first.shell, key);
          yield* finish("first");
          yield* change(lead, finished("first", { runtimeMode: "auto" }));
        }
        if (scenario === "withdraw") {
          yield* service.setAgent({ threadId: ann, orchestratorThreadId: null });
        } else {
          if (scenario === "unstarted")
            yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id=${ann}`;
          yield* deleteWorker(ann);
          expect(yield* sql`SELECT 1 FROM orchestrator_agents WHERE thread_id=${ann}`).toHaveLength(
            1,
          );
        }
        yield* change(bob, finished("worker-" + bob, { runtimeMode: "auto" }));
        const next = yield* Queue.take(reports);
        expect(next.notification?.source).toMatchObject({ childThreadId: bob });
        const turn = yield* receive("second", next);
        const [state] = (yield* mailbox.reports(turn.shell, { key })).reports;
        expect(state).toMatchObject({ workerThreadId: bob, workersUnavailable: true });
        expect(state).not.toHaveProperty("workersPending");
        expect(state).not.toHaveProperty("workers");
        yield* finish("second");
        yield* change(lead, finished("second", { runtimeMode: "auto" }));
        put(host.id, { ...host, snoozedUntil: at(8) });
        return { key, host, start, item, finish };
      }).pipe(Effect.provide(layer));

      yield* Effect.gen(function* () {
        const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
        yield* sweepThrough("7 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sweepThrough("4 minutes");
        const retry = yield* Queue.take(reports);
        expect(retry.threadId).toBe(lead);
        expect(retry.notification).toBeUndefined();
        expect(retry.text).toContain(key);
        const caller = yield* start("partial", retry.messageId);
        expect(yield* mailbox.report(caller, key)).toMatchObject({ incomplete: true });
        yield* item("partial", "Uploads verified. The export result is unavailable.");
        yield* finish("partial");
        yield* change(lead, finished("partial", { runtimeMode: "auto" }));
        yield* sweepThrough("10 minutes");
        const results = (yield* mailbox.reports(host)).reports;
        expect(results).toMatchObject([{ key, status: "accepted", incomplete: true }]);
        expect(results[0]).not.toHaveProperty("workerThreadId");
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["forward", "reverse", "wrong child", "wrong provider", "unrelated"] as const)(
  "checks the original silent notice independently of current evidence across disk reopen (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-synthetic-return-" });
      const database = () => Sqlite.layerFromPath(`${dir}/state.sqlite`);
      const [early, late] = scenario === "reverse" ? ([bob, ann] as const) : ([ann, bob] as const);
      const { host, key, timeline } = yield* Effect.gen(function* () {
        const fixture = yield* setup;
        const { layer, put, change, reports, timeline } = fixture;
        return yield* Effect.gen(function* () {
          const { sql, host, mailbox, receive, start, finish, assign } =
            yield* reportFixture(fixture);
          const { key } = yield* assign("combined", early, late);
          yield* change(early, finished("worker-" + early, { runtimeMode: "auto" }));
          const first = yield* Queue.take(reports);
          expect(first.notification?.source).toMatchObject({ childThreadId: early });
          const n1 = yield* receive("n1", first);
          if (scenario === "unrelated") {
            yield* finish("n1");
            yield* mailbox.report(yield* start("other"), key);
            yield* finish("other");
          } else {
            yield* mailbox.report(n1.shell, key);
            yield* finish("n1");
          }
          put(lead, finished(scenario === "unrelated" ? "other" : "n1", { runtimeMode: "auto" }));
          yield* sweepThrough("7 minutes");
          expect(yield* Queue.size(reports)).toBe(0);
          yield* change(late, finished("worker-" + late, { runtimeMode: "auto" }));
          const second = yield* Queue.take(reports);
          expect(second.notification?.source).toMatchObject({ childThreadId: late });
          const n2 = yield* receive("n2", second);
          put(host.id, { ...host, snoozedUntil: at(16) });
          yield* Effect.flip(mailbox.report(n2.shell, key));
          yield* finish("n2");
          if (scenario === "wrong child")
            yield* sql`UPDATE orchestration_v2_projection_messages
            SET payload_json=json_set(payload_json,'$.notification.source.childThreadId',${late})
            WHERE message_id=${first.messageId}`;
          if (scenario === "wrong provider")
            yield* sql`UPDATE orchestration_v2_projection_runs SET provider_instance_id='other' WHERE run_id='n1'`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
          VALUES ('new-work',${early},2,'codex','codex','running','2026-01-01','{}')`;
          expect(yield* Queue.size(reports)).toBe(0);
          return { host, key, timeline };
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(database()));

      for (const pass of [1, 2]) {
        yield* Effect.gen(function* () {
          const fixture = yield* setup;
          const { put, layer, reports } = fixture;
          for (const [id, value] of timeline) fixture.timeline.set(id, value);
          put(host.id, { ...host, snoozedUntil: at(16) });
          put(lead, finished("n2", { runtimeMode: "auto" }));
          put(early, working("new-work", { runtimeMode: "auto", blockedOnThreadWait: true }));
          put(late, finished("worker-" + late, { runtimeMode: "auto" }));
          yield* Effect.gen(function* () {
            const { mailbox, start, item, finish } = yield* reportFixture(fixture, host.id);
            yield* sweepThrough("6 minutes");
            if (pass === 1) {
              expect(yield* Queue.size(reports)).toBe(0);
              return;
            }
            const eligible = scenario === "forward" || scenario === "reverse";
            if (!eligible) {
              expect(yield* Queue.size(reports)).toBe(0);
              return;
            }
            const retry = yield* Queue.take(reports);
            expect(retry.threadId).toBe(lead);
            expect(retry.notification).toBeUndefined();
            expect(retry.text).toContain(key);
            const caller = yield* start("remaining", retry.messageId);
            const [current] = (yield* mailbox.reports(caller, { key })).reports;
            expect(current).toMatchObject({
              workerThreadId: late,
              workerRunId: "worker-" + late,
              workersUnavailable: true,
            });
            expect(current).not.toHaveProperty("workers");
            expect(current).not.toHaveProperty("workersPending");
            yield* mailbox.report(caller, key);
            yield* item("remaining", "One verified result. The first assignment is unavailable.");
            yield* finish("remaining");
            put(lead, finished("remaining", { runtimeMode: "auto" }));
            yield* sweepThrough("10 minutes");
            expect((yield* mailbox.reports(host)).reports).toMatchObject([
              { key, runId: "remaining", incomplete: true },
            ]);
            expect(yield* Queue.size(reports)).toBe(0);
          }).pipe(Effect.provide(layer));
        }).pipe(Effect.provide(database()));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["queued", "starting"] as const)(
  "keeps waiting for a sibling that can still start, and only until it is withdrawn (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports, deleteWorker } = fixture;
      yield* Effect.gen(function* () {
        const { sql, assign, service, host, receive, mailbox, start, finish } =
          yield* reportFixture(fixture);
        const { key } = yield* assign("pending", bob);
        yield* sql`INSERT INTO orchestrator_report_workers(worker_id,lead_id,recipient_id,handoff_id)
          VALUES (${ann},${lead},${host.id},${key})`;
        if (scenario === "queued") {
          yield* service.launchAgent(
            { threadId: ann, orchestratorThreadId: lead },
            Effect.die("Started before approval"),
            launchOf(ann),
            false,
            { outcome: "verified", nextAction: "Export the data", waitFor: "approval" },
          );
        } else {
          yield* insertThread(ann, { projectId: host.projectId });
          put(ann, { status: "starting", latestRunId: null });
          yield* launched(ann);
          yield* sql`INSERT INTO orchestration_v2_projection_runs
            (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
            VALUES ('worker-starting',${ann},1,'codex','codex','starting','2026-01-01',
              json_object('userMessageId',${ann}))`;
        }
        yield* change(bob, finished("worker-" + bob, { runtimeMode: "auto" }));
        const notice = yield* Queue.take(reports);
        expect(notice.notification?.source).toMatchObject({ childThreadId: bob });
        const { shell } = yield* receive("notice", notice);
        const [open] = (yield* mailbox.reports(shell, { key })).reports;
        expect(open).toMatchObject({ workerThreadId: bob, workersPending: true });
        expect(open).not.toHaveProperty("workersUnavailable");
        yield* finish("notice");
        put(lead, finished("notice", { runtimeMode: "auto" }));
        yield* sweepThrough("15 minutes");
        expect(yield* Queue.size(reports)).toBe(0);

        if (scenario === "queued")
          yield* service.setAgent({ threadId: ann, orchestratorThreadId: null });
        else {
          yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id=${ann}`;
          yield* deleteWorker(ann);
        }
        yield* sweepThrough("1 minute");
        const retry = yield* Queue.take(reports);
        expect(retry.notification).toBeUndefined();
        expect(retry.text).toContain(key);
        const caller = yield* start("partial", retry.messageId);
        expect(yield* mailbox.report(caller, key)).toMatchObject({ incomplete: true });
        yield* sweepThrough("15 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a worker that waited in the queue still owes its result to the handoff", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    yield* Effect.gen(function* () {
      const { sql, assign, service, host } = yield* reportFixture(fixture);
      const store = yield* OrchestratorStore.OrchestratorStore;
      const { key } = yield* assign("pending", bob);
      yield* sql`INSERT INTO orchestrator_report_workers(worker_id,lead_id,recipient_id,handoff_id)
        VALUES (${ann},${lead},${host.id},${key})`;
      expect((yield* Queue.take(fixture.started)).threadId).toBe(host.id);
      const plan = { outcome: "verified", nextAction: "Export the data" } as const;
      yield* service.launchAgent(
        { threadId: ann, orchestratorThreadId: lead },
        Effect.die("Started before approval"),
        { ...launchOf(ann)!, runtimeMode: "auto" },
        false,
        { ...plan, waitFor: "approval" },
      );
      yield* service.updateTask(lead, ann, { plan });
      yield* sweepThrough("1 minute");
      expect((yield* Queue.take(fixture.started)).threadId).toBe(ann);
      expect((yield* store.agents).find((agent) => agent.threadId === ann)).toMatchObject({
        handoffKey: key,
        awaitingNotice: 1,
      });
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["continued", "declined", "stopped", "superseded"] as const)(
  "holds worker news for a cut-off handoff turn only while it can still continue (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports } = fixture;
      yield* Effect.gen(function* () {
        const { sql, assign, host, receive, mailbox, item, finish } = yield* reportFixture(fixture);
        const { key } = yield* assign("cut", ann);
        const cutAt = DateTime.formatIso(at(0));
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET status='cancelled',completed_at=${cutAt} WHERE run_id='cut'`;
        if (scenario === "stopped")
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
            VALUES ('stop',${lead},'cut',900,'run_interrupt_request','completed',${cutAt},'{}')`;
        const cut = scenario === "superseded" ? "user-turn" : "cut";
        put(lead, finished(cut, { status: "cancelled", runtimeMode: "auto" }));
        yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));

        if (scenario === "stopped" || scenario === "superseded") {
          const local = yield* Queue.take(reports);
          expect(local.notification?.source).toMatchObject({ childThreadId: ann });
        } else {
          yield* sweepThrough("4 minutes");
          expect(yield* Queue.size(reports)).toBe(0);
        }
        if (scenario !== "continued") {
          if (scenario === "declined") {
            yield* sweepThrough("2 minutes");
            expect((yield* Queue.take(reports)).notification?.source).toMatchObject({
              childThreadId: ann,
            });
          }
          yield* sweepThrough("15 minutes");
          expect(yield* Queue.size(reports)).toBe(0);
          return;
        }

        yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id,command_id,thread_id,effect_type,payload_json,status,available_at,created_at,updated_at)
          VALUES ('effect:restart-continuation:cut','cut',${lead},'provider-runtime.continue',
            '{"type":"provider-runtime.continue","sourceRunId":"cut","processLossCount":0}',
            'pending',${cutAt},${cutAt},${cutAt})`;
        yield* sweepThrough("10 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* receive(
          "resumed",
          {
            commandId: CommandId.make("command:restart-continuation:cut"),
            messageId: MessageId.make("message:restart-continuation:cut"),
          },
          "cut",
        );
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded'
          WHERE effect_id='effect:restart-continuation:cut'`;
        yield* finish("resumed");
        yield* change(lead, finished("resumed", { runtimeMode: "auto" }));
        const notice = yield* Queue.take(reports);
        expect(notice.notification?.source).toMatchObject({ childThreadId: ann });
        const { shell } = yield* receive("answer", notice);
        yield* mailbox.report(shell, key);
        yield* item("answer", "Verified after the restart");
        yield* finish("answer");
        put(lead, finished("answer", { runtimeMode: "auto" }));
        yield* sweepThrough("15 minutes");
        expect((yield* mailbox.reports(host)).reports).toMatchObject([{ key, runId: "answer" }]);
        expect(yield* Queue.size(reports)).toBe(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("news told locally while Global was stopped does not hold back a sibling's return", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, change, reports } = fixture;
    yield* Effect.gen(function* () {
      const { assign, host, receive, mailbox, start, finish } = yield* reportFixture(fixture);
      const { key } = yield* assign("both", ann, bob);
      put(host.id, { ...host, latestRunStopRequested: true });
      const annDone = finished("worker-" + ann, { runtimeMode: "auto" });
      yield* change(ann, annDone);
      const local = yield* Queue.take(reports);
      expect(local.notification?.source).toMatchObject({ childThreadId: ann });
      yield* receive("local", local);
      yield* finish("local");
      put(lead, finished("local", { runtimeMode: "auto" }));

      put(host.id, host);
      // The lead accepts and settles a finished worker before its sibling is done.
      put(ann, { ...annDone, settledOverride: "settled" });
      yield* change(bob, finished("worker-" + bob, { runtimeMode: "auto" }));
      const notice = yield* Queue.take(reports);
      const { shell } = yield* receive("notice", notice);
      const [open] = (yield* mailbox.reports(shell, { key })).reports;
      expect(open?.workers?.map((entry) => entry.threadId)).toEqual([ann, bob]);
      expect(open).not.toHaveProperty("workersPending");
      expect(open).not.toHaveProperty("workersUnavailable");
      yield* finish("notice");
      put(lead, finished("notice", { runtimeMode: "auto" }));
      yield* sweepThrough("6 minutes");
      const retry = yield* Queue.take(reports);
      expect(retry.notification).toBeUndefined();
      const caller = yield* start("combined", retry.messageId);
      expect(yield* mailbox.report(caller, key)).not.toHaveProperty("incomplete");
      yield* sweepThrough("15 minutes");
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect(
  "a worker holds its sibling's return only until its last recovery check is answered",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports, input } = fixture;
      yield* Effect.gen(function* () {
        const { sql, assign, receive, mailbox, start, service } = yield* reportFixture(fixture);
        const store = yield* OrchestratorStore.OrchestratorStore;
        const end = Effect.fnUntraced(function* (run: string, status: "completed" | "cancelled") {
          const endedAt = DateTime.formatIso(yield* DateTime.now);
          yield* sql`UPDATE orchestration_v2_projection_runs
          SET status=${status},completed_at=${endedAt} WHERE run_id=${run}`;
          put(lead, finished(run, { status, runtimeMode: "auto" }));
        });
        const { key } = yield* assign("both", ann, bob);
        yield* end("both", "completed");
        const plan = { outcome: "verified", nextAction: "Check the export" } as const;
        yield* service.updateTask(lead, bob, { plan });
        const task = yield* store.task(bob);
        if (!task) return yield* Effect.die("Missing assignment");
        yield* store.saveTask(bob, { ...task, attempts: 1 });
        yield* change(bob, finished("worker-" + bob, { status: "failed", runtimeMode: "auto" }));
        yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));
        const notice = yield* Queue.take(reports);
        expect(notice.notification?.source).toMatchObject({ childThreadId: ann });
        yield* receive("notice", notice);
        yield* end("notice", "completed");
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(1);
        const check = yield* Queue.take(reports);
        expect(check.text).toContain("Recovery check 2 of 2");
        // Sent but not started, running, then cut off with a restart still possible.
        input.queued = true;
        yield* sweepThrough("6 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        input.queued = false;
        const { shell } = yield* receive("check", check);
        const [open] = (yield* mailbox.reports(shell, { key })).reports;
        expect(open).toMatchObject({ workersPending: true });
        expect(open).not.toHaveProperty("workersUnavailable");
        input.restarting.add("check");
        yield* end("check", "cancelled");
        yield* sweepThrough("4 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        input.restarting.delete("check");

        const spent = yield* store.task(bob);
        if (!spent) return yield* Effect.die("Missing assignment");
        yield* store.saveTask(bob, { ...spent, waitFor: "approval" });
        yield* end("check", "completed");
        yield* sweepThrough("1 minute");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* store.saveTask(bob, spent);
        const snoozedAt = yield* DateTime.now;
        yield* change(
          bob,
          finished("worker-" + bob, {
            status: "failed",
            runtimeMode: "auto",
            snoozedAt,
            snoozedUntil: DateTime.add(snoozedAt, { minutes: 5 }),
          }),
        );
        yield* sweepThrough("4 minutes");
        expect(yield* Queue.size(reports)).toBe(0);
        yield* sweepThrough("2 minutes");
        const last = yield* Queue.clear(reports);
        expect(last).toHaveLength(2);
        expect(last.find((report) => report.notification)?.text).toContain("after 2 recovery");
        const retry = last.find((report) => !report.notification);
        if (!retry) return yield* Effect.die("Missing return check");
        const caller = yield* start("partial", retry.messageId);
        const [partial] = (yield* mailbox.reports(caller, { key })).reports;
        expect(partial).toMatchObject({ workersUnavailable: true });
        expect(partial).not.toHaveProperty("workersPending");
        expect(yield* mailbox.report(caller, key)).toMatchObject({ incomplete: true });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect.each(["ended", "stopped"] as const)(
  "a worker resumed after its first turn %s holds its sibling's return until the lead has its result",
  (first) =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      const { layer, put, change, reports } = fixture;
      yield* Effect.gen(function* () {
        const { sql, assign, receive, mailbox, start, finish } = yield* reportFixture(fixture);
        const { key } = yield* assign("both", ann, bob);
        if (first === "stopped")
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
            VALUES ('stop',${bob},${"worker-" + bob},900,'run_interrupt_request','completed','2026-01-01','{}')`;
        put(bob, working("resumed", { runtimeMode: "auto" }));
        yield* change(ann, finished("worker-" + ann, { runtimeMode: "auto" }));
        const { shell } = yield* receive("notice", yield* Queue.take(reports));
        const [open] = (yield* mailbox.reports(shell, { key })).reports;
        expect(open).toMatchObject({ workersPending: true });
        expect(open).not.toHaveProperty("workersUnavailable");
        yield* finish("notice");
        put(lead, finished("notice", { runtimeMode: "auto" }));
        yield* sweepThrough("7 minutes");
        expect(yield* Queue.size(reports)).toBe(0);

        yield* change(bob, finished("resumed", { runtimeMode: "auto" }));
        const result = yield* Queue.take(reports);
        expect(result.notification?.source).toMatchObject({ childThreadId: bob });
        yield* receive("result", result);
        yield* finish("result");
        put(lead, finished("result", { runtimeMode: "auto" }));
        yield* sweepThrough("1 minute");
        const retry = yield* Queue.take(reports);
        expect(retry.notification).toBeUndefined();
        const caller = yield* start("combined", retry.messageId);
        expect(yield* mailbox.report(caller, key)).not.toHaveProperty("workersPending");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(layerPlatform)),
);

it.effect("a finished worker resumed by a restart returns its later result", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, change, reports } = fixture;
    yield* Effect.gen(function* () {
      const { sql, assign, receive, mailbox } = yield* reportFixture(fixture);
      const { key } = yield* assign("resume", ann);
      const source = "worker-" + ann;
      const command = "command:restart-continuation:" + source;
      const message = "message:restart-continuation:" + source;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id,command_id,thread_id,effect_type,payload_json,status,available_at,created_at,updated_at)
        VALUES (${"effect:restart-continuation:" + source},'cut',${ann},'provider-runtime.continue',
          ${JSON.stringify({ type: "provider-runtime.continue", sourceRunId: source, processLossCount: 0 })},
          'pending','2026-01-01','2026-01-01','2026-01-01')`;
      yield* change(ann, finished(source, { runtimeMode: "auto" }));
      yield* sweepThrough("5 minutes");
      expect(yield* Queue.size(reports)).toBe(0);

      yield* sql`UPDATE orchestration_v2_effect_outbox SET status='succeeded'`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status)
        VALUES (${command},'thread',${ann},'message.dispatch','2026-01-01',90,'accepted')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
        VALUES (${message},${ann},'worker-resumed','user',0,'2026-01-01','2026-01-01',
          '{"createdBy":"agent","creationSource":"server"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
        VALUES ('worker-resumed',${ann},2,'codex','codex','completed','2026-01-01',
          ${JSON.stringify({ userMessageId: message, restartContinuationOfRunId: source })})`;
      yield* change(ann, finished("worker-resumed", { runtimeMode: "auto" }));
      const { shell } = yield* receive("notice", yield* Queue.take(reports));
      const [open] = (yield* mailbox.reports(shell, { key })).reports;
      expect(open).toMatchObject({ workerThreadId: ann, workerRunId: "worker-resumed" });
      expect(open).not.toHaveProperty("workersUnavailable");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("Global can read and acknowledge a report the thread reader withholds", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put } = fixture;
    yield* Effect.gen(function* () {
      const { sql, host, assign, start, item, finish, mailbox } = yield* reportFixture(fixture);
      // The lead's note carries the handoff protocol only while Global has a request unread.
      const note = OrchestratorStore.OrchestratorStore.pipe(
        Effect.flatMap((store) => store.turnNote(lead)),
      );
      const protocol = "check for open Global handoffs";
      expect(yield* note).not.toContain(protocol);
      const { key } = yield* assign("dialog");
      expect(yield* note).toContain(protocol);
      // A request from a peer lead or a replaced Global can never be read, so it is not owed.
      const sentBy = (sender: ThreadId) =>
        sql`UPDATE orchestration_v2_projection_messages
          SET payload_json=json_set(payload_json,'$.senderThreadId',${sender}) WHERE message_id=${key}`;
      yield* sentBy(ThreadId.make("orchestrator:peer"));
      expect(yield* note).not.toContain(protocol);
      yield* sentBy(host.id);
      expect(yield* note).toContain(protocol);
      yield* mailbox.report(yield* start("return"), key);
      const secret = "Verified the dialog with computer_screenshot";
      const itemId = yield* item("return", secret, undefined, "final_answer");
      // Labs cleanup drops the node of a finished answer.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id='node:dropped'
        WHERE turn_item_id=${itemId}`;
      yield* finish("return");
      put(lead, finished("return", { runtimeMode: "auto" }));
      const page = (text: string) =>
        mailbox.servePage(host, key, 0, {
          position: 1,
          visibility: "local",
          sourceThreadId: lead,
          itemId,
          runId: RunId.make("return"),
          messageId: null,
          createdBy: "agent",
          creationSource: "provider",
          type: "assistant_message",
          status: "completed",
          title: null,
          text,
          textTruncated: false,
          nextTextOffset: null,
          updatedAt: DateTime.formatIso(at(0)),
        });
      yield* Effect.flip(page(secret));
      const last = yield* page("[withheld]");
      expect(last.evidence).toBe("[withheld]");
      if (!("receiptToken" in last) || !last.receiptToken)
        return yield* Effect.die("Missing receipt");
      expect((yield* mailbox.acknowledge(host, key, last.receiptToken)).reports[0]?.read).toBe(
        true,
      );
      expect(yield* note).not.toContain(protocol);
      yield* assign("second");
      expect(yield* note).toContain(protocol);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("pages only the assigned lead's worker references and rejects a stale cursor", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put } = fixture;
    yield* Effect.gen(function* () {
      const { assign, host, mailbox, start } = yield* reportFixture(fixture);
      const ids = Array.from({ length: 6 }, (_, index) => ThreadId.make("thread:worker-" + index));
      const { key } = yield* assign("six", ...ids);
      const caller = yield* start("inspect");
      const page = yield* mailbox.reports(caller, { key });
      expect(fitsReportPage(page)).toBe(true);
      expect(page.reports[0]?.workers?.map((entry) => entry.threadId)).toEqual(ids.slice(0, 5));
      const cursor = page.reports[0]?.nextWorkerCursor;
      if (!cursor) return yield* Effect.die("Missing worker cursor");
      const tail = yield* mailbox.reports(caller, { key, cursor });
      expect(tail.reports[0]?.workers).toEqual([{ threadId: ids[5] }]);
      expect(tail.reports[0]?.nextWorkerCursor).toBeUndefined();
      expect((yield* mailbox.reports(host, { key })).reports[0]).not.toHaveProperty("workers");
      put(ids[4]!, finished("other", { runtimeMode: "auto", latestRunStopRequested: true }));
      yield* Effect.flip(mailbox.reports(caller, { key, cursor }));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("only a verified Global reissue can repair a missed restart submission", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, reports, input } = fixture;
    yield* Effect.gen(function* () {
      const { host, mailbox, service, sql, start, receive, item, finish, assign } =
        yield* reportFixture(fixture);
      const { key } = yield* assign("original");
      const workerUpdate = yield* start("later-update");
      yield* mailbox.report(workerUpdate, key);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='later-update'`;
      const { shell } = yield* receive(
        "recovered",
        {
          commandId: CommandId.make("command:restart-continuation:later-update"),
          messageId: MessageId.make("message:restart-continuation:later-update"),
        },
        "later-update",
      );
      expect((yield* mailbox.reports(shell, { key })).reports[0]?.resumeRunId).toBe("recovered");
      yield* item("recovered", "Never adopt this answer");
      yield* finish("recovered");
      const unrelated = yield* start("unrelated");
      yield* Effect.flip(mailbox.report(unrelated, key));
      yield* Effect.flip(service.reissueReport(unrelated, key));
      yield* finish("unrelated");
      for (const hold of [
        { latestRunStopRequested: true },
        { snoozedUntil: at(10) },
        {
          limitRecovery: {
            runId: RunId.make("unrelated"),
            autoResume: true,
            resetAt: DateTime.formatIso(at(10)),
          },
        },
        { providerInstanceId: ProviderInstanceId.make("other") },
        { settledOverride: "settled" as const },
      ]) {
        put(lead, finished("unrelated", hold));
        yield* Effect.flip(service.reissueReport(host, key));
      }
      expect(yield* Queue.size(reports)).toBe(0);
      put(lead, finished("unrelated", { runtimeMode: "auto" }));
      yield* sql`UPDATE orchestration_command_receipts SET aggregate_id=${ann}
        WHERE command_id='command:restart-continuation:later-update'`;
      yield* Effect.flip(service.reissueReport(host, key));
      yield* sql`UPDATE orchestration_command_receipts SET aggregate_id=${lead}
        WHERE command_id='command:restart-continuation:later-update'`;
      input.queued = true;
      yield* Effect.flip(service.reissueReport(host, key));
      input.queued = false;
      input.steering = true;
      yield* Effect.flip(service.reissueReport(host, key));
      input.steering = false;
      expect(yield* Queue.size(reports)).toBe(0);
      expect((yield* mailbox.reports(host, { key })).reports[0]?.recovery).toBe("reissue");
      const changeAtCommit = (mutate: Effect.Effect<void>) =>
        Effect.gen(function* () {
          input.beforeCommit = () => mutate;
          yield* Effect.flip(service.reissueReport(host, key));
          input.beforeCommit = () => Effect.void;
          expect(yield* Queue.size(reports)).toBe(0);
        });
      for (const state of [
        { latestRunStopRequested: true },
        { activeRunId: RunId.make("switched") },
        { providerInstanceId: ProviderInstanceId.make("other") },
        {}, // Even an identical-looking shell with a newer source sequence must fail.
      ]) {
        yield* changeAtCommit(Effect.sync(() => put(host.id, { ...host, ...state })));
        put(host.id, host);
      }
      yield* changeAtCommit(Effect.sync(() => put(lead, finished("changed"))));
      put(lead, finished("unrelated", { runtimeMode: "auto" }));
      for (const replacement of [
        ThreadId.make("orchestrator:global:new"),
        ThreadId.make("orchestrator:new"),
      ]) {
        yield* changeAtCommit(
          Effect.gen(function* () {
            yield* insertThread(replacement, { projectId: host.projectId });
            yield* sql`UPDATE orchestration_v2_projection_threads SET created_at='2030-01-01'
            WHERE thread_id=${replacement}`;
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
        );
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id=${replacement}`;
      }
      yield* changeAtCommit(
        sql`UPDATE projection_projects SET archived_at='2026-02-01'`.pipe(
          Effect.asVoid,
          Effect.orDie,
        ),
      );
      yield* sql`UPDATE projection_projects SET archived_at=NULL`;
      yield* changeAtCommit(
        sql`UPDATE orchestration_v2_projection_runs SET status='rolled_back'
        WHERE run_id='original'`.pipe(Effect.asVoid, Effect.orDie),
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='original'`;
      yield* service.reissueReport(host, key);
      const command = yield* Queue.take(reports);
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status,error)
        VALUES (${command.commandId},'thread',${lead},'message.dispatch','2026-01-01',0,'rejected','refused')`;
      expect((yield* mailbox.reports(host, { key })).reports[0]?.recovery).toBe("new_handoff");
      yield* Effect.flip(service.reissueReport(host, key));
      yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id=${command.commandId}`;
      expect(command.threadId).toBe(lead);
      expect(command.commandId).toMatch(/^orchestrator-report-reissue:/);
      const retry = yield* receive("retry", command);
      yield* Effect.flip(service.reissueReport(host, key));
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json=json_set(payload_json,'$.senderThreadId',${ann}) WHERE message_id=${command.messageId}`;
      yield* Effect.flip(mailbox.report(retry.shell, key));
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json=json_set(payload_json,'$.senderThreadId',${host.id}) WHERE message_id=${command.messageId}`;
      yield* item("retry", "Before binding");
      expect((yield* mailbox.reports(host)).reports).toHaveLength(0);
      expect((yield* mailbox.report(retry.shell, key)).runId).toBe("retry");
      const final = yield* item("retry", "Verified project result");
      yield* finish("retry");
      expect((yield* mailbox.reports(host)).reports).toMatchObject([{ key, itemId: final }]);
      expect(yield* Queue.size(reports)).toBe(0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("keeps the last page discoverable until Global acknowledges its exact receipt", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put, reports } = fixture;
    const text = "x".repeat(15_000) + '🌍界"\\\n'.repeat(1_000) + "decisive tail";
    const { host, key, itemId, runId } = yield* Effect.gen(function* () {
      const { host, assign, start, item, finish, mailbox } = yield* reportFixture(fixture);
      const { key } = yield* assign("large");
      const caller = yield* start("return");
      yield* mailbox.report(caller, key);
      const itemId = yield* item("return", text, undefined, "final_answer");
      yield* finish("return");
      put(lead, finished("return", { runtimeMode: "auto" }));
      return { host, key, itemId, runId: RunId.make("return") };
    }).pipe(Effect.provide(layer));

    const download = Effect.fnUntraced(function* (first: boolean) {
      const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
      const inbox = yield* mailbox.reports(host);
      expect(inbox.reports).toMatchObject([{ key, itemId, read: false }]);
      let revision: string | undefined;
      const page = (offset: number) => {
        let end = Math.min(text.length, offset + 3_000);
        if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
        return mailbox.servePage(
          host,
          key,
          offset,
          {
            position: 1,
            visibility: "local",
            sourceThreadId: lead,
            itemId,
            runId,
            messageId: null,
            createdBy: "agent",
            creationSource: "provider",
            type: "assistant_message",
            status: "completed",
            title: null,
            text: text.slice(offset, end),
            textTruncated: end < text.length,
            nextTextOffset: end < text.length ? end : null,
            updatedAt: DateTime.formatIso(at(0)),
          },
          offset ? revision : undefined,
        );
      };
      if (first) yield* Effect.flip(page(100));
      let answer = "";
      while (answer.length < text.length) {
        const result = yield* page(answer.length);
        if (!answer) {
          revision = result.revision;
          expect(revision).toMatch(/^[a-f0-9]{32}$/);
          if (first) yield* Effect.flip(page(result.evidence.length + 1));
          yield* Effect.flip(mailbox.acknowledge(host, key, "no-token"));
          expect(yield* page(0)).toEqual(result);
        }
        expect(result.revision).toBe(revision);
        expect(fitsReportPage(result)).toBe(true);
        expect(result.evidence.length).toBeGreaterThan(0);
        answer += result.evidence;
        if (result.nextOffset === null) {
          expect(answer).toBe(text);
          if (!("receiptToken" in result) || !result.receiptToken)
            return yield* Effect.die("Final page has no receipt");
          expect(result.receiptToken).toMatch(/^[a-f0-9]{32}$/);
          return result.receiptToken;
        }
        expect(result.nextOffset).toBe(answer.length);
        expect(result).not.toHaveProperty("receiptToken");
        expect((yield* mailbox.reports(host)).reports[0]?.read).toBe(false);
      }
      return yield* Effect.die("Missing final page");
    });
    // Lose the last tool response, restart the services, and rediscover without a saved key.
    const lost = yield* download(true).pipe(Effect.provide(layer));
    const received = yield* download(false).pipe(Effect.provide(layer));
    expect(received).toBe(lost);
    const acknowledge = Effect.gen(function* () {
      const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
      yield* Effect.flip(mailbox.acknowledge(host, key, "wrong"));
      put(lead, finished("return", { latestRunStopRequested: true }));
      yield* Effect.flip(mailbox.acknowledge(host, key, received));
      put(lead, finished("return", { runtimeMode: "auto" }));
      expect((yield* mailbox.acknowledge(host, key, received)).reports[0]?.read).toBe(true);
      expect((yield* mailbox.reports(host)).reports).toHaveLength(0);
      expect((yield* mailbox.reports(host, { history: true })).reports[0]?.itemId).toBe(itemId);
    });
    yield* acknowledge.pipe(Effect.provide(layer));
    // Lose the acknowledgement response as well.
    yield* acknowledge.pipe(Effect.provide(layer));
    const { fresh, stale, rewrite } = yield* Effect.gen(function* () {
      const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
      const sql = yield* SqlClient.SqlClient;
      const fresh = { ...host, ...working("next-global") };
      put(host.id, fresh);
      yield* Effect.flip(mailbox.acknowledge(host, key, received));
      expect((yield* mailbox.acknowledge(fresh, key, received)).reports[0]?.read).toBe(true);
      const original = fixture.timeline.get(itemId);
      if (original?.type !== "assistant_message") return yield* Effect.die("Missing answer");
      const rewrite = Effect.fnUntraced(function* (value: string) {
        fixture.timeline.set(itemId, { ...original, text: value });
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json=json_set(payload_json,'$.text',${value}) WHERE turn_item_id=${itemId}`;
      });
      const read = (value: string, offset: number, more: boolean, revision?: string) =>
        mailbox.servePage(
          fresh,
          key,
          offset,
          {
            position: 1,
            visibility: "local",
            sourceThreadId: lead,
            itemId,
            runId,
            messageId: null,
            createdBy: "agent",
            creationSource: "provider",
            type: "assistant_message",
            status: "completed",
            title: null,
            text: value,
            textTruncated: more,
            nextTextOffset: more ? offset + value.length : null,
            updatedAt: DateTime.formatIso(at(0)),
          },
          revision,
        );
      yield* rewrite("old text");
      yield* Effect.flip(mailbox.acknowledge(fresh, key, received));
      expect((yield* mailbox.reports(fresh)).reports).toMatchObject([{ itemId, read: false }]);
      const a = yield* read("old ", 0, true);
      yield* mailbox.readTarget(fresh, key, 4, a.revision);
      yield* rewrite("new text");
      yield* Effect.flip(read("text", 4, false, a.revision));
      // Reader B restores the shared high-water mark. Drop its response before A resumes.
      yield* read("new ", 0, true);
      const stale = yield* Effect.flip(read("text", 4, false, a.revision));
      expect(stale.message).toContain("offset zero");
      yield* Effect.flip(mailbox.readTarget(fresh, key, 4, a.revision));
      yield* Effect.flip(read("text", 4, false));
      yield* Effect.flip(read("old text", 0, false));
      expect((yield* mailbox.reports(fresh)).reports[0]?.read).toBe(false);
      return { fresh, stale: a.revision, rewrite };
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const { handoffReports: mailbox } = yield* Orchestrators.OrchestratorService;
      const sql = yield* SqlClient.SqlClient;
      const read = (offset: number, revision?: string) =>
        mailbox.servePage(
          fresh,
          key,
          offset,
          {
            position: 1,
            visibility: "local",
            sourceThreadId: lead,
            itemId,
            runId,
            messageId: null,
            createdBy: "agent",
            creationSource: "provider",
            type: "assistant_message",
            status: "completed",
            title: null,
            text: offset ? "text" : "new ",
            textTruncated: !offset,
            nextTextOffset: offset ? null : 4,
            updatedAt: DateTime.formatIso(at(0)),
          },
          revision,
        );
      yield* Effect.flip(read(4, stale));
      const first = yield* read(0);
      expect(first.revision).not.toBe(stale);
      yield* Effect.flip(mailbox.acknowledge(fresh, key, first.revision));
      const last = yield* read(4, first.revision);
      expect(first.evidence + last.evidence).toBe("new text");
      expect(yield* read(4, first.revision)).toEqual(last);
      if (!("receiptToken" in last) || !last.receiptToken)
        return yield* Effect.die("Missing receipt");
      expect(last.receiptToken).not.toEqual(received);
      yield* mailbox.acknowledge(fresh, key, last.receiptToken);
      expect((yield* mailbox.acknowledge(fresh, key, last.receiptToken)).reports[0]?.read).toBe(
        true,
      );
      const replace = Effect.fnUntraced(function* (text: string) {
        const item = fixture.timeline.get(itemId);
        if (item?.type !== "assistant_message") return yield* Effect.die("Missing answer");
        fixture.timeline.set(itemId, { ...item, text });
        yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
          (turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
          SELECT turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,json_set(payload_json,'$.text',${text})
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id=${itemId}`;
      });
      yield* replace("new text");
      expect((yield* mailbox.reports(fresh)).reports).toEqual([]);
      yield* replace("alt text");
      expect((yield* mailbox.reports(fresh)).reports[0]?.read).toBe(false);
      yield* Effect.flip(read(4, first.revision));
      yield* Effect.flip(mailbox.acknowledge(fresh, key, last.receiptToken));
      yield* rewrite("new tail");
      yield* Effect.flip(mailbox.acknowledge(fresh, key, last.receiptToken));
      expect((yield* mailbox.reports(fresh)).reports[0]?.read).toBe(false);
    }).pipe(Effect.provide(layer));
    expect(yield* Queue.size(reports)).toBe(0);
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("pages a busy check-in and discovers a late acceptance on the next fresh scan", () =>
  Effect.gen(function* () {
    const fixture = yield* setup;
    const { layer, put } = fixture;
    yield* Effect.gen(function* () {
      const { host, service, assign, start, item, finish, mailbox, sql } =
        yield* reportFixture(fixture);
      const deliver = Effect.fnUntraced(function* (index: number) {
        const { key } = yield* assign(`request-${index}`);
        const run = `return-${index}`;
        yield* mailbox.report(yield* start(run), key);
        yield* item(run, `Answer ${index}`);
        yield* finish(run);
        put(lead, finished(run, { runtimeMode: "auto" }));
        return key;
      });
      const keys: string[] = [];
      for (let i = 0; i < 12; i++) keys.unshift(yield* deliver(i));
      const first = yield* mailbox.reports(host);
      expect(first.nextCursor).toBeTruthy();
      expect(fitsReportPage(first)).toBe(true);
      const seen = first.reports.map(({ key }) => key);
      const late = yield* deliver(12);
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at='2026-02-01'
        WHERE run_id='return-12'`;
      let cursor = first.nextCursor;
      while (cursor !== null) {
        const page = yield* mailbox.reports(host, { cursor });
        expect(fitsReportPage(page)).toBe(true);
        if (page.nextCursor) expect(page.nextCursor < cursor).toBe(true);
        seen.push(...page.reports.map(({ key }) => key));
        cursor = page.nextCursor;
      }
      expect(seen).toEqual(keys);
      expect((yield* mailbox.reports(host)).reports[0]?.key).toBe(late);

      const ids = [ann, bob];
      for (const id of ids) {
        yield* insertThread(id, {
          projectId: host.projectId,
          title: "Oversize " + "界".repeat(id === ann ? 850 : 3_000),
        });
        put(id, working("busy-" + id, { stage: "building" }));
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET updated_at='2026-02-01'
        WHERE thread_id IN (${ann}, ${bob})`;
      const work = (offset: number) =>
        service.status(
          { orchestratorThreadId: host.id, query: "", offset },
          false,
          undefined,
          (page) => fitsReportPage({ work: page, reportsUnavailable: true }),
        );
      const page = yield* work(0);
      expect(page.items.map(({ threadId }) => threadId)).toEqual([ann]);
      expect(page.nextOffset).toBe(1);
      expect(fitsReportPage({ work: page, reportsDeferred: true })).toBe(true);
      expect(fitsReportPage({ work: page, ...first })).toBe(false);
      expect((yield* work(1)).items.map(({ threadId }) => threadId)).toEqual([bob]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(layerPlatform)),
);
