import {
  CommandId,
  HubConfig,
  HubError,
  HubTask,
  isOrchestratorThreadId,
  isProviderAvailable,
  isRuntimeModeAbove,
  ORCHESTRATOR_THREAD_PREFIX,
  ProjectId,
  ProviderInteractionMode,
  resolveProjectProviderInstanceEnabled,
  RuntimeMode,
  MessageId,
  ThreadId,
  type HubDocumentAction,
  type HubDocumentResult,
  type HubSnapshot,
  type HubTaskAction,
  type HubTaskBucket,
  type HubTaskPageRequest,
  type HubTasksPage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { ChildProcessSpawner } from "effect/process";

import { ServerConfig } from "../config.ts";

import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  type DispatchModes,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as HubDocuments from "./HubDocuments.ts";

import {
  WORKER_START_TIMEOUT as START_TIMEOUT,
  WORKER_IDLE_TIMEOUT as IDLE_TIMEOUT,
  WORKER_NUDGE_TIMEOUT as NUDGE_TIMEOUT,
  WORKER_RECOVERY_LIMIT as RECOVERY_LIMIT,
  workerToolTypes,
  legacyHubWorkerModeCeiling,
} from "../orchestration-v2/workerHealth.ts";

const HubModes = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});

const capModes = (modes: DispatchModes, ceiling: DispatchModes): DispatchModes => ({
  runtimeMode: isRuntimeModeAbove(modes.runtimeMode, ceiling.runtimeMode)
    ? ceiling.runtimeMode
    : modes.runtimeMode,
  interactionMode: ceiling.interactionMode === "plan" ? "plan" : modes.interactionMode,
});

const StoredHubTask = Schema.Struct({
  ...HubTask.fields,
  // Old rows have no recorded actor; only an explicit null marks work authorized by a user.
  modeCeiling: Schema.optional(Schema.NullOr(HubModes)),
  launchModes: Schema.optional(HubModes),
  launchId: Schema.optional(Schema.String),
  workMessageId: Schema.optional(MessageId),
  operation: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["nudge", "recover", "stop"]),
      id: Schema.String,
      delivered: Schema.Boolean,
      queued: Schema.optional(Schema.Boolean),
      userStop: Schema.optional(Schema.Boolean),
    }),
  ),
});
type StoredHubTask = typeof StoredHubTask.Type;

const taskModes = (coordinator: DispatchModes, task: StoredHubTask): DispatchModes => {
  const ceiling =
    task.modeCeiling === null
      ? { runtimeMode: coordinator.runtimeMode, interactionMode: coordinator.interactionMode }
      : capModes(coordinator, task.modeCeiling ?? legacyHubWorkerModeCeiling);
  return task.launchModes === undefined ? ceiling : capModes(ceiling, task.launchModes);
};

const modeBlockedMessage =
  "The worker's modes exceed this task's limits. Lower its modes before retrying, or stop it from the worker thread.";

const originalMessageId = (threadId: ThreadId) => MessageId.make(`hub-message:${threadId}`);
const retryMessageId = (task: StoredHubTask) =>
  MessageId.make(`hub-retry:${task.workerThreadId}:${task.operation?.id}`);
const interruptReason = (operation: StoredHubTask["operation"]) =>
  operation === undefined
    ? null
    : `Hub worker ${operation.kind === "stop" ? "stop" : "recovery"} (${operation.id})`;

const isTaskTimestamp = Schema.is(HubTask.fields.updatedAt);
const StoredHubConfig = Schema.Struct({ ...HubConfig.fields, projectId: ProjectId });
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredHubConfig));
const decodeTask = Schema.decodeUnknownEffect(Schema.fromJsonString(HubTask));
const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(StoredHubConfig));
const decodeStoredTask = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredHubTask));
const encodeTask = Schema.encodeEffect(Schema.fromJsonString(StoredHubTask));

const firstUsableModel = (
  providers: ReadonlyArray<ServerProvider>,
  settings: Settings,
  projectId: ProjectId,
) => {
  for (const provider of providers) {
    const models = provider.models.filter((model) => !model.isCustom);
    const model = models.find((model) => model.isDefault) ?? models[0] ?? provider.models[0];
    if (
      model !== undefined &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider) &&
      resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
    ) {
      return { instanceId: provider.instanceId, model: model.slug };
    }
  }
  return null;
};

const TASK_PAGE_SIZE = 16;
const taskBuckets = [
  "running",
  "waiting_on_user",
  "queued",
  "todo",
  "settled",
] as const satisfies ReadonlyArray<HubTaskBucket>;

type TaskPageRow = {
  readonly ordinal: number;
  readonly task: string;
  readonly updatedAt: string;
};

type TaskRow = {
  readonly task: string;
  readonly launchPrompt: string | null;
  readonly healthCheckAt: number | null;
  readonly lastActivityAt: number | null;
};

type StoredTask = Omit<TaskRow, "task"> & {
  readonly task: StoredHubTask;
  readonly previous: TaskRow;
};

export class HubService extends Context.Service<
  HubService,
  {
    /** The project's orchestrator chat, created if it has none. Starts no turn. */
    readonly open: (projectId: ProjectId) => Effect.Effect<ThreadId, HubError>;
    readonly get: (id: ThreadId) => Effect.Effect<HubSnapshot, HubError>;
    readonly subscribe: (id: ThreadId) => Stream.Stream<HubSnapshot, HubError>;
    readonly tasksPage: (
      id: ThreadId,
      page: HubTaskPageRequest,
    ) => Effect.Effect<HubTasksPage, HubError>;
    readonly configure: (id: ThreadId, config: HubConfig) => Effect.Effect<HubSnapshot, HubError>;
    readonly task: (
      id: ThreadId,
      change: HubTaskAction,
      callerCeiling?: DispatchModes,
    ) => Effect.Effect<HubSnapshot, HubError>;
    readonly readDocuments: (
      id: ThreadId,
      change: HubDocumentAction,
    ) => Effect.Effect<HubDocumentResult, HubError>;
    readonly writeDocument: (
      id: ThreadId,
      change: HubDocumentAction,
    ) => Effect.Effect<HubDocumentResult, HubError>;
  }
>()("t3/hubs/HubService") {}

const date = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const isHubError = Schema.is(HubError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig;
  const documentContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const changed = yield* PubSub.sliding<ThreadId>(64);
  const wake = yield* Queue.dropping<void>(1);
  const lock = yield* Semaphore.make(1);
  const documentLock = yield* Semaphore.make(1);

  const publicError =
    (message: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((cause) =>
          isHubError(cause) ? Effect.void : Effect.logWarning(message, { cause }),
        ),
        Effect.mapError((cause) => (isHubError(cause) ? cause : new HubError({ message }))),
      );

  const coordinator = Effect.fn("HubService.coordinator")(function* (id: ThreadId) {
    const thread = yield* threads.getThreadShell(id);
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      !isOrchestratorThreadId(thread.id)
    ) {
      return yield* new HubError({ message: "This is not a project's orchestrator chat." });
    }
    return thread;
  });

  const configFor = Effect.fn("HubService.configFor")(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly config: string }>`
      SELECT config FROM coordinator_hubs WHERE thread_id = ${id}
    `;
    return row === undefined ? null : yield* decodeConfig(row.config);
  });

  const requireConfig = Effect.fn("HubService.requireConfig")(function* (id: ThreadId) {
    const config = yield* configFor(id);
    if (config === null)
      return yield* new HubError({ message: "Open the orchestrator from its project first." });
    return config;
  });

  const documents = (projectId: ProjectId, change: HubDocumentAction) =>
    HubDocuments.access(stateDir, projectId, change).pipe(Effect.provide(documentContext));

  // The project folder may sit on a feature branch, so workers start from the default branch.
  const workerWorkspace = Effect.fn("HubService.workerWorkspace")(function* (projectId: ProjectId) {
    const { newWorktreesStartFromOrigin } = yield* projectDefaults(projectId);
    if (yield* launches.isNonGitProject(projectId)) {
      // A plain folder can still hold repositories to check out; one that holds none is shared.
      const workspaceStrategy = {
        type: "worktree",
        baseRef: "HEAD",
        startFromOrigin: newWorktreesStartFromOrigin,
      } as const;
      return yield* launches.checkWorktreeBase({ projectId, workspaceStrategy }).pipe(
        Effect.as(workspaceStrategy),
        Effect.orElseSucceed(() => ({ type: "root" }) as const),
      );
    }
    const project = yield* projects.getById(projectId);
    const cwd = Option.getOrUndefined(project)?.workspaceRoot;
    if (cwd === undefined) return yield* new HubError({ message: "This project is unavailable." });
    const remote = yield* git.resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
    let branch =
      remote === null
        ? null
        : yield* git.resolveDefaultBranchName(cwd, remote).pipe(Effect.orElseSucceed(() => null));
    // A single-branch clone may not record the remote's default branch.
    if (remote !== null && branch === null && newWorktreesStartFromOrigin) {
      branch = yield* git
        .queryDefaultBranchName(cwd, remote)
        .pipe(Effect.orElseSucceed(() => null));
    }
    return branch === null
      ? ({ type: "worktree", baseRef: "HEAD", startFromOrigin: false } as const)
      : ({
          type: "worktree",
          baseRef: `${remote}/${branch}`,
          startFromOrigin: newWorktreesStartFromOrigin,
        } as const);
  });

  const projectDefaults = Effect.fn("HubService.projectDefaults")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId);
    if (Option.isNone(project)) {
      return yield* new HubError({ message: "This project is unavailable." });
    }
    const settings = yield* serverSettings.getSettings;
    return resolveProjectSettings(settings, projectId, project.value).settings;
  });

  const taskPage = Effect.fn("HubService.taskPage")(function* (
    id: ThreadId,
    page: HubTaskPageRequest,
  ) {
    const bucket = page.bucket;
    const settled = bucket === "settled";
    let seek = sql``;
    if (page.cursor !== undefined) {
      const [cursorBucket, ordinalText, updatedAt, extra] = page.cursor.split("|");
      const ordinal = Number(ordinalText);
      if (
        cursorBucket !== bucket ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        updatedAt === undefined ||
        (settled ? !isTaskTimestamp(updatedAt) : updatedAt !== "") ||
        extra !== undefined
      ) {
        return yield* new HubError({ message: "Invalid Hub task cursor." });
      }
      seek = settled
        ? sql`AND (json_extract(task, '$.updatedAt'), ordinal) < (${updatedAt}, ${ordinal})`
        : sql`AND ordinal > ${ordinal}`;
    }
    const condition =
      bucket === "running"
        ? sql`state IN ('dispatching', 'working')`
        : settled
          ? sql`state IN ('completed', 'failed', 'cancelled')`
          : sql`state = ${bucket}`;
    const order = settled
      ? sql`json_extract(task, '$.updatedAt') DESC, ordinal DESC`
      : sql`ordinal`;
    const rows = yield* sql<TaskPageRow>`
      SELECT ordinal, task, json_extract(task, '$.updatedAt') AS updatedAt
      FROM coordinator_hub_tasks
      WHERE coordinator_thread_id = ${id} AND ${condition} ${seek}
      ORDER BY ${order}
      LIMIT ${TASK_PAGE_SIZE + 1}
    `;
    const visible = rows.slice(0, TASK_PAGE_SIZE);
    const last = rows.length > TASK_PAGE_SIZE ? visible.at(-1) : undefined;
    return {
      rows: visible,
      nextCursor:
        last === undefined ? null : `${bucket}|${last.ordinal}|${settled ? last.updatedAt : ""}`,
    };
  });

  const tasksPage = Effect.fn("HubService.tasksPage")(function* (
    id: ThreadId,
    page: HubTaskPageRequest,
  ) {
    yield* coordinator(id);
    const { rows, nextCursor } = yield* taskPage(id, page);
    const tasks = yield* Effect.forEach(rows, ({ task }) => decodeTask(task));
    return { tasks, nextCursor } satisfies HubTasksPage;
  }, publicError("Could not read Hub tasks."));

  const snapshot = Effect.fn("HubService.snapshot")(function* (id: ThreadId) {
    const config = yield* configFor(id);
    if (config === null)
      return { coordinatorThreadId: id, config, tasks: [] } satisfies HubSnapshot;
    const nextTaskCursors: Record<HubTaskBucket, string | null> = {
      running: null,
      waiting_on_user: null,
      queued: null,
      todo: null,
      settled: null,
    };
    const visible: TaskPageRow[] = [];
    for (const bucket of taskBuckets) {
      const { rows, nextCursor } = yield* taskPage(id, { bucket });
      nextTaskCursors[bucket] = nextCursor;
      visible.push(...rows);
    }
    const tasks = yield* Effect.forEach(
      visible.sort((left, right) => left.ordinal - right.ordinal),
      ({ task }) => decodeTask(task),
    );
    return { coordinatorThreadId: id, config, tasks, nextTaskCursors } satisfies HubSnapshot;
  }, sql.withTransaction);

  const notify = Effect.fn("HubService.notify")(function* (id: ThreadId) {
    yield* PubSub.publish(changed, id);
    yield* Queue.offer(wake, undefined);
  });

  const get = Effect.fn("HubService.get")(function* (id: ThreadId) {
    yield* coordinator(id);
    return yield* snapshot(id);
  }, publicError("Could not read the Hub."));

  const open = Effect.fn("HubService.open")(
    function* (projectId: ProjectId) {
      const [row] = yield* sql<{ readonly id: ThreadId; readonly config: string }>`
        SELECT thread_id AS id, config FROM coordinator_hubs
        WHERE json_extract(config, '$.projectId') = ${projectId}
      `;
      const existing = row === undefined ? null : yield* threads.getThreadShell(row.id);
      if (existing !== null && existing.deletedAt === null) {
        if (existing.archivedAt !== null) {
          yield* threads.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(`orchestrator-unarchive:${yield* randomUuidV4}`),
            threadId: existing.id,
          });
        }
        return existing.id;
      }

      const defaults = yield* projectDefaults(projectId);
      const available = yield* providers.getProviders;
      const { selection } = resolveNewThreadModelSelection({
        defaultSelection:
          defaults.defaultModelSelection ?? firstUsableModel(available, defaults, projectId),
        fallbackSelection: defaults.fallbackModelSelection,
        providers: available,
        settings: defaults,
        projectId,
        now: yield* Clock.currentTimeMillis,
      });
      if (selection == null) {
        return yield* new HubError({
          message: "Set up a provider in Settings before opening the orchestrator.",
        });
      }
      const id = ThreadId.make(`${ORCHESTRATOR_THREAD_PREFIX}${yield* randomUuidV4}`);
      const config =
        row?.config ??
        (yield* encodeConfig({ projectId, concurrency: 3, instructions: "", paused: false }));
      // Tasks belong to the project, so a deleted chat's replacement takes them over. Saved before
      // the launch: a crash in between leaves no unowned chat, and the next open starts over.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO coordinator_hubs (thread_id, config) VALUES (${id}, ${config})`;
          if (row === undefined) return;
          yield* sql`
            UPDATE coordinator_hub_tasks SET coordinator_thread_id = ${id}
            WHERE coordinator_thread_id = ${row.id}
          `;
          yield* sql`DELETE FROM coordinator_hubs WHERE thread_id = ${row.id}`;
        }),
      );
      yield* launches.launch({
        commandId: CommandId.make(`orchestrator-open:${id}`),
        threadId: id,
        projectId,
        title: "Orchestrator",
        titleRenamed: true,
        modelSelection: selection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      });
      yield* notify(id);
      return id;
    },
    lock.withPermits(1),
    publicError("Could not open the project's orchestrator."),
  );

  const configure = Effect.fn("HubService.configure")(
    function* (id: ThreadId, config: HubConfig) {
      yield* coordinator(id);
      const { projectId } = yield* requireConfig(id);
      const encoded = yield* encodeConfig({ ...config, projectId });
      yield* sql`UPDATE coordinator_hubs SET config = ${encoded} WHERE thread_id = ${id}`;
      yield* notify(id);
      return yield* snapshot(id);
    },
    lock.withPermits(1),
    publicError("Could not configure the orchestrator."),
  );

  const save = Effect.fn("HubService.save")(function* (id: ThreadId, row: StoredTask) {
    const encoded = yield* encodeTask(row.task);
    const [saved] = yield* sql`
      UPDATE coordinator_hub_tasks
      SET state = ${row.task.state}, task = ${encoded}, launch_prompt = ${row.launchPrompt},
          health_check_at = ${row.healthCheckAt}, last_activity_at = ${row.lastActivityAt}
      WHERE coordinator_thread_id = ${id} AND task_key = ${row.task.key}
        AND task = ${row.previous.task} AND health_check_at IS ${row.previous.healthCheckAt}
        AND last_activity_at IS ${row.previous.lastActivityAt}
      RETURNING ordinal
    `;
    if (saved === undefined) return null;
    yield* PubSub.publish(changed, id);
    return { ...row, previous: { ...row, task: encoded } };
  });

  const changeTask = Effect.fn("HubService.changeTask")(
    function* (id: ThreadId, change: HubTaskAction, callerCeiling?: DispatchModes) {
      const thread = yield* coordinator(id);
      yield* requireConfig(id);
      const now = yield* Clock.currentTimeMillis;
      const key = "task" in change ? change.task.key : change.key;
      const [row] = yield* sql<TaskRow>`
        SELECT task, launch_prompt AS launchPrompt,
               health_check_at AS healthCheckAt, last_activity_at AS lastActivityAt
        FROM coordinator_hub_tasks WHERE coordinator_thread_id = ${id} AND task_key = ${key}
      `;
      if (change.action === "add") {
        if (row !== undefined) return yield* snapshot(id);
        yield* threads
          .assertProviderInstanceEnabled({
            projectId: thread.projectId,
            commandId: CommandId.make(`hub-admit:${yield* randomUuidV4}`),
            instanceId: change.task.modelSelection.instanceId,
          })
          .pipe(
            Effect.mapError(
              () =>
                new HubError({ message: "The selected provider is unavailable in this project." }),
            ),
          );
        const task: StoredHubTask = {
          ...change.task,
          modeCeiling: callerCeiling === undefined ? null : capModes(thread, callerCeiling),
          state: change.enqueue ? "queued" : "todo",
          workerThreadId: ThreadId.make(`hub-worker:${yield* randomUuidV4}`),
          runId: null,
          recoveryAttempts: 0,
          statusDetail: null,
          updatedAt: date(now),
        };
        const encoded = yield* encodeTask(task);
        yield* sql`
          INSERT INTO coordinator_hub_tasks (coordinator_thread_id, task_key, state, task)
          VALUES (${id}, ${key}, ${task.state}, ${encoded})
          ON CONFLICT (coordinator_thread_id, task_key) DO NOTHING
        `;
      } else {
        if (row === undefined) return yield* new HubError({ message: "Unknown Hub task key." });
        const storedTask = yield* decodeStoredTask(row.task);
        const task: StoredHubTask =
          callerCeiling === undefined || change.action === "cancel"
            ? storedTask
            : {
                ...storedTask,
                modeCeiling: capModes(taskModes(thread, storedTask), callerCeiling),
              };
        if (task.state === "queued" && (change.action === "queue" || change.action === "retry"))
          return yield* snapshot(id);
        if (task.state === "cancelled" && (change.action === "cancel" || change.action === "stop"))
          return yield* snapshot(id);

        const retry =
          change.action === "retry" ||
          (change.action === "queue" && task.state === "waiting_on_user" && task.runId === null);
        const stop = change.action === "stop";
        if (retry || stop) {
          if (!task.stalled && task.operation?.kind === (retry ? "recover" : "stop"))
            return yield* snapshot(id);
          if (task.state !== "waiting_on_user" || !(task.stalled ?? task.runId === null)) {
            return yield* new HubError({
              message: "Only a stalled task can be retried or stopped.",
            });
          }
          const { worker, run, otherWork } = yield* observe(task);
          if (worker !== null) {
            if (
              (!stop || callerCeiling !== undefined) &&
              exceededDispatchModeLimit(taskModes(thread, task), worker)
            ) {
              return yield* new HubError({ message: modeBlockedMessage });
            }
            if (
              run === undefined ||
              otherWork ||
              worker.latestRunId !== run.id ||
              worker.latestUserAuthoredMessageAt != null ||
              worker.pendingRuntimeRequest !== null
            ) {
              return yield* new HubError({ message: "Manage this worker from its thread." });
            }
            const { toolRunning, startedModes } = yield* inspectRun(worker.id, run, task.operation);
            if (
              (!stop || callerCeiling !== undefined) &&
              !ThreadManagement.isTerminalRunStatus(run.status) &&
              startedModes !== undefined &&
              exceededDispatchModeLimit(taskModes(thread, task), startedModes)
            ) {
              return yield* new HubError({ message: modeBlockedMessage });
            }
            if (
              toolRunning ||
              (worker.pendingBackgroundTasks?.length ?? 0) > 0 ||
              worker.blockedOnThreadWait === true ||
              (worker.latestRunStopRequested && !ThreadManagement.isTerminalRunStatus(run.status))
            ) {
              return yield* new HubError({ message: "The worker still has work in progress." });
            }
          }
          yield* save(id, {
            ...row,
            previous: row,
            lastActivityAt: null,
            healthCheckAt: worker === null ? null : now + START_TIMEOUT,
            task: {
              ...task,
              state: worker === null ? (retry ? "queued" : "cancelled") : "dispatching",
              ...(worker === null && retry
                ? { launchId: yield* randomUuidV4, launchModes: taskModes(thread, task) }
                : {}),
              operation:
                worker === null
                  ? undefined
                  : {
                      kind: retry ? "recover" : "stop",
                      userStop: stop && callerCeiling === undefined,
                      queued: run?.status === "queued",
                      id: yield* randomUuidV4,
                      delivered:
                        run !== undefined && ThreadManagement.isTerminalRunStatus(run.status),
                    },
              runId: run?.id ?? null,
              recoveryAttempts: retry ? 0 : task.recoveryAttempts,
              stalled: false,
              statusDetail: null,
              updatedAt: date(now),
            },
          });
          yield* notify(id);
          return yield* snapshot(id);
        }
        if (task.state !== "todo" && task.state !== "queued") {
          return yield* new HubError({
            message: "Manage an already dispatched task from its worker thread.",
          });
        }
        const updated: StoredHubTask = {
          ...task,
          ...(change.action === "edit" ? change.task : {}),
          state:
            change.action === "queue"
              ? "queued"
              : change.action === "cancel"
                ? "cancelled"
                : task.state,
          statusDetail: null,
          updatedAt: date(now),
        };
        // A retried launch keeps the exact original input so its command receipt can replay.
        if (change.action === "edit" && row.launchPrompt !== null) {
          return yield* new HubError({
            message: "This task already attempted to launch. Use a new key for a different brief.",
          });
        }
        yield* save(id, { ...row, previous: row, task: updated });
      }
      yield* notify(id);
      return yield* snapshot(id);
    },
    lock.withPermits(1),
    publicError("Could not change the Hub task."),
  );

  const launch = Effect.fn("HubService.launch")(function* (
    thread: OrchestrationV2ThreadShell,
    row: StoredTask,
  ) {
    const { task, launchPrompt } = row;
    if (launchPrompt === null) return;
    const commandId = CommandId.make(
      `hub-dispatch:${task.workerThreadId}${task.launchId === undefined ? "" : `:${task.launchId}`}`,
    );
    yield* threads.assertProviderInstanceEnabled({
      projectId: thread.projectId,
      commandId,
      instanceId: task.modelSelection.instanceId,
    });
    const limits = taskModes(thread, task);
    const modes = task.launchModes ?? limits;
    if (exceededDispatchModeLimit(limits, modes)) {
      return yield* new HubError({ message: modeBlockedMessage });
    }
    const workspaceStrategy = yield* workerWorkspace(thread.projectId);
    yield* launches
      .launch({
        commandId,
        threadId: task.workerThreadId,
        projectId: thread.projectId,
        title: task.title,
        titleRenamed: true,
        modelSelection: task.modelSelection,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
        workspaceStrategy,
        createdBy: "agent",
        creationSource: "server",
        initialMessage: {
          messageId: originalMessageId(task.workerThreadId),
          senderThreadId: thread.id,
          text: launchPrompt,
          attachments: [],
        },
      })
      .pipe(Effect.provideService(DispatchModeLimit, limits));
  });

  const deliverLaunch = (thread: OrchestrationV2ThreadShell, row: StoredTask) =>
    launch(thread, row).pipe(
      Effect.catch((cause) => Effect.logWarning("Hub worker delivery failed", { cause })),
    );

  const observe = Effect.fn("HubService.observe")(function* (task: StoredHubTask) {
    const id = task.workerThreadId;
    const sequence = yield* threads.getThreadEventSequence(id);
    const worker = yield* threads.getThreadShell(id);
    if (worker === null || worker.deletedAt !== null) return { worker, sequence };
    const records = yield* threads.getThreadRecords(id, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
      latestRunLimit: 2,
    });
    const messageId = task.workMessageId ?? originalMessageId(id);
    const resendId = task.operation?.kind === "recover" ? retryMessageId(task) : null;
    const replacement =
      resendId === null ? undefined : records.runs.find((run) => run.userMessageId === resendId);
    const run = records.runs.find((run) => run.userMessageId === messageId);
    const otherWork = records.runs.some(
      (candidate) =>
        candidate.id !== run?.id && !ThreadManagement.isTerminalRunStatus(candidate.status),
    );
    return { worker, run, replacement, sequence, otherWork };
  });

  const inspectRun = Effect.fn("HubService.inspectRun")(function* (
    id: ThreadId,
    run: OrchestrationV2Run,
    operation: StoredHubTask["operation"],
  ) {
    const { turnItems, attempts } = yield* threads.getThreadRecords(id, ["turnItems", "attempts"], {
      attemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      turnItemRunIds: [run.id],
      turnItemTypes: [
        ...workerToolTypes,
        "assistant_message",
        "reasoning",
        "run_interrupt_request",
      ],
    });
    const ownInterrupt = turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" && item.message === interruptReason(operation),
    );
    const toolRunning = turnItems.some(
      (item) =>
        item.type !== "assistant_message" &&
        item.type !== "reasoning" &&
        item.type !== "run_interrupt_request" &&
        (item.status === "pending" || item.status === "running" || item.status === "waiting"),
    );
    const activity = turnItems.reduce(
      (latest, item) =>
        item.type === "run_interrupt_request"
          ? latest
          : Math.max(latest, DateTime.toEpochMillis(item.updatedAt)),
      DateTime.toEpochMillis(run.workStartedAt ?? run.startedAt ?? run.requestedAt),
    );
    const startedModes = attempts.find(
      (attempt) => attempt.id === run.activeAttemptId,
    )?.startedModes;
    return { ownInterrupt, toolRunning, activity, startedModes };
  });

  // Sent before the new state is saved, under an id from the old one, so a crash in between
  // repeats the same command instead of losing the report.
  const report = Effect.fn("HubService.report")(
    function* (
      thread: OrchestrationV2ThreadShell,
      task: StoredHubTask,
      state: HubTask["state"],
      detail: string | null,
      started: boolean,
    ) {
      const worker = started
        ? formatThreadLink({ environmentId: null, threadId: task.workerThreadId }, task.title)
        : `"${task.title}"`;
      const id = `orchestrator-report:${task.workerThreadId}:${task.updatedAt}:${state}`;
      yield* threads.sendToThread({
        projectId: thread.projectId,
        threadId: thread.id,
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        text: [
          `Task ${worker} (key ${task.key}) is now ${state}.`,
          detail,
          started
            ? "Read its thread for the result, then continue or report to the user."
            : "Its worker never started. Tell the user what it needs.",
        ]
          .filter(Boolean)
          .join(" "),
        attachments: [],
        mode: "queue",
        ...(started ? { senderThreadId: task.workerThreadId } : {}),
        createdBy: "agent",
        creationSource: "server",
      });
    },
    Effect.catch((cause) => Effect.logWarning("Could not report to the orchestrator", { cause })),
  );

  const reconcileTask = Effect.fn("HubService.reconcileTask")(function* (
    thread: OrchestrationV2ThreadShell,
    row: StoredTask,
    now: number,
  ) {
    const { task } = row;
    const { operation } = task;
    if (task.stalled && task.runId === null) return false;
    const { worker, run, replacement, sequence, otherWork } = yield* observe(task);
    const update = Effect.fnUntraced(function* (
      patch: Partial<StoredHubTask>,
      healthCheckAt: number | null,
      lastActivityAt: number | null = row.lastActivityAt,
    ) {
      const state = patch.state ?? task.state;
      // The orchestrator hears about work it queued itself, unless the user took the worker over.
      if (
        task.modeCeiling != null &&
        state !== task.state &&
        ["completed", "failed", "cancelled", "waiting_on_user"].includes(state) &&
        operation?.kind !== "stop" &&
        // A recovery interrupts the run itself; any other stop came from the worker's chat.
        (operation?.kind === "recover" || worker?.latestRunStopRequested !== true) &&
        worker?.latestUserAuthoredMessageAt == null
      )
        yield* report(thread, task, state, patch.statusDetail ?? null, worker !== null);
      return yield* save(thread.id, {
        ...row,
        task: { ...task, ...patch, updatedAt: date(now) },
        healthCheckAt,
        lastActivityAt,
      });
    });
    const stalled = (statusDetail: string) =>
      update(
        {
          state: "waiting_on_user",
          stalled: true,
          statusDetail,
          operation: undefined,
          runId: run?.id ?? task.runId,
        },
        null,
      );
    const waiting = (statusDetail: string) =>
      task.state === "waiting_on_user" &&
      task.statusDetail === statusDetail &&
      (run === undefined || task.runId === run.id)
        ? Effect.void
        : update(
            {
              state: "waiting_on_user",
              stalled: false,
              statusDetail,
              runId: run?.id ?? task.runId,
            },
            null,
          );
    const finish = (state: "completed" | "failed" | "cancelled", statusDetail: string | null) =>
      update(
        { state, statusDetail, stalled: false, operation: undefined, runId: run?.id ?? task.runId },
        null,
      );

    if (worker === null && task.runId === null) {
      if (row.healthCheckAt === null) return false;
      if (now < row.healthCheckAt) return true;
      if (task.recoveryAttempts >= RECOVERY_LIMIT) {
        yield* stalled("The worker did not start after two delivery retries.");
        return false;
      }
      const claimed = yield* update(
        {
          recoveryAttempts: task.recoveryAttempts + 1,
          statusDetail: "Redelivering the worker launch.",
        },
        now + START_TIMEOUT,
      );
      if (claimed !== null) yield* deliverLaunch(thread, claimed);
      return true;
    }
    if (worker === null || worker.deletedAt !== null || worker.archivedAt !== null) {
      yield* finish("failed", "The worker thread is unavailable.");
      return false;
    }

    if (replacement !== undefined) {
      yield* update(
        {
          runId: replacement.id,
          workMessageId: replacement.userMessageId,
          operation: undefined,
          state: "dispatching",
          stalled: false,
          statusDetail: null,
        },
        now + START_TIMEOUT,
        null,
      );
      return true;
    }

    if (
      otherWork ||
      run === undefined ||
      worker.latestRunId !== run.id ||
      worker.latestUserAuthoredMessageAt != null
    ) {
      yield* waiting(
        "This worker needs attention in its thread. The Hub no longer controls its turn.",
      );
      return worker.activeRunId !== null;
    }

    const terminal = ThreadManagement.isTerminalRunStatus(run.status);
    if (run.status === "completed") {
      yield* update(
        {
          runId: run.id,
          state: "completed",
          statusDetail: null,
          stalled: false,
          operation: undefined,
        },
        null,
      );
      return false;
    }

    if (worker.pendingRuntimeRequest !== null) {
      yield* waiting("The worker needs a response in its thread.");
      return true;
    }

    if (
      !terminal &&
      task.state === "waiting_on_user" &&
      task.stalled === undefined &&
      task.recoveryAttempts >= RECOVERY_LIMIT &&
      row.healthCheckAt === null
    ) {
      yield* stalled("The worker is still quiet after two recoveries.");
      return true;
    }

    const limits = taskModes(thread, task);
    const userStop = operation?.kind === "stop" && operation.userStop === true;
    if (!userStop && exceededDispatchModeLimit(limits, worker)) {
      if (task.statusDetail !== modeBlockedMessage || !task.stalled)
        yield* stalled(modeBlockedMessage);
      return !terminal;
    }

    if (task.stalled && !terminal) return true;

    const started = run.status === "running" || run.status === "waiting";
    if (operation === undefined && terminal) {
      yield* finish(
        run.status === "cancelled" || run.status === "interrupted" ? "cancelled" : "failed",
        "The worker did not complete. Open its thread for details.",
      );
      return false;
    }
    if (operation === undefined && (row.healthCheckAt === null || task.runId !== run.id)) {
      const activity = DateTime.toEpochMillis(
        run.workStartedAt ?? run.startedAt ?? run.requestedAt,
      );
      yield* update(
        {
          runId: run.id,
          state: started ? "working" : "dispatching",
          stalled: false,
          statusDetail: null,
        },
        task.state === "waiting_on_user"
          ? now + (started ? IDLE_TIMEOUT : START_TIMEOUT)
          : activity + (started ? IDLE_TIMEOUT : START_TIMEOUT),
        activity,
      );
      return true;
    }
    if (
      operation === undefined &&
      row.healthCheckAt !== null &&
      now < row.healthCheckAt &&
      (task.state === "working") === started
    )
      return true;
    if (
      operation?.kind === "nudge" &&
      operation.delivered &&
      row.healthCheckAt !== null &&
      now < row.healthCheckAt &&
      !terminal
    )
      return true;

    const { ownInterrupt, toolRunning, activity, startedModes } = yield* inspectRun(
      worker.id,
      run,
      operation,
    );
    if (
      !userStop &&
      !terminal &&
      startedModes !== undefined &&
      exceededDispatchModeLimit(limits, startedModes)
    ) {
      yield* stalled(modeBlockedMessage);
      return true;
    }
    const blocked =
      // Creating a worktree and running its setup script can outlast the start timeout.
      run.status === "preparing" ||
      toolRunning ||
      (worker.pendingBackgroundTasks?.length ?? 0) > 0 ||
      worker.blockedOnThreadWait === true;
    const dispatch = (command: OrchestrationV2ServerCommand) =>
      threads.dispatch(command, sequence).pipe(
        Effect.provideService(DispatchModeLimit, userStop ? undefined : limits),
        Effect.tapError((cause) =>
          Effect.logWarning("Hub worker command was not delivered", { cause }),
        ),
        Effect.option,
      );

    if (operation?.kind === "recover" || operation?.kind === "stop") {
      if (task.stalled) return !terminal;
      if (blocked || (!terminal && worker.latestRunStopRequested && !ownInterrupt)) {
        yield* stalled("Check the active work in the worker thread before trying again.");
        return true;
      }
      const interruptCommandId = CommandId.make(`hub-interrupt:${operation.id}`);
      if (terminal) {
        // A queued cancellation has no interrupt item. Its receipt can prove ownership after a crash.
        const cancelledByHub =
          operation.queued === true &&
          run.status === "cancelled" &&
          Option.isSome(
            yield* dispatch({
              type: "queued-run.cancel",
              commandId: interruptCommandId,
              threadId: worker.id,
              runId: run.id,
            }),
          );
        if (!ownInterrupt && !operation.delivered && !cancelledByHub) {
          yield* finish("cancelled", "The worker stopped before the Hub could recover it.");
          return false;
        }
        const { providerTurns } = yield* threads.getThreadRecords(worker.id, ["providerTurns"]);
        const providerStillWorking = providerTurns.some(
          (turn) => turn.status === "pending" || turn.status === "running",
        );
        if (worker.activeRunId === null && !providerStillWorking) {
          if (operation.kind === "stop") {
            yield* finish("cancelled", null);
            return false;
          }
          if (row.launchPrompt === null) return false;
          yield* dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`hub-resend:${operation.id}`),
            threadId: worker.id,
            messageId: retryMessageId(task),
            text: row.launchPrompt,
            modelSelection: task.modelSelection,
            attachments: [],
            senderThreadId: thread.id,
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "start_immediately" },
          });
        }
      } else if (!ownInterrupt && !operation.delivered) {
        const common = {
          commandId: interruptCommandId,
          threadId: worker.id,
          runId: run.id,
        };
        const result = yield* dispatch(
          run.status === "queued"
            ? { ...common, type: "queued-run.cancel" }
            : {
                ...common,
                type: "run.interrupt",
                reason: interruptReason(operation) ?? "Hub worker recovery",
              },
        );
        if (Option.isSome(result)) {
          yield* update({ operation: { ...operation, delivered: true } }, row.healthCheckAt);
          return true;
        }
      }
      if (row.healthCheckAt !== null && now >= row.healthCheckAt) {
        yield* update(
          {
            state: "waiting_on_user",
            statusDetail: "The worker has not confirmed the Hub recovery. Check its thread.",
            stalled: true,
          },
          null,
        );
      }
      return true;
    }

    if (terminal) {
      yield* finish(
        run.status === "cancelled" || run.status === "interrupted" ? "cancelled" : "failed",
        "The worker did not complete. Open its thread for details.",
      );
      return false;
    }
    if (worker.latestRunStopRequested) {
      yield* waiting("The worker is stopping in its thread.");
      return true;
    }
    if (
      blocked ||
      activity > (row.lastActivityAt ?? -Infinity) ||
      (task.state === "working") !== started
    ) {
      yield* update(
        {
          runId: run.id,
          state: started ? "working" : "dispatching",
          statusDetail: null,
          operation: undefined,
        },
        (blocked ? now : activity) + (started ? IDLE_TIMEOUT : START_TIMEOUT),
        activity,
      );
      return true;
    }
    if (operation?.kind === "nudge" && !operation.delivered) {
      const result = yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`hub-nudge:${operation.id}`),
        threadId: worker.id,
        messageId: MessageId.make(`hub-nudge:${worker.id}:${operation.id}`),
        text: "Please send a brief status update. Summarize what is done, what remains, and any blocker before continuing the Hub task.",
        attachments: [],
        senderThreadId: thread.id,
        createdBy: "agent",
        creationSource: "server",
        deliveryIntent: "steer",
        dispatchMode: { type: "steer_active", targetRunId: run.id },
      });
      yield* update(
        {
          operation: { ...operation, delivered: true },
          statusDetail: Option.isSome(result)
            ? "The Hub asked the worker for a status update."
            : "The worker could not receive a status request. The Hub will check again shortly.",
        },
        now + NUDGE_TIMEOUT,
      );
      return true;
    }
    if (row.healthCheckAt === null || now < row.healthCheckAt) return true;
    if (task.recoveryAttempts >= RECOVERY_LIMIT) {
      yield* stalled("The worker is still quiet after two recoveries.");
      return true;
    }

    const kind = started && operation === undefined ? "nudge" : "recover";
    const claimed = yield* update(
      {
        operation: {
          kind,
          id: yield* randomUuidV4,
          delivered: false,
          queued: run.status === "queued",
        },
        recoveryAttempts: task.recoveryAttempts + (kind === "recover" ? 1 : 0),
        statusDetail:
          kind === "recover" ? "Recovering the stalled worker." : "Requesting worker status.",
      },
      now + (kind === "recover" ? START_TIMEOUT : NUDGE_TIMEOUT),
    );
    if (claimed !== null) yield* Queue.offer(wake, undefined);
    return true;
  });

  const reconcileHub = Effect.fn("HubService.reconcileHub")(function* (id: ThreadId) {
    const thread = yield* coordinator(id).pipe(Effect.orElseSucceed(() => null));
    if (thread === null) return;
    const config = yield* requireConfig(id);
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<TaskRow>`
      SELECT task, launch_prompt AS launchPrompt, health_check_at AS healthCheckAt,
             last_activity_at AS lastActivityAt
      FROM coordinator_hub_tasks
      WHERE coordinator_thread_id = ${id}
        AND state IN ('dispatching', 'working', 'waiting_on_user')
        AND (state <> 'waiting_on_user' OR json_extract(task, '$.runId') IS NOT NULL
          OR json_extract(task, '$.stalled') IS NOT 1)
      ORDER BY ordinal
    `;
    let active = 0;
    for (const row of rows) {
      const stored = { ...row, previous: row, task: yield* decodeStoredTask(row.task) };
      if (yield* reconcileTask(thread, stored, now)) active++;
    }
    if (config.paused || active >= config.concurrency) return;

    const pending = yield* sql<TaskRow>`
      SELECT task, launch_prompt AS launchPrompt, health_check_at AS healthCheckAt,
             last_activity_at AS lastActivityAt
      FROM coordinator_hub_tasks
      WHERE coordinator_thread_id = ${id} AND state = 'queued'
      ORDER BY ordinal
      LIMIT ${config.concurrency - active}
    `;
    const next = yield* Effect.forEach(pending, (row) =>
      decodeStoredTask(row.task).pipe(Effect.map((task) => ({ ...row, previous: row, task }))),
    );
    const needsMemory = next.some((row) => row.launchPrompt === null);
    const memory = needsMemory
      ? yield* documents(thread.projectId, { action: "read", document: { kind: "memory" } }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not read project memory before dispatch", { cause }),
          ),
          Effect.option,
        )
      : Option.none();
    for (const row of next) {
      if (row.launchPrompt === null && Option.isNone(memory)) {
        const statusDetail = "The worker needs the project's MEMORY.md before it can start.";
        if (row.task.modeCeiling != null)
          yield* report(thread, row.task, "waiting_on_user", statusDetail, false);
        yield* save(id, {
          ...row,
          task: {
            ...row.task,
            state: "waiting_on_user",
            stalled: true,
            statusDetail,
            updatedAt: date(now),
          },
        });
        continue;
      }
      const memoryText = Option.getOrUndefined(memory)?.text;
      const launchPrompt =
        row.launchPrompt ??
        [
          `Hub task key: ${row.task.key}`,
          row.task.prompt,
          config.instructions && `Shared instructions:\n${config.instructions}`,
          memoryText && `Project memory:\n${memoryText}`,
          "Use the t3_hub documents action to read and update the project's shared memory and Library notes.",
        ]
          .filter(Boolean)
          .join("\n\n");
      const claimed = yield* save(id, {
        ...row,
        task: {
          ...row.task,
          launchModes: row.task.launchModes ?? taskModes(thread, row.task),
          state: "dispatching",
          updatedAt: date(now),
        },
        launchPrompt,
        healthCheckAt: now + START_TIMEOUT,
      });
      if (claimed !== null) yield* deliverLaunch(thread, claimed);
    }
  }, lock.withPermits(1));

  const reconcile = Effect.fn("HubService.reconcile")(function* () {
    const rows = yield* sql<{ readonly id: string }>`
      SELECT hub.thread_id AS id FROM coordinator_hubs hub
      WHERE EXISTS (
        SELECT 1 FROM coordinator_hub_tasks task
        WHERE task.coordinator_thread_id = hub.thread_id
          AND task.state IN ('queued', 'dispatching', 'working', 'waiting_on_user')
      )
    `;
    for (const { id } of rows) {
      yield* reconcileHub(ThreadId.make(id)).pipe(
        Effect.catch((cause) => Effect.logWarning("Could not reconcile Hub workers", { cause })),
      );
    }
  });

  yield* forkParked(
    Effect.forever(
      reconcile().pipe(
        Effect.catch((cause) => Effect.logWarning("Could not read Hub worker queue", { cause })),
        Effect.andThen(
          Queue.take(wake).pipe(
            Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.void }),
          ),
        ),
      ),
    ),
  );

  const documentAccess = Effect.fn("HubService.documentAccess")(
    function* (id: ThreadId, change: HubDocumentAction, write: boolean) {
      if ((change.action === "write") !== write) {
        return yield* new HubError({
          message: "Use the matching Hub document read or write method.",
        });
      }
      let coordinatorId = id;
      if (id.startsWith("hub-worker:")) {
        const [owner] = yield* sql<{ readonly id: ThreadId }>`
          SELECT coordinator_thread_id AS id FROM coordinator_hub_tasks
          WHERE json_extract(task, '$.workerThreadId') = ${id}
        `;
        if (owner === undefined)
          return yield* new HubError({ message: "This thread has no project library." });
        coordinatorId = owner.id;
      }
      const thread = yield* coordinator(coordinatorId);
      return yield* documents(thread.projectId, change);
    },
    documentLock.withPermits(1),
    publicError("Could not access Hub documents."),
  );

  return HubService.of({
    open,
    get,
    tasksPage,
    subscribe: (id) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changed);
          return Stream.concat(
            Stream.fromEffect(get(id)),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((changedId) => changedId === id),
              Stream.mapEffect(() => get(id)),
            ),
          );
        }),
      ),
    configure,
    task: changeTask,
    readDocuments: Effect.fn("HubService.readDocuments")((id, change) =>
      documentAccess(id, change, false),
    ),
    writeDocument: Effect.fn("HubService.writeDocument")((id, change) =>
      documentAccess(id, change, true),
    ),
  });
});

export const layer = Layer.effect(HubService, make);
