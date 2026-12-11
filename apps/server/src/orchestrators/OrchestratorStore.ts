import {
  CommandId,
  isOrchestratorThreadId,
  linkOriginIsFenced,
  MessageId,
  ModelSelection,
  ORCHESTRATOR_DEFAULT_AGENT_LIMIT,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadShell,
  type Orchestrator,
  type OrchestratorAgent,
  type OrchestratorQueuedAgent,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import {
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import { importHubs } from "./hubImport.ts";
import { agentNote, orchestratorNote } from "./orchestratorPrompt.ts";

/** Marks an agent whose past the orchestrator never asked about: only later news is reported. */
export const BASELINE = "baseline";

export interface AgentRow {
  readonly threadId: ThreadId;
  readonly orchestratorThreadId: ThreadId;
  readonly addedBy: OrchestratorAgent["addedBy"];
  /** The last news the orchestrator was told, as `OrchestratorService` keys it. */
  readonly reported: string | null;
}

export interface ListedAgent extends OrchestratorAgent {
  readonly orchestratorThreadId: ThreadId;
}

/** The launch a queued agent starts with: one with nothing that must happen at call time. */
const QueuedLaunch = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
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
    attachments: Schema.Tuple([]),
    outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
});
export type QueuedLaunch = typeof QueuedLaunch.Type;
const QueuedLaunchJson = Schema.fromJsonString(QueuedLaunch);
const decodeQueuedLaunch = Schema.decodeUnknownOption(QueuedLaunch);
const readQueuedLaunch = Schema.decodeEffect(QueuedLaunchJson);
const writeQueuedLaunch = Schema.encodeEffect(QueuedLaunchJson);

/**
 * The launch as it can wait in a queue, or undefined when it holds something only valid now, such
 * as uploaded attachments or a linked environment's word.
 */
const definedOnly = (value: object) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

export const queueableLaunch = (input: ThreadLaunchInput): QueuedLaunch | undefined => {
  const {
    commandId,
    threadId,
    projectId,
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
    ...rest
  } = input;
  if (
    threadId === undefined ||
    initialMessage === undefined ||
    initialMessage.attachments.length > 0 ||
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
        attachments: [],
        outputSchema: initialMessage.outputSchema,
      }),
      createdBy,
      creationSource,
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

/**
 * Which chats work for which orchestrator, and each orchestrator's shared folder. Sits below the
 * orchestration engine, which asks it what to tell an agent and which folder to open to it.
 */
export class OrchestratorStore extends Context.Service<
  OrchestratorStore,
  {
    /** The orchestrator in use in each project that has one. */
    readonly orchestrators: Effect.Effect<
      ReadonlyArray<Pick<Orchestrator, "threadId" | "projectId" | "title" | "createdAt">>
    >;
    readonly hasOrchestratorHistory: (projectId: ProjectId) => Effect.Effect<boolean>;
    /** Their unarchived agents, newest first. One query, since the list is read on every change. */
    readonly listedAgents: Effect.Effect<ReadonlyArray<ListedAgent>>;
    readonly agents: Effect.Effect<ReadonlyArray<AgentRow>>;
    readonly ownerOf: (threadId: ThreadId) => Effect.Effect<ThreadId | null>;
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
    readonly setReported: (row: AgentRow, reported: string | null) => Effect.Effect<void>;
    /** Every orchestrator's queued launches, oldest first. */
    readonly queue: Effect.Effect<ReadonlyArray<QueueRow>>;
    readonly queuedThreadIds: (
      orchestratorThreadId: ThreadId,
    ) => Effect.Effect<readonly ThreadId[]>;
    readonly isQueued: (id: number) => Effect.Effect<boolean>;
    /** Keeps the first launch queued under its thread id, so a retried launch queues once. */
    readonly enqueue: (orchestratorThreadId: ThreadId, launch: QueuedLaunch) => Effect.Effect<void>;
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

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { stateDir } = yield* ServerConfig;

  const shellOf = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));

  const directory = (id: ProjectId) =>
    path.join(stateDir, "orchestrators", id.replaceAll(/[^\w-]/g, "-"));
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
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.threadId)),
    );

  const listedAgents = sql<Omit<ListedAgent, "settled"> & { readonly settled: number }>`
    SELECT agent.thread_id AS threadId, agent.orchestrator_thread_id AS orchestratorThreadId,
           agent.added_by AS addedBy, thread.project_id AS projectId, thread.title,
           json_extract(thread.payload_json, '$.settledOverride') IS 'settled' AS settled
    FROM orchestrator_agents agent
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = agent.thread_id
    WHERE thread.archived_at IS NULL AND thread.deleted_at IS NULL
    ORDER BY agent.added_at DESC, agent.rowid DESC
  `.pipe(
    Effect.orDie,
    Effect.map((rows) => rows.map((row) => ({ ...row, settled: row.settled === 1 }))),
  );

  const ownerOf = (threadId: ThreadId) =>
    sql<{ readonly owner: ThreadId }>`
      SELECT orchestrator_thread_id AS owner FROM orchestrator_agents WHERE thread_id = ${threadId}
    `.pipe(
      Effect.orDie,
      Effect.map(([row]) => row?.owner ?? null),
    );

  /** The orchestrator this chat is or works for, while that orchestrator is in use. */
  const liveOrchestrator = Effect.fnUntraced(function* (threadId: ThreadId) {
    const id = isOrchestratorThreadId(threadId) ? threadId : yield* ownerOf(threadId);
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
  }>`
    SELECT id, thread_id AS threadId, orchestrator_thread_id AS orchestratorThreadId, title, launch,
           queued_at AS queuedAt
    FROM orchestrator_queue
    ORDER BY id
  `.pipe(
    Effect.orDie,
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) =>
        readQueuedLaunch(row.launch).pipe(
          Effect.map((launch): QueueRow[] => [{ ...row, launch }]),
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
    Effect.orDie,
    Effect.map((rows) => new Map(rows.map((row) => [row.projectId, row.agentLimit]))),
  );
  const agentLimit = (projectId: ProjectId) =>
    agentLimits.pipe(
      Effect.map((limits) => limits.get(projectId) ?? ORCHESTRATOR_DEFAULT_AGENT_LIMIT),
    );

  const describeQueued = (row: QueueRow) =>
    `- ${JSON.stringify(row.title)} ${row.threadId}: queued, no chat until an agent finishes`;

  const describeChat = (shell: OrchestrationV2ThreadShell) =>
    `- ${JSON.stringify(shell.title)} ${shell.id}: ${chatState(shell)}`;

  const roster = Effect.fnUntraced(function* (id: ThreadId) {
    const lines: string[] = [];
    let more = 0;
    for (const row of yield* listedAgents) {
      if (row.orchestratorThreadId !== id || row.settled) continue;
      const shell = yield* shellOf(row.threadId);
      if (!isLive(shell)) continue;
      if (lines.length >= ROSTER_LIMIT) {
        more++;
        continue;
      }
      lines.push(`${describeChat(shell)}${row.addedBy === "user" ? ", added by the user" : ""}`);
    }
    if (more > 0) lines.push(`- and ${more} more: t3_orchestrator action list`);
    for (const row of yield* queue)
      if (row.orchestratorThreadId === id) lines.push(describeQueued(row));
    return lines;
  });

  const otherChats = Effect.fnUntraced(function* (projectId: ProjectId) {
    const lines: string[] = [];
    for (const id of yield* projectChats(projectId, false, ROSTER_LIMIT)) {
      const shell = (yield* ownerOf(id)) === null ? yield* shellOf(id) : null;
      if (shell !== null && !isFenced(shell)) lines.push(describeChat(shell));
    }
    return lines;
  });

  return OrchestratorStore.of({
    orchestrators: sql<Pick<Orchestrator, "threadId" | "projectId" | "title" | "createdAt">>`
      SELECT thread_id AS threadId, project_id AS projectId, title, created_at AS createdAt
      FROM orchestration_v2_projection_threads
      WHERE thread_id >= 'orchestrator:' AND thread_id < 'orchestrator;'
        AND archived_at IS NULL AND deleted_at IS NULL
      ORDER BY created_at DESC
    `.pipe(
      Effect.orDie,
      // Unarchiving an old one leaves two; the newest is the project's.
      Effect.map((rows) =>
        rows.filter(
          (row, index) => rows.findIndex((other) => other.projectId === row.projectId) === index,
        ),
      ),
    ),
    hasOrchestratorHistory: Effect.fn("OrchestratorStore.hasOrchestratorHistory")(
      function* (projectId) {
        const rows = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_threads
        WHERE project_id = ${projectId}
          AND thread_id >= 'orchestrator:' AND thread_id < 'orchestrator;'
        LIMIT 1
      `.pipe(Effect.orDie);
        return rows.length > 0;
      },
    ),
    listedAgents,
    agents: sql<AgentRow>`
      SELECT thread_id AS threadId, orchestrator_thread_id AS orchestratorThreadId,
             added_by AS addedBy, reported
      FROM orchestrator_agents
    `.pipe(Effect.orDie),
    ownerOf,
    adopt: Effect.fnUntraced(function* (id, projectId) {
      yield* sql`
        UPDATE orchestrator_agents SET orchestrator_thread_id = ${id}, reported = ${BASELINE}
        WHERE orchestrator_thread_id IN (
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId} AND thread_id LIKE 'orchestrator:%'
            AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
        )
      `;
      yield* sql`
        UPDATE orchestrator_queue SET orchestrator_thread_id = ${id}
        WHERE orchestrator_thread_id IN (
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId} AND thread_id LIKE 'orchestrator:%'
            AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
        )
      `;
    }, Effect.orDie),
    projectChats,
    add: Effect.fnUntraced(function* (row) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT OR REPLACE INTO orchestrator_agents
          (thread_id, orchestrator_thread_id, added_by, added_at, reported)
        VALUES (${row.threadId}, ${row.orchestratorThreadId}, ${row.addedBy}, ${now}, ${row.reported})
      `.pipe(Effect.orDie);
    }),
    remove: Effect.fnUntraced(function* (threadId) {
      yield* sql`DELETE FROM orchestrator_agents WHERE thread_id = ${threadId}`.pipe(Effect.orDie);
    }),
    setReported: Effect.fnUntraced(function* (row, reported) {
      yield* sql`
        UPDATE orchestrator_agents SET reported = ${reported}
        WHERE thread_id = ${row.threadId} AND orchestrator_thread_id = ${row.orchestratorThreadId}
      `.pipe(Effect.orDie);
    }),
    queue,
    queuedThreadIds: Effect.fnUntraced(function* (orchestratorThreadId) {
      const rows = yield* sql<{ readonly threadId: ThreadId }>`
        SELECT thread_id AS threadId FROM orchestrator_queue
        WHERE orchestrator_thread_id = ${orchestratorThreadId}
      `.pipe(Effect.orDie);
      return rows.map((row) => row.threadId);
    }),
    isQueued: Effect.fnUntraced(function* (id) {
      const rows = yield* sql`SELECT 1 FROM orchestrator_queue WHERE id = ${id}`.pipe(Effect.orDie);
      return rows.length > 0;
    }),
    enqueue: Effect.fnUntraced(function* (orchestratorThreadId, launch) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const encoded = yield* writeQueuedLaunch(launch);
      yield* sql`
        INSERT OR IGNORE INTO orchestrator_queue
          (thread_id, orchestrator_thread_id, title, launch, queued_at)
        VALUES (${launch.threadId}, ${orchestratorThreadId}, ${launch.title}, ${encoded}, ${now})
      `;
    }, Effect.orDie),
    dequeue: Effect.fnUntraced(function* (threadId) {
      const removed = yield* sql<{ readonly threadId: ThreadId }>`
        DELETE FROM orchestrator_queue WHERE thread_id = ${threadId} RETURNING thread_id AS threadId
      `.pipe(Effect.orDie);
      return removed.length > 0;
    }),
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
        if (orchestrator.id !== threadId) {
          const agent = yield* shellOf(threadId);
          if (agent === null || !sameModes(agent, orchestrator)) return [];
        }
        const root = directory(orchestrator.projectId);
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
        const context = directory(orchestrator.projectId);
        if (orchestrator.id === threadId) {
          return orchestratorNote(
            context,
            yield* agentLimit(orchestrator.projectId),
            yield* roster(threadId),
            yield* otherChats(orchestrator.projectId),
          );
        }
        const agent = yield* shellOf(threadId);
        return agentNote(
          orchestrator,
          agent === null || exceededDispatchModeLimit(orchestrator, agent) !== undefined
            ? null
            : { path: context, writable: sameModes(agent, orchestrator) },
        );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read the chat's orchestrator", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(OrchestratorStore, make);
