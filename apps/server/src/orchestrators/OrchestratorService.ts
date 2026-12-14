import {
  CommandId,
  isListedThreadLineage,
  isOrchestratorThreadId,
  isProviderAvailable,
  makeOrchestratorThreadId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2ThreadShell,
  type Orchestrator,
  type OrchestratorContextResult,
  OrchestratorError,
  type OrchestratorFileContent,
  type OrchestratorList,
  ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
  type OrchestratorSetAgentInput,
  type OrchestratorSetAgentLimitInput,
  type OrchestratorWriteFileInput,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ServerProvider,
  type ServerSettings as Settings,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { WORKSPACE_PREPARATION_INPUT } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { questionHandoffInstructions } from "../orchestration-v2/questionHandoff.ts";
import { workerToolTypes } from "../orchestration-v2/workerHealth.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrchestratorContext from "./OrchestratorContext.ts";
import {
  type AgentRow,
  BASELINE,
  isAgentBusy,
  isFenced,
  OrchestratorStore,
  type QueuedLaunch,
  type QueueRow,
} from "./OrchestratorStore.ts";

/** A turn the user started may be a conversation, and a cut-off one may resume by itself. */
const SETTLE_DELAY = 2 * 60_000;
const QUIET_AFTER = 20 * 60_000;
/** Between tries to message an orchestrator that refuses, such as one switching providers. */
const RETRY_AFTER = 5 * 60_000;
const SWEEP_INTERVAL = "15 seconds";
const LISTED_SETTLED_AGENTS = 20;
const REPORTED_RESULT_CHARS = 2_000;

const WATCHED_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.metadata-updated",
  "run.created",
  "run.updated",
  "runtime-request.updated",
]);

const isOrchestratorError = Schema.is(OrchestratorError);

const isUsableProvider = (provider: ServerProvider, settings: Settings, projectId: ProjectId) =>
  provider.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  isProviderAvailable(provider) &&
  resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);

const firstUsableModel = (
  providers: ReadonlyArray<ServerProvider>,
  settings: Settings,
  projectId: ProjectId,
) => {
  for (const provider of providers) {
    const models = provider.models.filter((model) => !model.isCustom);
    const model = models.find((model) => model.isDefault) ?? models[0] ?? provider.models[0];
    if (model !== undefined && isUsableProvider(provider, settings, projectId)) {
      return { instanceId: provider.instanceId, model: model.slug };
    }
  }
  return null;
};

/** Something an agent did that its orchestrator should hear about once. */
interface News {
  readonly key: string;
  /** Null when the orchestrator has nothing to do about it. */
  readonly text: string | null;
  readonly outcome: "completed" | "failed" | "updated";
  readonly resultRunId?: RunId;
  readonly sourceQuestion?: NonNullable<OrchestrationV2Notification["sourceQuestion"]>;
  readonly dueAt: number;
}

const quote = (text: string) =>
  text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

export class OrchestratorService extends Context.Service<
  OrchestratorService,
  {
    readonly list: Effect.Effect<OrchestratorList>;
    readonly subscribe: Stream.Stream<OrchestratorList>;
    /** The project's orchestrator chat, created when it has none in use. Starts no turn. */
    readonly open: (projectId: ProjectId) => Effect.Effect<ThreadId, OrchestratorError>;
    /** True once the request is satisfied. A project awaiting a provider may try again. */
    readonly provision: (projectId: ProjectId) => Effect.Effect<boolean, OrchestratorError>;
    /** With `caller`, an agent's request: it may drop only the launches its own chat queued. */
    readonly setAgent: (
      input: OrchestratorSetAgentInput,
      addedBy?: AgentRow["addedBy"],
      caller?: ThreadId,
    ) => Effect.Effect<void, OrchestratorError>;
    /**
     * Runs a launch whose thread joins `orchestratorThreadId` before its first turn. With `queued`,
     * a launch past the orchestrator's agent limit waits in its queue instead, and gives null.
     */
    readonly launchAgent: <A, E, R>(
      agent: { readonly threadId: ThreadId; readonly orchestratorThreadId: ThreadId },
      launch: Effect.Effect<A, E, R>,
      queued?: QueuedLaunch,
      bypassLimit?: boolean,
    ) => Effect.Effect<A | null, E, R>;
    readonly setAgentLimit: (
      input: OrchestratorSetAgentLimitInput,
    ) => Effect.Effect<void, OrchestratorError>;
    readonly context: (
      orchestratorThreadId: ThreadId,
    ) => Effect.Effect<OrchestratorContextResult, OrchestratorError>;
    readonly readFile: (
      orchestratorThreadId: ThreadId,
      path: string,
    ) => Effect.Effect<OrchestratorFileContent, OrchestratorError>;
    readonly writeFile: (
      input: OrchestratorWriteFileInput,
    ) => Effect.Effect<{ readonly version: string | null }, OrchestratorError>;
  }
>()("t3/orchestrators/OrchestratorService") {}

const sameWakes = (a: ReadonlyMap<ThreadId, string>, b: ReadonlyMap<ThreadId, string>) =>
  a.size === b.size && [...a].every(([threadId, at]) => b.get(threadId) === at);

const make = Effect.gen(function* () {
  const store = yield* OrchestratorStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const wake = yield* Queue.dropping<void>(1);
  /** By chat: the soonest run of an enabled scheduled task bound to it. */
  const nextWakeAt = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map());
  const lock = yield* Semaphore.make(1);
  const fileLock = yield* Semaphore.make(1);

  const publicError =
    (message: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((cause) =>
          isOrchestratorError(cause) ? Effect.void : Effect.logWarning(message, { cause }),
        ),
        Effect.mapError((cause) =>
          isOrchestratorError(cause) ? cause : new OrchestratorError({ message }),
        ),
      );

  const liveShell = (id: ThreadId) =>
    threads
      .getThreadShell(id)
      .pipe(
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null || shell.archivedAt !== null ? null : shell,
        ),
      );

  const requireOrchestrator = Effect.fnUntraced(function* (id: ThreadId) {
    const shell = isOrchestratorThreadId(id) ? yield* liveShell(id) : null;
    if (shell === null) {
      return yield* new OrchestratorError({ message: "This orchestrator is no longer available." });
    }
    return shell;
  });

  const readList = Effect.gen(function* () {
    const agents = yield* store.listedAgents;
    const queue = yield* store.queue;
    const limits = yield* store.agentLimits;
    const wakes = yield* Ref.get(nextWakeAt);
    const orchestrators = yield* Effect.forEach(
      yield* store.orchestrators,
      Effect.fnUntraced(function* (orchestrator) {
        const own = agents.flatMap(({ orchestratorThreadId, ...agent }) =>
          orchestratorThreadId === orchestrator.threadId ? [agent] : [],
        );
        const settled = own.filter((agent) => agent.settled);
        const context = yield* OrchestratorContext.listFiles(
          store.directory(orchestrator.projectId),
        ).pipe(Effect.provide(files));
        const wakeAt = wakes.get(orchestrator.threadId);
        return {
          ...orchestrator,
          ...(wakeAt === undefined ? {} : { nextWakeAt: wakeAt }),
          agentLimit: limits.get(orchestrator.projectId) ?? ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
          queue: queue.flatMap(({ orchestratorThreadId, threadId, title, queuedAt }) =>
            orchestratorThreadId === orchestrator.threadId ? [{ threadId, title, queuedAt }] : [],
          ),
          agents: [
            ...own.filter((agent) => !agent.settled),
            ...settled.slice(0, LISTED_SETTLED_AGENTS),
          ],
          olderAgentCount: Math.max(0, settled.length - LISTED_SETTLED_AGENTS),
          contextUpdatedAt:
            context
              .map((file) => file.updatedAt)
              .toSorted()
              .at(-1) ?? null,
        } satisfies Orchestrator;
      }),
    );
    return { orchestrators } satisfies OrchestratorList;
  });
  const current = yield* SubscriptionRef.make<OrchestratorList | null>(null);
  const publish = Effect.gen(function* () {
    const next = yield* readList;
    // @effect-diagnostics-next-line globalJsonInEffect:off - compares plain wire data.
    if (JSON.stringify(next) !== JSON.stringify(yield* SubscriptionRef.get(current)))
      yield* SubscriptionRef.set(current, next);
    return next;
  });

  // Agents to look at on the next sweep: all of them after a start, then only ones with events.
  const watched = new Set<ThreadId>();
  const notice = (id: ThreadId) =>
    Effect.sync(() => watched.add(id)).pipe(Effect.andThen(Queue.offer(wake, undefined)));

  const newsOf = Effect.fn("OrchestratorService.newsOf")(function* (
    shell: OrchestrationV2ThreadShell,
    now: number,
  ) {
    const runId = shell.latestRunId;
    if (runId === null) return null;
    if (!isAgentBusy(shell)) {
      const stopped = shell.latestRunStopRequested === true || shell.status === "rolled_back";
      const cutOff = shell.status === "interrupted" || shell.status === "cancelled";
      const requestedAt = shell.latestRunRequestedAt ?? null;
      const userSentAt = shell.latestUserAuthoredMessageAt ?? null;
      const byUser =
        requestedAt !== null &&
        userSentAt !== null &&
        DateTime.toEpochMillis(userSentAt) >= DateTime.toEpochMillis(requestedAt);
      const endedAt = shell.latestRunCompletedAt ?? shell.updatedAt;
      return {
        // Retrying a failed workspace setup ends the same run a second time.
        key: `run:${runId}:${shell.status}:${shell.latestRunCompletedAt ? DateTime.toEpochMillis(shell.latestRunCompletedAt) : ""}`,
        // The user or the orchestrator stopped it on purpose.
        text: stopped
          ? null
          : shell.status === "failed"
            ? `failed${shell.lastError ? `: ${shell.lastError.slice(0, 300)}` : "."}`
            : cutOff
              ? "was cut off before it finished."
              : byUser
                ? "finished a turn the user asked for."
                : "finished its turn.",
        outcome: shell.status === "failed" || cutOff ? "failed" : "completed",
        resultRunId: runId,
        dueAt: byUser || cutOff ? DateTime.toEpochMillis(endedAt) + SETTLE_DELAY : 0,
      } satisfies News;
    }
    const request = shell.pendingRuntimeRequest;
    if (request !== null) {
      // Only the user can approve something or fill in a secret.
      if (request.userOnly === true || request.kind !== "user_input") return null;
      const sourceQuestion = { threadId: shell.id, requestId: request.id };
      return {
        key: `request:${request.id}`,
        text: `asked a question. ${questionHandoffInstructions(sourceQuestion)}`,
        sourceQuestion,
        outcome: "updated",
        dueAt: 0,
      } satisfies News;
    }
    const activeRunId = shell.activeRunId;
    const latestRunAt = shell.latestRunStartedAt ?? shell.latestRunRequestedAt ?? null;
    if (
      activeRunId === null ||
      shell.blockedOnThreadWait === true ||
      (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
      (activeRunId === runId &&
        latestRunAt !== null &&
        now - DateTime.toEpochMillis(latestRunAt) < QUIET_AFTER)
    ) {
      return null;
    }
    const { runs, turnItems } = yield* threads.getThreadRecords(shell.id, ["runs", "turnItems"], {
      runIds: [activeRunId],
      turnItemRunIds: [activeRunId],
      turnItemTypes: [...workerToolTypes, "assistant_message", "reasoning", "proposed_plan"],
    });
    const run = runs.find((candidate) => candidate.id === activeRunId);
    if (run === undefined || run.status === "preparing" || !ThreadManagement.isActiveRun(run))
      return null;
    if (run.startedAt === null) {
      // Queue promotion stamps the starter. A prepared workspace can release it later.
      const {
        runs: [startingRun],
        turnItems: starters,
      } = yield* threads.getThreadRecords(shell.id, ["runs", "turnItems"], {
        runIds: [activeRunId],
        turnItemRunIds: [activeRunId],
        turnItemTypes: ["user_message", "notification", "command_execution"],
      });
      if (startingRun?.status !== "starting" || startingRun.startedAt !== null) return null;
      const preparation = starters.find(
        (item) => item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT,
      );
      const starter = starters.find(
        (item) => item.type === "user_message" || item.type === "notification",
      );
      const activatedAt = preparation === undefined ? starter?.startedAt : preparation.completedAt;
      if (activatedAt == null || now - DateTime.toEpochMillis(activatedAt) < QUIET_AFTER)
        return null;
      return {
        key: `quiet:${activeRunId}`,
        text: "has been waiting for its turn to start for 20 minutes. Check its thread.",
        outcome: "updated",
        dueAt: 0,
      } satisfies News;
    }
    const providerItems = turnItems.filter(
      (item) => item.type !== "command_execution" || item.input !== WORKSPACE_PREPARATION_INPUT,
    );
    const toolRunning = providerItems.some(
      (item) =>
        workerToolTypes.some((type) => type === item.type) &&
        ["pending", "running", "waiting"].includes(item.status),
    );
    const activeAt = providerItems.reduce(
      (latest, item) => Math.max(latest, DateTime.toEpochMillis(item.updatedAt)),
      DateTime.toEpochMillis(run.startedAt),
    );
    if (toolRunning || now - activeAt < QUIET_AFTER) return null;
    return {
      key: `quiet:${activeRunId}`,
      text:
        providerItems.length === 0
          ? "has shown no activity since its turn started 20 minutes ago. Check its thread, then restart it or stop it."
          : "has shown no activity for 20 minutes. Check its thread, then nudge it or stop it.",
      outcome: "updated",
      dueAt: 0,
    } satisfies News;
  });

  const lastMessage = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [runId],
      turnItemTypes: ["assistant_message"],
    });
    const text = turnItems
      .flatMap((item) => (item.type === "assistant_message" ? [item.text.trim()] : []))
      .findLast((text) => text !== "");
    if (text === undefined) return null;
    return text.length <= REPORTED_RESULT_CHARS
      ? text
      : `${text.slice(0, REPORTED_RESULT_CHARS)}… (cut off, read the thread for the rest)`;
  });

  const refusals = new Map<ThreadId, { readonly count: number; readonly retryAt: number }>();

  const tell = Effect.fn("OrchestratorService.tell")(function* (
    orchestrator: OrchestrationV2ThreadShell,
    reports: ReadonlyArray<{
      readonly row: AgentRow;
      readonly shell: OrchestrationV2ThreadShell;
      readonly news: News;
    }>,
  ) {
    const sections = yield* Effect.forEach(reports, ({ shell, news }) =>
      (news.resultRunId === undefined
        ? Effect.succeed(null)
        : lastMessage(shell.id, news.resultRunId)
      ).pipe(
        Effect.map((result) => {
          const link = formatThreadLink({ environmentId: null, threadId: shell.id }, shell.title);
          return `Agent ${link} ${news.text}${result === null ? "" : `\n${quote(result)}`}`;
        }),
      ),
    );
    const [first] = reports;
    if (first === undefined) return;
    // Repeating the same report after a crash replays the command instead of waking it twice. A
    // refusal is replayed as well, so the next try needs another id.
    const refused = refusals.get(orchestrator.id)?.count ?? 0;
    const keys = reports
      .map(({ news }) =>
        news.sourceQuestion === undefined
          ? news.key
          : `${news.sourceQuestion.threadId} ${news.key}`,
      )
      .toSorted();
    const id = `orchestrator-news:${OrchestratorContext.digest(
      `${orchestrator.id} ${keys.join(" ")}${refused === 0 ? "" : ` ${refused}`}`,
    )}`;
    const only = reports.length === 1 ? first : undefined;
    const sourceQuestion = only?.news.sourceQuestion;
    const now = yield* Clock.currentTimeMillis;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: orchestrator.id,
        messageId: MessageId.make(`message:${id}`),
        text: sections.join("\n\n"),
        notification: {
          source: {
            kind: "subagent",
            ...(only === undefined ? {} : { childThreadId: only.shell.id }),
          },
          ...(sourceQuestion === undefined ? {} : { sourceQuestion }),
          outcome: reports.some(({ news }) => news.outcome === "failed")
            ? "failed"
            : (only?.news.outcome ?? "updated"),
          summary:
            only === undefined
              ? `${reports.length} agents have news`
              : `${only.shell.title.trim() || "Agent"} ${
                  sourceQuestion !== undefined
                    ? "asked a question"
                    : only.news.outcome === "completed"
                      ? "finished"
                      : only.news.outcome === "failed"
                        ? "failed"
                        : "needs attention"
                }`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.tapError(() =>
          Effect.sync(() =>
            refusals.set(orchestrator.id, { count: refused + 1, retryAt: now + RETRY_AFTER }),
          ),
        ),
      );
    refusals.delete(orchestrator.id);
    for (const { row, news } of reports) yield* store.setReported(row, news.key);
  });

  const sweepOrchestrator = Effect.fn("OrchestratorService.sweepOrchestrator")(function* (
    id: ThreadId,
    rows: ReadonlyArray<AgentRow>,
  ) {
    const orchestrator = yield* liveShell(id);
    if (orchestrator === null) return;
    const now = yield* Clock.currentTimeMillis;
    let siblingWorking = false;
    const reports: Parameters<typeof tell>[1][number][] = [];
    for (const row of rows) {
      const shell = yield* liveShell(row.threadId);
      if (shell === null) {
        watched.delete(row.threadId);
        continue;
      }
      const busy = isAgentBusy(shell);
      siblingWorking ||= busy;
      const news = yield* newsOf(shell, now);
      if (row.reported === BASELINE) {
        yield* store.setReported(row, news?.key ?? null);
      } else if (news !== null && news.key !== row.reported) {
        if (news.text === null) yield* store.setReported(row, news.key);
        else {
          if (now >= news.dueAt) reports.push({ row, shell, news });
          continue;
        }
      }
      // A busy agent stays watched, since going quiet raises no event.
      if (!busy) watched.delete(row.threadId);
    }
    if (reports.length === 0) return;
    // One turn covers everything that happened while it was busy. After the user presses Stop, or
    // before they first write, it stays still until their next message.
    if (
      orchestrator.latestRunId === null ||
      orchestrator.latestRunStopRequested === true ||
      orchestrator.activeRunId !== null ||
      isAgentBusy(orchestrator) ||
      now < (refusals.get(id)?.retryAt ?? 0)
    ) {
      return;
    }
    // A short window lets siblings finish together. The oldest completion bounds the wait.
    if (
      siblingWorking &&
      reports.every(
        ({ news, shell }) =>
          news.outcome === "completed" &&
          shell.latestRunCompletedAt != null &&
          now - DateTime.toEpochMillis(shell.latestRunCompletedAt) < 45_000,
      )
    )
      return;
    // Give each question its own command identity and a link to its original prompt.
    const question = reports.find(({ news }) => news.sourceQuestion !== undefined);
    yield* tell(orchestrator, question === undefined ? reports : [question]);
  });

  const sweep = Effect.gen(function* () {
    if (watched.size === 0) return;
    const byOrchestrator = new Map<ThreadId, AgentRow[]>();
    const rows = yield* store.agents;
    for (const row of rows) {
      if (!watched.has(row.threadId)) continue;
      const group = byOrchestrator.get(row.orchestratorThreadId);
      if (group) group.push(row);
      else byOrchestrator.set(row.orchestratorThreadId, [row]);
    }
    const known = new Set(rows.map((row) => row.threadId));
    for (const id of watched) if (!known.has(id)) watched.delete(id);
    for (const [id, group] of byOrchestrator) {
      yield* sweepOrchestrator(id, group).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check an orchestrator's agents", { id, cause }),
        ),
      );
    }
  }).pipe(lock.withPermits(1));

  yield* forkParked(
    Stream.runForEach(threads.streamDomainEvents, (event) =>
      !WATCHED_EVENTS.has(event.type)
        ? Effect.void
        : isOrchestratorThreadId(event.threadId)
          ? Queue.offer(wake, undefined)
          : store
              .ownerOf(event.threadId)
              .pipe(
                Effect.flatMap((owner) => (owner === null ? Effect.void : notice(event.threadId))),
              ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Orchestrators stopped following agent events", { cause }),
      ),
    ),
  );
  // Project rows show a scheduled wake as waiting, without each client following every task.
  yield* forkParked(
    scheduledTasks.subscribeList().pipe(
      Stream.runForEach(({ tasks }) => {
        const soonest = new Map<ThreadId, string>();
        for (const task of tasks) {
          if (!task.enabled || task.blockedByPolicy !== undefined) continue;
          if (task.threadId === null || task.nextRunAt === null) continue;
          if (!isOrchestratorThreadId(task.threadId)) continue;
          const current = soonest.get(task.threadId);
          if (current === undefined || task.nextRunAt < current) {
            soonest.set(task.threadId, task.nextRunAt);
          }
        }
        // Task runs and webhook deliveries change the list far more often than any wake moves.
        return Ref.modify(nextWakeAt, (previous) => [!sameWakes(previous, soonest), soonest]).pipe(
          Effect.flatMap((changed) => (changed ? Queue.offer(wake, undefined) : Effect.void)),
        );
      }),
      Effect.tapError((cause) =>
        Effect.logWarning("Orchestrators stopped following scheduled tasks", { cause }),
      ),
      Effect.retry(Schedule.spaced(SWEEP_INTERVAL)),
    ),
  );
  // Long-lived by design. The fixed command id applies it once, so the user can turn it back on.
  const keepUnsettled = (threadId: ThreadId) =>
    threads
      .dispatch({
        type: "thread.auto-settle.set",
        commandId: CommandId.make(`orchestrator-keep:${threadId}`),
        threadId,
        enabled: false,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not keep an orchestrator from settling", { threadId, cause }),
        ),
      );

  yield* forkParked(
    Effect.gen(function* () {
      for (const row of yield* store.agents) watched.add(row.threadId);
      for (const { threadId } of yield* store.orchestrators) yield* keepUnsettled(threadId);
      return yield* sweep.pipe(
        Effect.andThen(drain),
        Effect.andThen(publish),
        Effect.catchCause((cause) => Effect.logWarning("Could not check orchestrators", { cause })),
        Effect.andThen(
          Effect.suspend(() =>
            watched.size === 0
              ? Queue.take(wake)
              : Queue.take(wake).pipe(
                  Effect.timeoutOrElse({ duration: SWEEP_INTERVAL, orElse: () => Effect.void }),
                ),
          ),
        ),
        Effect.forever,
      );
    }),
  );

  const ensureChat = Effect.fn("OrchestratorService.ensureChat")(
    function* (projectId: ProjectId, automatic: boolean) {
      const existing = (yield* store.orchestrators).find((row) => row.projectId === projectId);
      if (existing !== undefined) return existing.threadId;
      const project = yield* projects.getById(projectId);
      if (Option.isNone(project)) {
        if (automatic) return null;
        return yield* new OrchestratorError({ message: "This project is unavailable." });
      }
      if (automatic && project.value.archivedAt != null) return undefined;
      if (automatic && (yield* store.hasOrchestratorHistory(projectId))) return null;
      const defaults = resolveProjectSettings(
        yield* serverSettings.getSettings,
        projectId,
        project.value,
      ).settings;
      const available = yield* providers.getProviders;
      const configured = defaults.defaultModelSelection;
      const defaultSelection =
        automatic &&
        configured !== null &&
        !resolveProjectProviderInstanceEnabled(defaults, projectId, configured.instanceId)
          ? null
          : configured;
      const selection = resolveNewThreadModelSelection({
        defaultSelection: defaultSelection ?? firstUsableModel(available, defaults, projectId),
        fallbackSelection: defaults.fallbackModelSelection,
        providers: available,
        settings: defaults,
        projectId,
        now: yield* Clock.currentTimeMillis,
      }).selection;
      if (selection == null) {
        if (automatic) return undefined;
        return yield* new OrchestratorError({
          message: "Set up a provider in Settings before opening an orchestrator.",
        });
      }
      if (
        automatic &&
        !available.some(
          (provider) =>
            provider.instanceId === selection.instanceId &&
            isUsableProvider(provider, defaults, projectId),
        )
      )
        return undefined;
      const uuid = yield* randomUuidV4;
      const threadId = makeOrchestratorThreadId(uuid);
      yield* launches.launch({
        commandId: CommandId.make(`orchestrator-open:${uuid}`),
        threadId,
        projectId,
        // Notifications and search show it without its project.
        title: `${project.value.title} orchestrator`,
        titleRenamed: true,
        modelSelection: selection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: automatic ? "system" : "user",
        creationSource: "server",
      });
      yield* store.adopt(threadId, projectId);
      yield* keepUnsettled(threadId);
      yield* publish;
      return threadId;
    },
    (effect, projectId) => projects.withProjectLock(projectId, lock.withPermits(1)(effect)),
    publicError("Could not open the orchestrator."),
  );

  const open = Effect.fn("OrchestratorService.open")(function* (projectId: ProjectId) {
    const threadId = yield* ensureChat(projectId, false);
    if (threadId != null) return threadId;
    return yield* new OrchestratorError({ message: "This project is unavailable." });
  });

  const setAgent = Effect.fn("OrchestratorService.setAgent")(
    function* (
      input: OrchestratorSetAgentInput,
      addedBy: AgentRow["addedBy"] = "user",
      caller?: ThreadId,
    ) {
      const { threadId, orchestratorThreadId } = input;
      const queued =
        orchestratorThreadId === null
          ? (yield* store.queue).find((row) => row.threadId === threadId)
          : undefined;
      if (queued !== undefined) {
        if (caller !== undefined && caller !== queued.orchestratorThreadId) {
          return yield* new OrchestratorError({
            message: "Only the orchestrator that queued a launch can drop it.",
          });
        }
        yield* store.dequeue(threadId);
        yield* publish;
        return;
      }
      const owner = yield* store.ownerOf(threadId);
      if (owner === orchestratorThreadId) return;
      if (orchestratorThreadId === null) {
        yield* store.remove(threadId);
      } else {
        yield* requireOrchestrator(orchestratorThreadId);
        const shell = yield* liveShell(threadId);
        if (
          shell === null ||
          isOrchestratorThreadId(threadId) ||
          isFenced(shell) ||
          !isListedThreadLineage(shell.lineage) ||
          shell.workflowRun !== undefined
        ) {
          return yield* new OrchestratorError({
            message:
              "Only an ordinary, unarchived chat can join an orchestrator, and not one a linked environment with limited access started.",
          });
        }
        yield* store.add({ threadId, orchestratorThreadId, addedBy, reported: BASELINE });
        yield* notice(threadId);
      }
      yield* publish;
    },
    lock.withPermits(1),
    publicError("Could not change this chat's orchestrator."),
  );

  const startAgent = Effect.fn("OrchestratorService.startAgent")(function* <A, E, R>(
    agent: { readonly threadId: ThreadId; readonly orchestratorThreadId: ThreadId },
    launch: Effect.Effect<A, E, R>,
    cleanupOnFailure = true,
  ) {
    // A retried launch keeps its row, and what was already reported.
    const joined = (yield* store.ownerOf(agent.threadId)) !== null;
    if (!joined) yield* store.add({ ...agent, addedBy: "orchestrator", reported: null });
    const result = yield* launch.pipe(
      Effect.tapError(() =>
        cleanupOnFailure && !joined
          ? threads.getThreadShell(agent.threadId).pipe(
              Effect.flatMap((shell) =>
                shell === null ? store.remove(agent.threadId) : Effect.void,
              ),
              Effect.ignore,
            )
          : Effect.void,
      ),
    );
    yield* notice(agent.threadId);
    return result;
  });

  /** Accepted launches, keyed by their thread so retries share the reservation. */
  const starting = new Map<
    ThreadId,
    { readonly owner: ThreadId; readonly newMembership: boolean; attempts: number }
  >();

  /** The agents it launched that are working now. Chats the user added don't count. */
  const workingAgents = Effect.fnUntraced(function* (orchestratorThreadId: ThreadId) {
    const active = new Set<ThreadId>();
    for (const [threadId, reservation] of starting) {
      if (reservation.owner === orchestratorThreadId) active.add(threadId);
    }
    for (const agent of yield* store.listedAgents) {
      if (
        agent.orchestratorThreadId !== orchestratorThreadId ||
        agent.addedBy !== "orchestrator" ||
        agent.settled
      ) {
        continue;
      }
      const shell = yield* liveShell(agent.threadId);
      if (shell !== null && isAgentBusy(shell)) active.add(agent.threadId);
    }
    return active.size;
  });

  const launchAgent = Effect.fn("OrchestratorService.launchAgent")(function* <A, E, R>(
    agent: { readonly threadId: ThreadId; readonly orchestratorThreadId: ThreadId },
    launch: Effect.Effect<A, E, R>,
    queued?: QueuedLaunch,
    bypassLimit = false,
  ) {
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        const reservation = starting.get(agent.threadId);
        if (reservation !== undefined) {
          reservation.attempts++;
          return "reserved" as const;
        }
        // The drain may have started this thread since the caller checked for a retry.
        const existing = yield* threads.getThreadShell(agent.threadId);
        if (existing !== null && existing.deletedAt === null) return "direct" as const;
        const queue = yield* store.queuedThreadIds(agent.orchestratorThreadId);
        // A retry of a queued launch stays queued once.
        if (queue.includes(agent.threadId)) return "queued" as const;
        if (queued === undefined) return "direct" as const;
        const orchestrator = yield* liveShell(agent.orchestratorThreadId);
        if (orchestrator === null) return "direct" as const;
        // Behind what already waits, so the queue keeps its order.
        if (
          !bypassLimit &&
          (queue.length > 0 ||
            (yield* workingAgents(agent.orchestratorThreadId)) >=
              (yield* store.agentLimit(orchestrator.projectId)))
        ) {
          yield* store.enqueue(agent.orchestratorThreadId, queued);
          yield* Queue.offer(wake, undefined);
          return "queued" as const;
        }
        starting.set(agent.threadId, {
          owner: agent.orchestratorThreadId,
          newMembership: (yield* store.ownerOf(agent.threadId)) === null,
          attempts: 1,
        });
        return "reserved" as const;
      }).pipe(Effect.orDie, lock.withPermits(1)),
      (admission) =>
        admission === "queued"
          ? publish.pipe(Effect.ignore, Effect.as(null))
          : startAgent(agent, launch, admission !== "reserved"),
      (admission) =>
        Effect.gen(function* () {
          if (admission !== "reserved") return;
          const reservation = starting.get(agent.threadId);
          if (reservation === undefined) return;
          reservation.attempts--;
          if (reservation.attempts > 0) return;
          starting.delete(agent.threadId);
          if (reservation.newMembership) {
            const shell = yield* threads.getThreadShell(agent.threadId).pipe(Effect.option);
            if (
              Option.isSome(shell) &&
              shell.value === null &&
              (yield* store.ownerOf(agent.threadId)) === reservation.owner
            ) {
              yield* store.remove(agent.threadId);
            }
          }
          yield* Queue.offer(wake, undefined);
        }).pipe(lock.withPermits(1)),
    );
  });

  const reportUnstarted = Effect.fn("OrchestratorService.reportUnstarted")(function* (
    row: QueueRow,
    reason: string,
  ) {
    const id = `orchestrator-unstarted:${row.threadId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId: row.orchestratorThreadId,
      messageId: MessageId.make(`message:${id}`),
      text: `Queued agent "${row.title}" could not start: ${reason.slice(0, 300)} Launch it again once that is fixed.`,
      notification: {
        source: { kind: "subagent" },
        outcome: "failed",
        summary: `${row.title.trim() || "Agent"} could not start`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const drainRow = Effect.fnUntraced(function* (row: QueueRow) {
    const id = row.orchestratorThreadId;
    // Canceling and requeueing keeps the thread ID but replaces the queue entry.
    if (!(yield* store.isQueued(row.id))) return true;
    const orchestrator = yield* liveShell(id);
    if (
      orchestrator === null ||
      (yield* workingAgents(id)) >= (yield* store.agentLimit(orchestrator.projectId))
    ) {
      return false;
    }
    // The launch replays its command id, so one repeated after a crash starts nothing twice.
    yield* startAgent(
      { threadId: row.threadId, orchestratorThreadId: id },
      launches.launch(row.launch),
    ).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Effect.logWarning("Could not start a queued agent", {
          threadId: row.threadId,
          cause,
        }).pipe(
          Effect.andThen(
            reportUnstarted(row, error instanceof Error ? error.message : "The launch failed."),
          ),
          Effect.ignore,
        );
      }),
    );
    yield* store.dequeue(row.threadId);
    return true;
  }, lock.withPermits(1));

  const drain = Effect.gen(function* () {
    const blocked = new Set<ThreadId>();
    for (const row of yield* store.queue) {
      if (!blocked.has(row.orchestratorThreadId) && !(yield* drainRow(row))) {
        blocked.add(row.orchestratorThreadId);
      }
    }
  });

  return OrchestratorService.of({
    list: readList,
    subscribe: SubscriptionRef.changes(current).pipe(
      Stream.filter((list): list is OrchestratorList => list !== null),
    ),
    open,
    provision: Effect.fn("OrchestratorService.provision")(function* (projectId) {
      return (yield* ensureChat(projectId, true)) !== undefined;
    }),
    setAgent,
    launchAgent,
    setAgentLimit: Effect.fn("OrchestratorService.setAgentLimit")(
      function* ({ orchestratorThreadId, agentLimit }) {
        const { projectId } = yield* requireOrchestrator(orchestratorThreadId);
        yield* store.setAgentLimit(projectId, agentLimit);
        yield* Queue.offer(wake, undefined);
      },
      lock.withPermits(1),
      publicError("Could not change how many agents work at once."),
    ),
    context: Effect.fn("OrchestratorService.context")(function* (id) {
      const directory = store.directory((yield* requireOrchestrator(id)).projectId);
      const listed = yield* OrchestratorContext.listFiles(directory).pipe(Effect.provide(files));
      return { directory, files: listed };
    }, publicError("Could not read the context folder.")),
    readFile: Effect.fn("OrchestratorService.readFile")(function* (id, path) {
      const { projectId } = yield* requireOrchestrator(id);
      return yield* OrchestratorContext.readFile(store.directory(projectId), path).pipe(
        Effect.provide(files),
      );
    }, publicError("Could not read this file.")),
    writeFile: Effect.fn("OrchestratorService.writeFile")(
      function* (input) {
        const { projectId } = yield* requireOrchestrator(input.orchestratorThreadId);
        const root = store.directory(projectId);
        const result = yield* OrchestratorContext.writeFile(root, input).pipe(
          Effect.provide(files),
        );
        yield* Queue.offer(wake, undefined);
        return result;
      },
      fileLock.withPermits(1),
      publicError("Could not save this file."),
    ),
  });
});

export const layer = Layer.effect(OrchestratorService, make);

export const layerProvisionProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrators = yield* OrchestratorService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const wake = yield* Queue.dropping<void>(1);

    yield* forkParked(
      Effect.gen(function* () {
        const afterSequence = yield* events.latestApplicationSequence;
        yield* Queue.offer(wake, undefined);
        yield* events
          .streamProjectedApplicationEvents({
            afterSequence,
            project: ({ sequence }) => ({ sequence }),
            filter: (event) =>
              "aggregateKind" in event &&
              (event.type === "project.created" || event.type === "project.meta-updated"),
          })
          .pipe(Stream.runForEach(() => Queue.offer(wake, undefined)));
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not watch for new projects", { cause }),
        ),
        Effect.retry(Schedule.spaced(SWEEP_INTERVAL)),
      ),
    );

    const provision = Effect.fn("OrchestratorService.provisionPendingProject")(function* (
      projectId: ProjectId,
    ) {
      if (yield* orchestrators.provision(projectId)) {
        yield* projects.clearOrchestratorRequest(projectId);
      }
    });
    const recoverClones = Effect.gen(function* () {
      for (const { projectId, workspaceRoot } of yield* projects.pendingOrchestratorClones) {
        // Git publishes the index only after checking out the working tree.
        const index = yield* fs.stat(path.join(workspaceRoot, ".git", "index")).pipe(Effect.option);
        if (
          Option.isSome(index) &&
          index.value.type === "File" &&
          (yield* clones.get(projectId)) === null
        ) {
          yield* projects.releaseOrchestratorAfterClone(projectId);
        }
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not recover completed clones for provisioning", { cause }),
      ),
    );
    const drain = Effect.gen(function* () {
      const pending = yield* projects.pendingOrchestrators;
      yield* Effect.forEach(
        pending,
        (projectId) =>
          provision(projectId).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not provision a project's orchestrator", {
                projectId,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
      return pending.length > 0;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read pending project orchestrators", { cause }).pipe(
          Effect.as(true),
        ),
      ),
      Effect.flatMap((hasPending) =>
        hasPending
          ? Queue.take(wake).pipe(
              Effect.timeoutOrElse({ duration: SWEEP_INTERVAL, orElse: () => Effect.void }),
            )
          : Queue.take(wake),
      ),
      Effect.forever,
    );
    yield* forkParked(Effect.andThen(recoverClones, drain));
  }),
);
