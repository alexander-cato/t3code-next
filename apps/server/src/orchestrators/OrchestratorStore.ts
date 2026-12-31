import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { deliveryFacts } from "@t3tools/shared/taskStages";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { deletedWorkMark } from "../orchestration-v2/StepRetention.ts";
import {
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import { importHubs } from "./hubImport.ts";
import * as OrchestratorReports from "./OrchestratorReports.ts";
import * as OrchestratorContext from "./OrchestratorContext.ts";
import { agentNote, globalOrchestratorNote, orchestratorNote } from "./orchestratorPrompt.ts";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  isOrchestratorThreadId,
  isGlobalOrchestratorThreadId,
  OrchestratorTask,
  type OrchestratorHistory,
  type OrchestratorHistoryInput,
  type OrchestratorHistoryItem,
  type ProjectTasksInput,
  ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
  ORCHESTRATOR_PREFERENCES_MAX_CHARS,
  type Orchestrator,
  type OrchestratorAgent,
  type OrchestratorQueuedAgent,
} from "@t3tools/contracts/orchestrators";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  linkOriginIsFenced,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadReference,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadPullRequestKey, ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { ThreadToolOverrides } from "@t3tools/contracts/agentTools";

/** Marks an agent whose past the orchestrator never asked about: only later news is reported. */
export const BASELINE = "baseline";

export interface AgentRow {
  readonly threadId: ThreadId;
  readonly orchestratorThreadId: ThreadId;
  readonly addedBy: OrchestratorAgent["addedBy"];
  /** The last news the orchestrator was told, as `OrchestratorService` keys it. */
  readonly reported: string | null;
  readonly reportDigest?: string | null;
  /** Private to the delivery ledger. Older assignments retain their existing report keys. */
  readonly assignmentId?: string | null;
  /** The assignment, never just the thread, that owned a dedicated review's PR at launch. */
  readonly reviewOf?: string | null;
  readonly handoffKey?: string | null;
  readonly retryAt?: number | null;
  readonly awaitingNotice?: number;
  readonly task?: OrchestratorTask;
}

export interface ListedAgent extends OrchestratorAgent {
  readonly orchestratorThreadId: ThreadId;
}

/** The launch a queued agent starts with: one with nothing that must happen at call time. */
const QueuedLaunch = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  reviewPullRequest: Schema.optionalKey(
    Schema.Struct({ ...ThreadPullRequestKey.fields, url: TrimmedNonEmptyString }),
  ),
  title: Schema.String,
  generateTitle: Schema.optionalKey(Schema.Boolean),
  titleRenamed: Schema.optionalKey(Schema.Boolean),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  toolOverrides: Schema.optionalKey(ThreadToolOverrides),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  initialMessage: Schema.Struct({
    messageId: Schema.optionalKey(MessageId),
    senderThreadId: Schema.optionalKey(ThreadId),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  launchedFrom: Schema.optionalKey(OrchestrationV2ThreadReference),
  /** The chats its attachments are copied from, checked again when it starts. */
  sourceThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
});
export type QueuedLaunch = typeof QueuedLaunch.Type;
const QueuedLaunchJson = Schema.fromJsonString(QueuedLaunch);
const decodeQueuedLaunch = Schema.decodeUnknownOption(QueuedLaunch);
const readQueuedLaunch = Schema.decodeEffect(QueuedLaunchJson);
const writeQueuedLaunch = Schema.encodeEffect(QueuedLaunchJson);

/**
 * The launch as it can wait in a queue, or undefined when it holds something only valid now, such
 * as a linked environment's word. Attachments wait as the records they resolved to and are copied
 * when the launch starts. An upload can expire or be discarded first, which fails that start.
 */
const definedOnly = (value: object) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

export const queueableLaunch = (
  input: ThreadLaunchInput,
  sourceThreadIds: ReadonlyArray<ThreadId> = [],
): QueuedLaunch | undefined => {
  const {
    commandId,
    threadId,
    projectId,
    reviewPullRequest,
    title,
    generateTitle,
    titleRenamed,
    modelSelection,
    runtimeMode,
    interactionMode,
    toolOverrides,
    workspaceStrategy,
    initialMessage,
    createdBy,
    creationSource,
    launchedFrom,
    ...rest
  } = input;
  if (
    threadId === undefined ||
    initialMessage === undefined ||
    initialMessage.context !== undefined ||
    initialMessage.scheduledTaskId !== undefined ||
    Object.values(rest).some((value) => value !== undefined)
  ) {
    return undefined;
  }
  const decoded = decodeQueuedLaunch(
    definedOnly({
      commandId,
      threadId,
      projectId,
      reviewPullRequest,
      title,
      generateTitle,
      titleRenamed,
      modelSelection,
      runtimeMode,
      interactionMode,
      toolOverrides,
      workspaceStrategy,
      initialMessage: definedOnly({
        messageId: initialMessage.messageId,
        senderThreadId: initialMessage.senderThreadId,
        text: initialMessage.text,
        attachments: initialMessage.attachments,
        outputSchema: initialMessage.outputSchema,
      }),
      createdBy,
      creationSource,
      launchedFrom: launchedFrom && definedOnly(launchedFrom),
      sourceThreadIds: sourceThreadIds.length === 0 ? undefined : sourceThreadIds,
    }),
  );
  return decoded._tag === "Some" ? decoded.value : undefined;
};

export interface QueueRow extends OrchestratorQueuedAgent {
  readonly id: number;
  readonly orchestratorThreadId: ThreadId;
  readonly launch: QueuedLaunch;
}

/** Working, queued, or waiting on its own subagents. A pull request watch holds nothing. */
export const isAgentBusy = (shell: OrchestrationV2ThreadShell) =>
  ["queued", "preparing", "starting", "running", "waiting"].includes(shell.status) ||
  shell.activeRunId !== null ||
  backgroundWorkHoldsCompletion(
    (shell.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
  );

export const chatState = (shell: OrchestrationV2ThreadShell) =>
  shell.pendingRuntimeRequest !== null
    ? "waiting for an answer"
    : isAgentBusy(shell)
      ? "working"
      : shell.status;

const isLive = (
  shell: OrchestrationV2ThreadShell | null,
): shell is OrchestrationV2ThreadShell & { readonly archivedAt: null; readonly deletedAt: null } =>
  shell !== null && shell.archivedAt === null && shell.deletedAt === null;

/** Whether a linked environment with limited access runs the chat. */
export const isFenced = (shell: OrchestrationV2ThreadShell) =>
  shell.linkOrigin !== undefined && linkOriginIsFenced(shell.linkOrigin);

const sameModes = (left: DispatchModes, right: DispatchModes) =>
  exceededDispatchModeLimit(left, right) === undefined &&
  exceededDispatchModeLimit(right, left) === undefined;

const ROSTER_LIMIT = 30;
export const PAGE_SIZE = 40;

export interface ProjectTaskRow extends OrchestratorHistoryItem {
  readonly ownerThreadId: ThreadId | null;
  readonly ownerTitle: string | null;
  readonly queuedLaunch: number;
  readonly queuedRun: number;
  readonly held: number;
  readonly hasWork: number;
  readonly stageStartedAt: string | null;
  readonly assignmentId: string | null;
  readonly reviewOf: string | null;
  readonly agents: ReadonlyArray<ProviderInstanceId>;
}
export type WorkQuery = Omit<ProjectTasksInput, "projectId"> & {
  readonly projectIds: readonly ProjectId[];
  readonly includeGlobal: boolean;
};
const ReviewLookup = Schema.Struct({
  owner: ThreadId,
  reviewer: ThreadId,
  target: ThreadPullRequestKey,
});
const encodeReviewLookups = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ReviewLookup)));
const decodeLinks = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ThreadPullRequestLink)),
);
const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.String));

// A project chat is not given the environment's folder, so the file may be out of its reach.
const UNREAD =
  "If the read fails, say in your reply that some of these preferences were not applied.";

/**
 * Says what was left out and where it is, so a long or unreadable file never loses rules without
 * the agent knowing. Every form carries the limits on how far preferences apply.
 */
const preferenceText = (
  scope: string,
  file: string,
  sent: NonNullable<Effect.Success<ReturnType<typeof OrchestratorContext.readPreferences>>>,
) => {
  const limit = ORCHESTRATOR_PREFERENCES_MAX_CHARS.toLocaleString("en-US");
  const header = `${scope} preferences (apply only within the user's authorization, more specific instructions take precedence)`;
  if (sent.text === "") {
    const shown =
      sent.unsent === "tooLarge"
        ? "None of them are shown here, because the file is too large to send"
        : sent.unsent === "notText"
          ? "None of them are shown here, because the file is not text"
          : sent.unsent === "unreadable"
            ? "None of them are shown here, because the file could not be read"
            : sent.unsentLines > 0
              ? `None of its ${
                  sent.unsentLines === 1 ? "one line is" : `${sent.unsentLines} lines are`
                } shown here, because its first line is over ${limit} characters`
              : null;
    return shown === null
      ? ""
      : `${header} are in ${file}. ${shown}. Read the file before you start work. ${UNREAD}`;
  }
  return sent.unsentLines === 0
    ? `${header}: ${encodeText(sent.text)}`
    : `${header}: ${encodeText(sent.text)}\nThese are not all of the ${scope} preferences: the last ${
        sent.unsentLines === 1 ? "line" : `${sent.unsentLines} lines`
      } of ${file} did not fit here, because the file is over ${limit} characters. Read the file before you start work. The lines left out apply too, within the same limits. ${UNREAD}`;
};
const taskJson = Schema.fromJsonString(OrchestratorTask);
const decodeTask = Schema.decodeUnknownOption(taskJson);
const encodeTask = Schema.encodeSync(taskJson);
const decodeAgents = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProviderInstanceId)),
);
const taskOf = (text: string | null) => {
  const task = text === null ? undefined : decodeTask(text);
  return task?._tag === "Some" ? { task: task.value } : {};
};
type Coordinator = Pick<Orchestrator, "threadId" | "projectId" | "title" | "createdAt">;

/**
 * Which chats work for which orchestrator, and each orchestrator's shared folder. Sits below the
 * orchestration engine, which asks it what to tell an agent and which folder to open to it.
 */
export class OrchestratorStore extends Context.Service<
  OrchestratorStore,
  {
    /** The orchestrator in use in each project that has one. */
    readonly orchestrators: Effect.Effect<ReadonlyArray<Coordinator>>;
    readonly global: Effect.Effect<Coordinator | null>;
    readonly globalDirectory: string;
    readonly handoffReports: Effect.Success<ReturnType<typeof OrchestratorReports.make>>;
    readonly projectTaskRows: (
      input: WorkQuery | { readonly threadIds: ReadonlyArray<ThreadId> },
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ProjectTaskRow>>;
    readonly deliveries: (
      projectIds: readonly ProjectId[],
      since: string,
      includeGlobal: boolean,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly task?: OrchestratorTask;
        readonly branch: string | null;
        readonly pullRequests: readonly ThreadPullRequestLink[];
      }>
    >;
    readonly reviewCandidates: (
      lookups: ReadonlyArray<typeof ReviewLookup.Type>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, { threadId: ThreadId; assignmentId: string }>>;
    readonly workPage: (
      input: Pick<OrchestratorHistoryInput, "query" | "offset">,
      projectId: ProjectId | null,
      history: boolean,
    ) => Effect.Effect<{
      readonly items: ReadonlyArray<
        OrchestratorHistoryItem & { readonly ownerThreadId: ThreadId | null }
      >;
      readonly nextOffset: OrchestratorHistory["nextOffset"];
    }>;
    readonly task: (threadId: ThreadId) => Effect.Effect<OrchestratorTask | undefined>;
    readonly saveTask: (
      threadId: ThreadId,
      task: OrchestratorTask | null,
      newAssignment?: boolean,
    ) => Effect.Effect<void>;
    readonly saveQueuedTask: (id: number, task: OrchestratorTask | null) => Effect.Effect<void>;
    readonly hasOrchestratorHistory: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** Their unarchived agents, newest first. One query, since the list is read on every change. */
    readonly listedAgents: Effect.Effect<ReadonlyArray<ListedAgent>>;
    readonly agents: Effect.Effect<ReadonlyArray<AgentRow>>;
    readonly ownerOf: (threadId: ThreadId) => Effect.Effect<ThreadId | null>;
    /** When this orchestrator last took up a request from the user by then, sent here or to Global. */
    readonly userAskedAt: (orchestrator: ThreadId, by: DateTime.Utc) => Effect.Effect<number>;
    /** A fresh orchestrator takes over the agents its project's archived or deleted ones left. */
    readonly adopt: (orchestratorThreadId: ThreadId, projectId: ProjectId) => Effect.Effect<void>;
    /** A project's chats, most recently active first, without its orchestrators and subagents. */
    readonly projectChats: (
      projectId: ProjectId,
      settled: boolean,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ThreadId>>;
    readonly add: (row: AgentRow) => Effect.Effect<void>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void>;
    /** Forgets a membership whose launch is about to start again. Its result is still owed. */
    readonly clearMembership: (threadId: ThreadId) => Effect.Effect<void>;
    readonly setReported: (
      row: AgentRow,
      reported: string | null,
      digest?: string | null,
    ) => Effect.Effect<void>;
    /** Every orchestrator's queued launches, oldest first. */
    readonly queue: Effect.Effect<ReadonlyArray<QueueRow>>;
    readonly queuedThreadIds: (
      orchestratorThreadId: ThreadId,
    ) => Effect.Effect<readonly ThreadId[]>;
    readonly queuedAssignment: (id: number) => Effect.Effect<{
      readonly task?: OrchestratorTask;
      readonly reviewOf: string | null;
    } | null>;
    /** Keeps the first launch queued under its thread id, so a retried launch queues once. */
    readonly enqueue: (
      orchestratorThreadId: ThreadId,
      launch: QueuedLaunch,
      task?: OrchestratorTask,
      reviewOf?: string,
    ) => Effect.Effect<void>;
    readonly dequeue: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** How many of the project's orchestrator agents may work at once. */
    readonly agentLimit: (projectId: ProjectId) => Effect.Effect<number>;
    readonly agentLimits: Effect.Effect<ReadonlyMap<ProjectId, number>>;
    readonly setAgentLimit: (projectId: ProjectId, limit: number) => Effect.Effect<void>;
    /** Kept per project, so it outlives the chat. */
    readonly directory: (projectId: ProjectId) => string;
    /**
     * The shared folder an orchestrator or agent chat may read and write, created if missing. None
     * for an agent in other modes: files one chat writes are orders to the rest.
     */
    readonly sharedRoots: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    /** What an orchestrator or agent needs to know on every turn; undefined for other chats. */
    readonly turnNote: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  }
>()("t3/orchestrators/OrchestratorStore") {}

export const make = Effect.fnUntraced(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getShellSnapshot" | "getTimelinePage"
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;

  const shellOf = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));

  const shellsOf = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    if (threadIds.length === 0) return new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (threadIds.length === 1) {
      const shell = yield* shellOf(threadIds[0]!);
      return shell === null ? new Map() : new Map([[shell.id, shell]]);
    }
    const snapshot = yield* projections
      .getShellSnapshot({ threadIds })
      .pipe(Effect.orElseSucceed(() => null));
    return new Map(
      snapshot === null ? [] : snapshot.threads.map((shell) => [shell.id, shell] as const),
    );
  });

  const ownedThreadIds = Effect.fnUntraced(function* (threadIds: ReadonlyArray<ThreadId>) {
    if (threadIds.length === 0) return new Set<ThreadId>();
    const rows = yield* sql<{ readonly threadId: ThreadId }>`
      SELECT thread_id AS threadId FROM orchestrator_agents WHERE thread_id IN ${sql.in(threadIds)}
    `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
    return new Set(rows.map((row) => row.threadId));
  });

  const directory = (id: ProjectId) =>
    path.join(stateDir, "orchestrators", id.replaceAll(/[^\w-]/g, "-"));
  const globalDirectory = path.join(stateDir, "global-orchestrator");
  const global = sql<Coordinator>`
    SELECT thread_id AS threadId, project_id AS projectId, title, created_at AS createdAt
    FROM orchestration_v2_projection_threads
    WHERE thread_id GLOB 'orchestrator:global:*' AND archived_at IS NULL AND deleted_at IS NULL
    ORDER BY created_at DESC, thread_id DESC LIMIT 1
  `.pipe(
    Effect.orDie,
    Effect.map(([row]) => row ?? null),
  );
  const task = (threadId: ThreadId) =>
    sql<{ task: string | null }>`
    SELECT task FROM orchestrator_agents WHERE thread_id = ${threadId}
  `.pipe(
      Effect.orDie,
      Effect.map(([row]) => taskOf(row?.task ?? null).task),
    );
  // Before any turn can create the folders.
  yield* importHubs(stateDir, directory);

  const projectChats = (projectId: ProjectId, settled: boolean, limit: number) =>
    sql<{ readonly threadId: ThreadId }>`
      SELECT thread_id AS threadId FROM orchestration_v2_projection_threads
      WHERE project_id = ${projectId} AND archived_at IS NULL AND deleted_at IS NULL
        AND thread_id NOT LIKE 'orchestrator:%'
        AND (json_extract(payload_json, '$.settledOverride') IS 'settled') = ${settled ? 1 : 0}
        AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
        AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1
        AND json_extract(payload_json, '$.lineage.workflowStep') IS NOT 1
      ORDER BY CASE WHEN ${settled ? 1 : 0}
        THEN COALESCE(json_extract(payload_json, '$.settledAt'), updated_at)
        ELSE updated_at END DESC
      LIMIT ${limit}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.threadId)),
    );

  const listedAgents = sql<
    Omit<ListedAgent, "settled" | "task"> & {
      readonly settled: number;
      readonly task: string | null;
    }
  >`
    SELECT agent.thread_id AS threadId, agent.orchestrator_thread_id AS orchestratorThreadId,
           agent.added_by AS addedBy, agent.task, thread.project_id AS projectId, thread.title,
           json_extract(thread.payload_json, '$.settledOverride') IS 'settled' AS settled
    FROM orchestrator_agents agent
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = agent.thread_id
    WHERE thread.archived_at IS NULL AND thread.deleted_at IS NULL
    ORDER BY agent.added_at DESC, agent.rowid DESC
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    Effect.map((rows) =>
      rows.map(({ task, ...row }) => ({ ...row, ...taskOf(task), settled: row.settled === 1 })),
    ),
  );

  const ownerOf = (threadId: ThreadId) =>
    sql<{ readonly owner: ThreadId }>`
      SELECT orchestrator_thread_id AS owner FROM orchestrator_agents WHERE thread_id = ${threadId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orDie,
      Effect.map(([row]) => row?.owner ?? null),
    );

  /** The orchestrator this chat is or works for, while that orchestrator is in use. */
  const liveOrchestrator = Effect.fnUntraced(function* (threadId: ThreadId) {
    const id = isOrchestratorThreadId(threadId) ? threadId : yield* ownerOf(threadId);
    if (id && isGlobalOrchestratorThreadId(id) && (yield* global)?.threadId !== id) return null;
    const shell = id === null ? null : yield* shellOf(id);
    return isLive(shell) ? shell : null;
  });

  const queue = sql<{
    readonly id: number;
    readonly threadId: ThreadId;
    readonly orchestratorThreadId: ThreadId;
    readonly title: string;
    readonly launch: string;
    readonly queuedAt: string;
    readonly task: string | null;
  }>`
    SELECT id, thread_id AS threadId, orchestrator_thread_id AS orchestratorThreadId, title, launch, task,
           queued_at AS queuedAt
    FROM orchestrator_queue
    ORDER BY id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    Effect.flatMap((rows) =>
      Effect.forEach(rows, ({ task, ...row }) =>
        readQueuedLaunch(row.launch).pipe(
          Effect.map((launch): QueueRow[] => [{ ...row, ...taskOf(task), launch }]),
          // Written by this code, so only a later schema could fail to read it; leave it alone.
          Effect.catch((cause) =>
            Effect.logWarning("Could not read a queued agent", {
              threadId: row.threadId,
              cause,
            }).pipe(Effect.as([])),
          ),
        ),
      ),
    ),
    Effect.map((rows) => rows.flat()),
  );

  const agentLimits = sql<{ readonly projectId: ProjectId; readonly agentLimit: number }>`
    SELECT project_id AS projectId, agent_limit AS agentLimit FROM orchestrator_agent_limits
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    Effect.map((rows) => new Map(rows.map((row) => [row.projectId, row.agentLimit]))),
  );
  const agentLimit = (projectId: ProjectId) =>
    agentLimits.pipe(
      Effect.map((limits) => limits.get(projectId) ?? ORCHESTRATOR_DEFAULT_AGENT_LIMIT),
    );

  // Labeled and quoted, so an id such as `thread:abc` is not read as a `thread` label.
  const threadRef = (id: ThreadId) => `threadId ${encodeText(id)}`;

  const describeQueued = ({ title, threadId, task }: QueueRow) => {
    const holds = [
      ...(task?.dependsOn?.length ? [`after ${task.dependsOn.map(threadRef).join(", ")}`] : []),
      ...(task?.waitFor === "approval" || task?.waitFor === "external"
        ? [`held for ${task.waitFor}`]
        : []),
    ];
    return `- ${JSON.stringify(title)} (${threadRef(threadId)}): queued, no chat yet${holds.length ? `, ${holds.join(", ")}` : ""}`;
  };

  const describeChat = (shell: OrchestrationV2ThreadShell) =>
    `- ${JSON.stringify(shell.title)} (${threadRef(shell.id)}): ${chatState(shell)}`;

  const describeTarget = (task: OrchestratorTask, shell: OrchestrationV2ThreadShell) => {
    const { dependsOn: _, ...own } = task;
    const reached = deliveryFacts(own, shell).complete;
    return `target: ${task.outcome} (${reached ? "reached" : "not confirmed yet"})`;
  };

  const roster = Effect.fnUntraced(function* (id: ThreadId) {
    const candidates = (yield* listedAgents).filter(
      (row) => row.orchestratorThreadId === id && !row.settled,
    );
    const [shells, queuedRows] = yield* Effect.all([
      shellsOf(candidates.map((row) => row.threadId)),
      queue,
    ]);
    const lines: string[] = [];
    let more = 0;
    for (const row of candidates) {
      const shell = shells.get(row.threadId) ?? null;
      if (!isLive(shell)) continue;
      if (lines.length >= ROSTER_LIMIT) {
        more++;
        continue;
      }
      const next =
        row.task === undefined
          ? ""
          : `, ${describeTarget(row.task, shell)}, next ${encodeText(row.task.nextAction)}`;
      lines.push(
        `${describeChat(shell)}${row.addedBy === "user" ? ", added by the user" : ""}${next}`,
      );
    }
    if (more > 0) lines.push(`- and ${more} more: t3_orchestrator action list`);
    for (const row of queuedRows)
      if (row.orchestratorThreadId === id) lines.push(describeQueued(row));
    return lines;
  });

  const otherChats = Effect.fnUntraced(function* (projectId: ProjectId) {
    const ids = yield* projectChats(projectId, false, ROSTER_LIMIT);
    const owned = yield* ownedThreadIds(ids);
    const unowned = ids.filter((id) => !owned.has(id));
    const shells = yield* shellsOf(unowned);
    const lines: string[] = [];
    for (const id of unowned) {
      const shell = shells.get(id) ?? null;
      if (shell !== null && !isFenced(shell)) lines.push(describeChat(shell));
    }
    return lines;
  });

  const preferenceNote = (scope: string, directory: string) =>
    OrchestratorContext.readPreferences(directory).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.map((sent) =>
        sent === null
          ? ""
          : preferenceText(scope, path.join(directory, OrchestratorContext.PREFERENCES_FILE), sent),
      ),
    );

  const orchestrators = sql<Coordinator>`
    SELECT thread_id AS threadId, project_id AS projectId, title, created_at AS createdAt
    FROM orchestration_v2_projection_threads
    WHERE thread_id >= 'orchestrator:' AND thread_id < 'orchestrator;' AND thread_id NOT GLOB 'orchestrator:global:*'
      AND archived_at IS NULL AND deleted_at IS NULL
    ORDER BY created_at DESC
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orDie,
    // Unarchiving an old one leaves two; the newest is the project's.
    Effect.map((rows) =>
      rows.filter(
        (row, index) => rows.findIndex((other) => other.projectId === row.projectId) === index,
      ),
    ),
  );

  // Global works in every project, so its tasks count for the project they run in, not its host's.
  const taskProject = sql`CASE WHEN owner.thread_id GLOB 'orchestrator:global:*' THEN t.project_id ELSE COALESCE(owner.project_id,t.project_id) END`;
  const queuedProject = sql`CASE WHEN owner.thread_id GLOB 'orchestrator:global:*' THEN json_extract(q.launch,'$.projectId') ELSE owner.project_id END`;
  const deliveryCandidates = (since: string) => sql`(
    EXISTS (SELECT 1 FROM json_each(agent.task,'$.evidence') e
      WHERE json_extract(e.value,'$.stage') IN ('released','installed','confirmed')
        AND julianday(json_extract(e.value,'$.at')) >= julianday(${since}))
    OR EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.pullRequests') pr
      WHERE json_extract(pr.value,'$.snapshot.state')='merged'
        AND julianday(json_extract(pr.value,'$.snapshot.mergedAt')) >= julianday(${since})))`;
  const listed = sql`t.deleted_at IS NULL
    AND json_extract(t.payload_json,'$.lineage.relationshipToParent') IS NOT 'subagent'
    AND json_extract(t.payload_json,'$.lineage.sideChat') IS NOT 1
    AND json_extract(t.payload_json,'$.lineage.workflowStep') IS NOT 1
    AND (json_extract(t.payload_json,'$.linkOrigin') IS NULL
      OR json_extract(t.payload_json,'$.linkOrigin.adopted')=1
      OR json_extract(t.payload_json,'$.linkOrigin.access')='full-access')`;
  const handoffReports = yield* OrchestratorReports.make(projections, global, orchestrators);

  return OrchestratorStore.of({
    global,
    globalDirectory,
    task,
    saveTask: Effect.fn("OrchestratorStore.saveTask")(function* (
      threadId,
      task,
      newAssignment = false,
    ) {
      // The public task codec omits this private key. Preserve it on evidence, holds and charges.
      const encoded = task === null ? null : encodeTask(task);
      yield* sql`
        UPDATE orchestrator_agents SET review_of = CASE
          WHEN ${newAssignment ? 1 : 0} OR ${encoded} IS NULL
            OR json_extract(task, '$.nextAction') IS NOT json_extract(${encoded}, '$.nextAction')
            OR json_extract(task, '$.instructions') IS NOT json_extract(${encoded}, '$.instructions')
          THEN NULL ELSE review_of END, task = CASE
          WHEN ${encoded} IS NULL THEN NULL
          WHEN ${newAssignment ? 1 : 0} OR task IS NULL
            THEN json_set(${encoded}, '$.assignmentId', lower(hex(randomblob(16))))
          WHEN json_valid(task) AND json_type(task, '$.assignmentId') = 'text'
            THEN json_set(${encoded}, '$.assignmentId', json_extract(task, '$.assignmentId'))
          ELSE ${encoded}
        END WHERE thread_id = ${threadId}
      `.pipe(Effect.orDie);
    }),
    saveQueuedTask: Effect.fn("OrchestratorStore.saveQueuedTask")(function* (id, task) {
      const encoded = task === null ? null : encodeTask(task);
      yield* sql`UPDATE orchestrator_queue SET review_of = CASE
        WHEN json_extract(task, '$.nextAction') IS NOT json_extract(${encoded}, '$.nextAction')
          OR json_extract(task, '$.instructions') IS NOT json_extract(${encoded}, '$.instructions')
          OR json_extract(task, '$.outcome') IS NOT json_extract(${encoded}, '$.outcome')
          OR json_extract(task, '$.target') IS NOT json_extract(${encoded}, '$.target')
        THEN NULL ELSE review_of END, task=${encoded} WHERE id=${id}`.pipe(Effect.orDie);
    }),
    deliveries: Effect.fn("OrchestratorStore.deliveries")(function* (ids, since, includeGlobal) {
      const rows = yield* sql<{
        projectId: ProjectId;
        task: string | null;
        branch: string | null;
        links: string | null;
      }>`
        SELECT ${taskProject} AS projectId, agent.task,
          json_extract(t.payload_json,'$.branch') AS branch,
          json_extract(t.payload_json,'$.pullRequests') AS links
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestrator_agents agent ON agent.thread_id=t.thread_id
        LEFT JOIN orchestration_v2_projection_threads owner ON owner.thread_id=agent.orchestrator_thread_id AND owner.deleted_at IS NULL
        WHERE ${taskProject} IN ${sql.in(ids)}
          AND (${includeGlobal ? 1 : 0} OR t.thread_id NOT GLOB 'orchestrator:global:*')
          AND ${listed} AND ${deliveryCandidates(since)}
      `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
      return rows.map(({ task, links, ...row }) => ({
        ...row,
        ...taskOf(task),
        pullRequests: Option.getOrElse(decodeLinks(links), () => []),
      }));
    }),
    reviewCandidates: Effect.fn("OrchestratorStore.reviewCandidates")(function* (lookups) {
      if (!lookups.length) return new Map<ThreadId, { threadId: ThreadId; assignmentId: string }>();
      // Count across the owner's entire roster, even when one possible author is off the page.
      const rows = yield* sql<{ reviewer: ThreadId; threadId: ThreadId; assignmentId: string }>`
        SELECT json_extract(w.value,'$.reviewer') AS reviewer, a.thread_id AS threadId,
          json_extract(a.task, '$.assignmentId') AS assignmentId
        FROM json_each(${encodeReviewLookups(lookups)}) w
        JOIN orchestrator_agents a ON a.orchestrator_thread_id=json_extract(w.value,'$.owner')
        JOIN orchestration_v2_projection_threads t ON t.thread_id=a.thread_id
        WHERE a.review_of IS NULL AND json_type(a.task, '$.assignmentId')='text'
          AND t.archived_at IS NULL AND ${listed}
          AND EXISTS (SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') pr
            WHERE json_extract(pr.value,'$.source')='created'
              AND json_extract(pr.value,'$.host')=json_extract(w.value,'$.target.host')
              AND json_extract(pr.value,'$.repository')=json_extract(w.value,'$.target.repository')
              AND json_extract(pr.value,'$.number')=json_extract(w.value,'$.target.number'))
        GROUP BY w.key HAVING count(*)=1
      `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
      return new Map(rows.map((row) => [row.reviewer, row]));
    }),
    projectTaskRows: Effect.fn("OrchestratorStore.projectTaskRows")(function* (input, limit) {
      const { state, group, cursor, deliveredSince } = "projectIds" in input ? input : {};
      const term = "projectIds" in input ? input.query.trim() : "";
      const scope =
        "threadIds" in input
          ? sql`t.thread_id IN ${sql.in(input.threadIds)}`
          : sql`${taskProject} IN ${sql.in(input.projectIds)}`;
      const queuedScope =
        "threadIds" in input
          ? sql`q.thread_id IN ${sql.in(input.threadIds)}`
          : sql`${queuedProject} IN ${sql.in(input.projectIds)}`;
      const includeGlobal = "includeGlobal" in input && input.includeGlobal === true;
      const location =
        state === undefined
          ? sql``
          : state === "archived"
            ? sql`AND t.archived_at IS NOT NULL`
            : sql`AND t.archived_at IS NULL`;
      // Only skips what is certainly finished. The caller still classifies every row.
      const unfinished =
        group === "open"
          ? sql`AND t.archived_at IS NULL AND (
              json_extract(t.payload_json,'$.settledOverride') IS NOT 'settled'
              OR json_extract(t.payload_json,'$.snoozedUntil') IS NOT NULL
              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id AND r.status='queued'))`
          : sql``;
      const below =
        cursor === undefined
          ? sql``
          : sql`AND (updatedAt < ${cursor.updatedAt} OR (updatedAt=${cursor.updatedAt} AND threadId>${cursor.threadId}))`;
      const rows = yield* sql<
        Omit<ProjectTaskRow, "task" | "agents"> & { task: string | null; agents: string }
      >`
        WITH candidates AS (
          SELECT t.thread_id AS threadId,t.title,agent.task,
            ${taskProject} AS projectId,
            json_extract(t.payload_json,'$.stageStartedAt') AS stageStartedAt,
            json_extract(agent.task,'$.assignmentId') AS assignmentId, agent.review_of AS reviewOf,
            max(t.updated_at,coalesce(json_extract(agent.task,'$.updatedAt'),'')) AS updatedAt,
            owner.thread_id AS ownerThreadId,owner.title AS ownerTitle,0 AS queuedLaunch,
            json_extract(t.payload_json,'$.branch') AS branch,
            json_extract(t.payload_json,'$.pullRequests') AS pullRequests
          FROM orchestration_v2_projection_threads t
          LEFT JOIN orchestrator_agents agent ON agent.thread_id=t.thread_id
          LEFT JOIN orchestration_v2_projection_threads owner ON owner.thread_id=agent.orchestrator_thread_id AND owner.deleted_at IS NULL
          WHERE ${scope}
            AND ${listed} AND (${includeGlobal ? 1 : 0} OR t.thread_id NOT GLOB 'orchestrator:global:*')
            ${deliveredSince ? sql`AND ${deliveryCandidates(deliveredSince)}` : sql``}
            ${location}
            ${unfinished}
          UNION ALL
          SELECT q.thread_id,q.title,q.task,${queuedProject},NULL,NULL,NULL,max(q.queued_at,coalesce(json_extract(q.task,'$.updatedAt'),'')),
            owner.thread_id,owner.title,1,NULL,NULL
          FROM orchestrator_queue q
          JOIN orchestration_v2_projection_threads owner ON owner.thread_id=q.orchestrator_thread_id
          WHERE ${!deliveredSince && group !== "finished" && (!state || state === "queued" || state === "blocked") ? 1 : 0} AND owner.deleted_at IS NULL AND owner.archived_at IS NULL
            AND ${queuedScope}
            AND (json_extract(owner.payload_json,'$.linkOrigin') IS NULL
              OR json_extract(owner.payload_json,'$.linkOrigin.adopted')=1
              OR json_extract(owner.payload_json,'$.linkOrigin.access')='full-access')
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id=q.thread_id)
        ), page AS MATERIALIZED (
          SELECT threadId,projectId,title,updatedAt,ownerThreadId,ownerTitle,queuedLaunch,task,
            stageStartedAt,assignmentId,reviewOf
          FROM candidates WHERE (${term}='' OR instr(lower(title),lower(${term}))
            OR instr(lower(ownerTitle),lower(${term})) OR instr(lower(branch),lower(${term}))
            OR instr(lower(pullRequests),lower(${term}))
            OR instr(lower(json_remove(task,'$.instructions','$.assignmentId','$.recoveryChecks')),lower(${term})))
          ${below}
          ORDER BY updatedAt DESC,threadId LIMIT ${limit}
        )
        SELECT page.*,
          EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=page.threadId AND r.status='queued') AS queuedRun,
          EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=page.threadId AND r.status='queued'
            AND json_extract(r.payload_json,'$.queueHeld')=1) AS held,
          EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.thread_id=page.threadId
            AND i.type IN ('file_change','command_execution','proposed_plan','todo_list','file_search','web_search','tool_call'))
            OR EXISTS (SELECT 1 FROM orchestration_v2_projection_metadata m
              WHERE m.projection_name=${deletedWorkMark("")} || page.threadId) AS hasWork,
          (SELECT json_group_array(id) FROM (SELECT r.provider_instance_id AS id
            FROM orchestration_v2_projection_runs r
            WHERE r.thread_id=page.threadId AND r.provider_instance_id IS NOT NULL AND r.status<>'queued'
            GROUP BY r.provider_instance_id ORDER BY max(r.ordinal) DESC LIMIT 6)) AS agents
        FROM page ORDER BY updatedAt DESC,threadId
      `.pipe(Effect.orDie);
      return rows.map(({ task, agents, ...row }) => ({
        ...row,
        ...taskOf(task),
        agents: Option.getOrElse(decodeAgents(agents), () => []),
      }));
    }),
    workPage: Effect.fn("OrchestratorStore.workPage")(function* (
      { query, offset },
      projectId,
      history,
    ) {
      const search = query.trim();
      const rows = yield* sql<
        Omit<OrchestratorHistoryItem, "task" | "archived" | "addedBy"> & {
          addedBy: OrchestratorAgent["addedBy"] | null;
          task: string | null;
          archived: number;
          ownerThreadId: ThreadId | null;
        }
      >`
        SELECT t.thread_id AS threadId, ${taskProject} AS projectId, t.title,
          t.archived_at IS NOT NULL AS archived, agent.task, agent.added_by AS addedBy,
          owner.thread_id AS ownerThreadId,
          max(t.updated_at,coalesce(json_extract(agent.task,'$.updatedAt'),'')) AS updatedAt
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestrator_agents agent ON agent.thread_id=t.thread_id
        LEFT JOIN orchestration_v2_projection_threads owner ON owner.thread_id=agent.orchestrator_thread_id
        LEFT JOIN projection_projects p ON p.project_id=${taskProject}
        WHERE t.deleted_at IS NULL AND t.thread_id NOT GLOB 'orchestrator:global:*'
          AND (${projectId} IS NULL OR ${taskProject}=${projectId})
          AND (t.archived_at IS NOT NULL OR json_extract(t.payload_json,'$.settledOverride') IS 'settled') = ${history ? 1 : 0}
          AND json_extract(t.payload_json,'$.lineage.relationshipToParent') IS NOT 'subagent'
          AND json_extract(t.payload_json,'$.lineage.sideChat') IS NOT 1
          AND json_extract(t.payload_json,'$.lineage.workflowStep') IS NOT 1
          AND (${search}='' OR instr(lower(t.title),lower(${search})) OR instr(lower(p.title),lower(${search}))
            OR instr(lower(json_remove(agent.task,'$.instructions','$.assignmentId','$.recoveryChecks')),lower(${search}))
            OR instr(lower(json_extract(t.payload_json,'$.branch')),lower(${search}))
            OR instr(lower(json_extract(t.payload_json,'$.pullRequests')),lower(${search})))
        ORDER BY updatedAt DESC, t.thread_id
        LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}
      `.pipe(Effect.orDie);
      return {
        items: rows.slice(0, PAGE_SIZE).map(({ task, archived, addedBy, ...row }) => ({
          ...row,
          ...(addedBy ? { addedBy } : {}),
          ...taskOf(task),
          ...(archived ? { archived: true } : {}),
        })),
        nextOffset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
      };
    }),
    orchestrators,
    handoffReports,
    hasOrchestratorHistory: Effect.fn("OrchestratorStore.hasOrchestratorHistory")(
      function* (projectId) {
        const rows = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_threads
        WHERE project_id = ${projectId}
          AND thread_id >= 'orchestrator:' AND thread_id < 'orchestrator;' AND thread_id NOT GLOB 'orchestrator:global:*'
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
        return rows.length > 0;
      },
    ),
    listedAgents,
    agents: sql<Omit<AgentRow, "task"> & { task: string | null }>`
      SELECT a.thread_id AS threadId, a.orchestrator_thread_id AS orchestratorThreadId,
             a.added_by AS addedBy, a.reported, a.report_digest AS reportDigest, a.task,
             CASE WHEN json_valid(a.task) THEN json_extract(a.task, '$.assignmentId') END AS assignmentId,
             w.handoff_id AS handoffKey, w.retry_at AS retryAt,
             (w.worker_id IS NOT NULL AND w.notice_id IS NULL) AS awaitingNotice
      FROM orchestrator_agents a LEFT JOIN orchestrator_report_workers w
        ON w.worker_id=a.thread_id AND w.lead_id=a.orchestrator_thread_id AND w.withdrawn=0 AND a.added_by='orchestrator'
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orDie,
      Effect.map((rows) => rows.map(({ task, ...row }) => ({ ...row, ...taskOf(task) }))),
    ),
    ownerOf,
    userAskedAt: Effect.fn("OrchestratorStore.userAskedAt")(function* (orchestrator, by) {
      const until = DateTime.formatIso(by);
      const byUser = sql`m.role='user' AND json_extract(m.payload_json,'$.createdBy')='user'
        AND json_extract(m.payload_json,'$.scheduledTaskId') IS NULL`;
      // Messages can queue together. Each counts from the turn that handles it, not from its sending.
      const startedAt = sql`json_extract(r.payload_json,'$.startedAt')`;
      const heardAt = sql`CASE WHEN ${startedAt}>m.created_at THEN ${startedAt}
        WHEN ${startedAt} IS NULL AND r.status IN ('queued','preparing','starting') THEN NULL
        ELSE m.created_at END`;
      // Never earlier than the sending, so the queries also bound created_at, which has an index.
      const messages = sql`orchestration_v2_projection_messages m
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id`;
      const [asked] = yield* sql<{ at: string | null }>`
        WITH relayed AS (
          SELECT json_extract(m.payload_json,'$.senderThreadId') AS sender, m.created_at AS at
          FROM ${messages}
          WHERE m.thread_id=${orchestrator} AND m.created_at<=${until}
            AND ${heardAt}<=${until} AND m.role='user'
            AND json_extract(m.payload_json,'$.senderThreadId') GLOB 'orchestrator:global:*'
          ORDER BY ${heardAt} DESC LIMIT 1
        )
        SELECT max(at) AS at FROM (
          SELECT max(${heardAt}) AS at FROM ${messages}
          WHERE m.thread_id=${orchestrator} AND m.created_at<=${until}
            AND ${heardAt}<=${until} AND ${byUser}
          UNION ALL
          SELECT max(${heardAt}) FROM relayed CROSS JOIN ${messages}
          WHERE m.thread_id=relayed.sender AND m.created_at<=relayed.at
            AND ${heardAt}<=relayed.at AND ${byUser}
        )
      `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
      return asked?.at ? Date.parse(asked.at) : 0;
    }),
    adopt: Effect.fnUntraced(function* (id, projectId) {
      // Global sits in some project's folder, but its tasks never pass to that project's lead.
      const replaced = isGlobalOrchestratorThreadId(id)
        ? sql`thread_id GLOB 'orchestrator:global:*'`
        : sql`project_id = ${projectId} AND thread_id GLOB 'orchestrator:*' AND thread_id NOT GLOB 'orchestrator:global:*'`;
      yield* sql`
        UPDATE orchestrator_agents SET orchestrator_thread_id = ${id}, reported = ${BASELINE}, review_of = NULL
        WHERE orchestrator_thread_id IN (
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE ${replaced} AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
        )
      `;
      yield* sql`
        UPDATE orchestrator_queue SET orchestrator_thread_id = ${id}, review_of = NULL
        WHERE orchestrator_thread_id IN (
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE ${replaced} AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
        )
      `;
    }, Effect.orDie),
    projectChats,
    add: Effect.fnUntraced(function* (row) {
      yield* sql`UPDATE orchestrator_report_workers SET withdrawn=1 WHERE worker_id=${row.threadId}
        AND (lead_id<>${row.orchestratorThreadId} OR ${row.addedBy}<>'orchestrator')`.pipe(
        Effect.orDie,
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestrator_agents
          (thread_id, orchestrator_thread_id, added_by, added_at, reported, review_of, task)
        VALUES (${row.threadId}, ${row.orchestratorThreadId}, ${row.addedBy}, ${now}, ${row.reported}, ${row.reviewOf ?? null},
          json_set(${row.task ? encodeTask(row.task) : null}, '$.assignmentId', lower(hex(randomblob(16)))))
        ON CONFLICT(thread_id) DO UPDATE SET
          orchestrator_thread_id=excluded.orchestrator_thread_id, added_by=excluded.added_by,
          added_at=excluded.added_at, reported=excluded.reported, report_digest=NULL,
          task=excluded.task, review_of=excluded.review_of
        WHERE orchestrator_agents.orchestrator_thread_id <> excluded.orchestrator_thread_id
      `.pipe(Effect.orDie);
    }),
    clearMembership: Effect.fnUntraced(function* (threadId) {
      yield* sql`DELETE FROM orchestrator_agents WHERE thread_id = ${threadId}`.pipe(Effect.orDie);
    }),
    remove: Effect.fnUntraced(function* (threadId) {
      yield* sql`UPDATE orchestrator_report_workers SET withdrawn=1
        WHERE worker_id=${threadId}`;
      yield* sql`DELETE FROM orchestrator_agents WHERE thread_id = ${threadId}`;
    }, Effect.orDie),
    setReported: Effect.fnUntraced(function* (row, reported, digest = null) {
      yield* sql`
        UPDATE orchestrator_agents SET reported = ${reported}, report_digest=${digest}
        WHERE thread_id = ${row.threadId} AND orchestrator_thread_id = ${row.orchestratorThreadId}
      `.pipe(Effect.orDie);
    }),
    queue,
    queuedThreadIds: Effect.fnUntraced(function* (orchestratorThreadId) {
      const rows = yield* sql<{ readonly threadId: ThreadId }>`
        SELECT thread_id AS threadId FROM orchestrator_queue
        WHERE orchestrator_thread_id = ${orchestratorThreadId}
      `.pipe(NodeSqliteClient.readOnly, Effect.orDie);
      return rows.map((row) => row.threadId);
    }),
    queuedAssignment: Effect.fnUntraced(function* (id) {
      const [entry] = yield* sql<{
        task: string | null;
        reviewOf: string | null;
      }>`SELECT task, review_of AS reviewOf FROM orchestrator_queue WHERE id = ${id}`.pipe(
        NodeSqliteClient.readOnly,
        Effect.orDie,
      );
      return entry ? { ...taskOf(entry.task), reviewOf: entry.reviewOf } : null;
    }),
    enqueue: Effect.fnUntraced(function* (orchestratorThreadId, launch, assignment, reviewOf) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const encoded = yield* writeQueuedLaunch(launch);
      yield* sql`
        INSERT OR IGNORE INTO orchestrator_queue
          (thread_id, orchestrator_thread_id, title, launch, queued_at, task, review_of)
        VALUES (${launch.threadId}, ${orchestratorThreadId}, ${launch.title}, ${encoded}, ${now}, ${assignment ? encodeTask(assignment) : null}, ${reviewOf ?? null})
      `;
    }, Effect.orDie),
    dequeue: Effect.fnUntraced(function* (threadId) {
      const removed = yield* sql<{ readonly threadId: ThreadId }>`
        DELETE FROM orchestrator_queue WHERE thread_id = ${threadId} RETURNING thread_id AS threadId
      `;
      if (removed.length)
        yield* sql`UPDATE orchestrator_report_workers SET withdrawn=1 WHERE worker_id=${threadId}
          AND NOT EXISTS (SELECT 1 FROM orchestrator_agents a WHERE a.thread_id=${threadId}
            AND a.orchestrator_thread_id=orchestrator_report_workers.lead_id AND a.added_by='orchestrator')`;
      return removed.length > 0;
    }, Effect.orDie),
    agentLimit,
    agentLimits,
    setAgentLimit: Effect.fnUntraced(function* (projectId, limit) {
      yield* sql`
        INSERT OR REPLACE INTO orchestrator_agent_limits (project_id, agent_limit)
        VALUES (${projectId}, ${limit})
      `.pipe(Effect.orDie);
    }),
    directory,
    sharedRoots: Effect.fn("OrchestratorStore.sharedRoots")(
      function* (threadId) {
        const orchestrator = yield* liveOrchestrator(threadId);
        if (orchestrator === null) return [];
        const agent = orchestrator.id === threadId ? orchestrator : yield* shellOf(threadId);
        if (agent === null || !sameModes(agent, orchestrator)) return [];
        const root = isGlobalOrchestratorThreadId(threadId)
          ? globalDirectory
          : directory(agent.projectId);
        yield* fs.makeDirectory(root, { recursive: true });
        // Provider sandboxes compare real paths, and the state directory may sit behind a link.
        return [...new Set([root, yield* fs.realPath(root)])];
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not open the orchestrator's context folder", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    ),
    turnNote: Effect.fn("OrchestratorStore.turnNote")(
      function* (threadId) {
        const orchestrator = yield* liveOrchestrator(threadId);
        if (orchestrator === null) return undefined;
        if (isGlobalOrchestratorThreadId(threadId))
          return [
            globalOrchestratorNote(globalDirectory, yield* roster(threadId)),
            yield* preferenceNote("Environment", globalDirectory),
          ]
            .filter(Boolean)
            .join("\n");
        const self = orchestrator.id === threadId;
        const agent = self ? orchestrator : yield* shellOf(threadId);
        const context = directory(agent?.projectId ?? orchestrator.projectId);
        const mayRead =
          agent !== null && exceededDispatchModeLimit(orchestrator, agent) === undefined;
        const note = self
          ? orchestratorNote(
              context,
              yield* agentLimit(orchestrator.projectId),
              yield* roster(threadId),
              yield* otherChats(orchestrator.projectId),
              // Unknown counts as owed: a lead without the protocol cannot answer Global.
              yield* handoffReports.owed(threadId).pipe(Effect.orElseSucceed(() => true)),
            )
          : agentNote(
              orchestrator,
              mayRead ? { path: context, writable: sameModes(agent, orchestrator) } : null,
            );
        if (!mayRead) return note;
        const lead = yield* global;
        const source = lead ? yield* shellOf(lead.threadId) : null;
        const environmentPreferences =
          source && !isFenced(source) && exceededDispatchModeLimit(source, agent) === undefined
            ? yield* preferenceNote("Environment", globalDirectory)
            : "";
        const projectPreferences = yield* preferenceNote("Project", context);
        const assignment = self ? undefined : yield* task(threadId);
        return [
          note,
          environmentPreferences,
          projectPreferences,
          assignment
            ? `This assignment only, subject to the user's authorization: ${encodeTask(assignment)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n");
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read the chat's orchestrator", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(
  OrchestratorStore,
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, make),
);
