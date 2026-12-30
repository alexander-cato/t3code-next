import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { namesComputerUseTool } from "@t3tools/shared/t3McpToolPresentation";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { exceededDispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { WITHHELD, withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { digest } from "./OrchestratorContext.ts";
import { taskStatus } from "./OrchestratorTasks.ts";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
  OrchestratorError,
  OrchestratorTask,
} from "@t3tools/contracts/orchestrators";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type OrchestratorMcpThreadTimelineItem } from "@t3tools/contracts/orchestratorMcp";
import {
  type ProjectId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";

/** How long a cut-off handoff turn may take to show a continuation before its news is local. */
const CONTINUATION_GRACE = 5 * 60_000;
/** How long other work or a pending approval may explain a missing answer. */
const ANSWER_LIMIT = 6 * 60 * 60_000;
/** `retry_at` of a worker whose news reached the lead on the ordinary path. It earns no return. */
export const NO_RETURN = 0;

type Caller = Pick<OrchestrationV2ThreadShell, "id" | "activeRunId" | "providerInstanceId">;
type Lead = { readonly threadId: ThreadId; readonly projectId: ProjectId };
interface Request {
  key: string;
  threadId: ThreadId;
  projectId: ProjectId;
  requestItemId: TurnItemId;
  requestRunId: RunId;
}
interface Row extends Request {
  cursor: string;
  runId: RunId | null;
  afterOrdinal: number | null;
  incomplete: number | null;
  readComplete: number | null;
  readItemId: TurnItemId | null;
  readThrough: number | null;
  receiptToken: string | null;
  readVersion: string | null;
  readRevision: string | null;
}

/** What a handoff without a readable answer comes to. */
interface Outlook {
  readonly failure?: string;
  readonly waiting?: boolean;
  readonly recheckAt?: number;
}

type Evidence = { threadId: ThreadId; runId?: RunId };
type WorkerReferences = {
  workerThreadId?: ThreadId;
  workerRunId?: RunId;
  workers?: Evidence[];
  nextWorkerCursor?: string;
  workersPending?: boolean;
  workersUnavailable?: boolean;
};
type Report = Request &
  WorkerReferences & {
    status: "open" | "pending" | "accepted" | "failed";
    runId?: RunId;
    itemId?: TurnItemId;
    read?: boolean;
    incomplete?: boolean;
    resumeRunId?: RunId;
    recovery?: "reissue" | "held" | "new_handoff";
  };

// Reserve space for both MCP representations, escaping and the proxy envelope.
export function fitsReportPage(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return (
    Buffer.byteLength(
      JSON.stringify({
        content: [{ type: "text", text }],
        structuredContent: value,
      }),
      "utf8",
    ) <= 7_500
  );
}

const reissueId = (request: string, source: RunId, continuation: RunId) =>
  `orchestrator-report-reissue:${digest([request, source, continuation].map(encodeURIComponent).join("/"))}`;

const unavailable = () =>
  new OrchestratorError({ message: "No report is available for this handoff." });
const decodeTask = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorTask));
const isOrchestratorError = Schema.is(OrchestratorError);
const publicError = Effect.mapError((error: unknown) =>
  isOrchestratorError(error) ? error : unavailable(),
);

const snoozeEnd = (shell: OrchestrationV2ThreadShell, now: number) => {
  const end = shell.snoozedUntil ? DateTime.toEpochMillis(shell.snoozedUntil) : 0;
  return end > now ? end : null;
};

/** Why a chat stays asleep, so an answer it already gave has to wait. */
const heldBy = (shell: OrchestrationV2ThreadShell, now: number) => {
  if (shell.latestRunStopRequested) return "the lead was stopped.";
  if (shell.settledOverride === "settled") return "the lead's chat is closed.";
  if (shell.status === "failed" && shell.lastErrorClass === "usage_limit") {
    const resetAt = shell.limitRecovery?.resetAt;
    return `the lead reached its provider's usage limit${resetAt ? `, which resets at ${resetAt}` : ""}.`;
  }
  const end = snoozeEnd(shell, now);
  return end === null
    ? null
    : `the lead is snoozed until ${DateTime.formatIso(DateTime.makeUnsafe(end))}.`;
};

const reachable = (shell: OrchestrationV2ThreadShell) =>
  shell.archivedAt === null &&
  shell.deletedAt === null &&
  shell.linkOrigin === undefined &&
  shell.interactionMode === "default" &&
  (shell.pendingRuntimeRequest === null || shell.pendingRuntimeRequest.blocking === false);

const available = (shell: OrchestrationV2ThreadShell | null, now: number) =>
  shell !== null && reachable(shell) && heldBy(shell, now) === null;

export const make = Effect.fnUntraced(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadShell" | "getTimelinePage"
  >,
  global: Effect.Effect<Lead | null>,
  orchestrators: Effect.Effect<ReadonlyArray<Lead>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const startedAt = yield* Clock.currentTimeMillis;
  // Recorded once, by the first server that returns outcomes unasked. Older unread ones wait for a
  // check-in, so an update reopens no old conversation. Later restarts still owe what came after.
  const returnsSince = "orchestrator-returns-since";
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${returnsSince}, 1, 0, ${DateTime.formatIso(DateTime.makeUnsafe(startedAt))})
    ON CONFLICT (projection_name) DO NOTHING
  `.pipe(Effect.orDie);
  const [recorded] = yield* sql<{ at: string }>`
    SELECT updated_at AS at FROM orchestration_v2_projection_metadata
    WHERE projection_name=${returnsSince}
  `.pipe(Effect.orDie);
  const since = recorded!.at;
  const liveProject = (project: ProjectId) =>
    sql`SELECT 1 FROM projection_projects WHERE project_id=${project} AND archived_at IS NULL AND deleted_at IS NULL`.pipe(
      Effect.map((rows) => rows.length === 1),
    );
  const parties = Effect.fnUntraced(function* (caller: Caller) {
    const recipient = yield* global;
    if (!recipient || !isOrchestratorThreadId(caller.id)) return yield* unavailable();
    const now = yield* Clock.currentTimeMillis;
    const host = yield* projections.getThreadShell(recipient.threadId);
    if (!host || !available(host, now) || !(yield* liveProject(host.projectId)))
      return yield* unavailable();
    const self = caller.id === host.id ? host : yield* projections.getThreadShell(caller.id);
    if (
      !self ||
      !available(self, now) ||
      !self.activeRunId ||
      self.status !== "running" ||
      self.activeRunId !== caller.activeRunId ||
      self.providerInstanceId !== caller.providerInstanceId ||
      (self.id !== host.id && isGlobalOrchestratorThreadId(self.id))
    )
      return yield* unavailable();
    return { host, self, now, runId: self.activeRunId, leads: yield* orchestrators };
  });

  // Only the recovery service's accepted command *and* its projected child prove continuation.
  // Stale restart commands can be accepted without creating a run.
  // A restart can also resume a finished turn for its background work. That moves a worker's
  // result to the later run, but must not disturb a lead's submitted answer.
  const trace = Effect.fnUntraced(function* (threadId: ThreadId, source: RunId, worker = false) {
    const seen = new Set<RunId>();
    let id = source;
    while (!seen.has(id)) {
      seen.add(id);
      const [run] = yield* sql<{ status: string; endedAt: string | null }>`
        SELECT status,completed_at AS endedAt FROM orchestration_v2_projection_runs r WHERE thread_id=${threadId} AND run_id=${id}
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i WHERE i.run_id=r.run_id
          AND i.type='run_interrupt_request' AND i.status <> 'cancelled')
      `;
      if (!run) return;
      const settled =
        run.status === "completed" || run.status === "waiting"
          ? ({ id, status: run.status } as const)
          : undefined;
      if (run.status === "running") return { id, status: run.status } as const;
      if (settled && !worker) return settled;
      if (["queued", "preparing", "starting"].includes(run.status))
        return { id, status: "binding" } as const;
      if (!settled && run.status !== "cancelled" && run.status !== "failed") return;
      const [child] = yield* sql<{ id: RunId }>`
        SELECT r.run_id AS id FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id AND r.thread_id=m.thread_id
        JOIN orchestration_v2_projection_runs parent ON parent.run_id=${id} AND parent.thread_id=r.thread_id
        JOIN orchestration_command_receipts c ON c.command_id=${"command:restart-continuation:" + id}
        WHERE m.message_id=${"message:restart-continuation:" + id} AND m.thread_id=${threadId}
          AND m.role='user' AND c.aggregate_kind='thread' AND c.aggregate_id=m.thread_id
          AND c.command_type='message.dispatch' AND c.status='accepted'
          AND json_extract(m.payload_json,'$.createdBy')='agent'
          AND json_extract(m.payload_json,'$.creationSource')='server'
          AND json_extract(r.payload_json,'$.userMessageId')=m.message_id
          AND json_extract(r.payload_json,'$.restartContinuationOfRunId')=parent.run_id
          AND r.provider_instance_id=parent.provider_instance_id AND r.ordinal>parent.ordinal
      `;
      if (!child) {
        // A reservation, outbox entry or unbound message only keeps the watch alive.
        // None is proof that the continuation actually ran.
        const pending = yield* sql`
          SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE effect_id=${"effect:restart-continuation:" + id} AND thread_id=${threadId}
            AND status IN ('pending','running')
          UNION ALL
          SELECT 1 FROM orchestration_command_receipts c
          LEFT JOIN orchestration_v2_projection_messages m
            ON m.message_id=${"message:restart-continuation:" + id} AND m.thread_id=c.aggregate_id
          WHERE c.command_id=${"command:restart-continuation:" + id}
            AND c.aggregate_id=${threadId} AND c.aggregate_kind='thread'
            AND c.command_type='message.dispatch' AND c.status='accepted'
            AND (c.result_sequence=0 OR m.message_id IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.run_id=m.run_id AND r.thread_id=c.aggregate_id)
        `;
        if (pending.length) return { id, status: "binding" } as const;
        return (
          settled ??
          ({ id, status: "ended", endedAt: run.endedAt ? Date.parse(run.endedAt) : 0 } as const)
        );
      }
      id = child.id;
    }
  });

  const lineage = Effect.fnUntraced(function* (threadId: ThreadId, source: RunId) {
    const result = yield* trace(threadId, source);
    if (result && result.status !== "binding" && result.status !== "ended") return result;
  });

  // A completed restart is evidence of recovery, never a substitute answer. Only the original
  // Global may reissue this specific missed return through its normal project handoff guards.
  const missed = Effect.fnUntraced(function* (
    host: ThreadId,
    lead: OrchestrationV2ThreadShell,
    key: string,
    source: RunId,
    continuation: RunId,
  ) {
    const id = reissueId(key, source, continuation);
    const [match] = yield* sql<{ child: RunId | null; issued: string | null }>`
      SELECT child.run_id AS child, c.status AS issued
      FROM orchestration_v2_projection_runs recovered
      LEFT JOIN orchestration_command_receipts c ON c.command_id=${id}
        AND (c.status='rejected' OR c.result_sequence>0)
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.message_id='message:' || c.command_id AND m.thread_id=recovered.thread_id
        AND c.aggregate_kind='thread' AND c.aggregate_id=m.thread_id
        AND c.status='accepted' AND c.command_type='message.dispatch'
        AND m.role='user' AND json_extract(m.payload_json,'$.createdBy')='agent'
        AND json_extract(m.payload_json,'$.creationSource')='mcp'
        AND json_extract(m.payload_json,'$.senderThreadId')=${host}
      LEFT JOIN orchestration_v2_projection_runs child
        ON child.run_id=m.run_id AND child.thread_id=m.thread_id
        AND child.ordinal>recovered.ordinal AND child.provider_instance_id=recovered.provider_instance_id
        AND json_extract(child.payload_json,'$.userMessageId')=m.message_id
      WHERE recovered.run_id=${continuation} AND recovered.thread_id=${lead.id}
        AND recovered.provider_instance_id=${lead.providerInstanceId} AND recovered.status='completed'
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs later
          JOIN orchestration_v2_projection_turn_items i ON i.run_id=later.run_id
          WHERE later.thread_id=recovered.thread_id AND later.ordinal>=recovered.ordinal
            AND i.type='run_interrupt_request' AND i.status<>'cancelled'
        )
    `;
    if (!match || lead.limitRecovery?.autoResume || lead.limitRecovery?.snooze)
      return { recovery: "held" } as const;
    if (match.child) {
      const child = yield* lineage(lead.id, match.child);
      if (child?.status === "running") return { resumeRunId: child.id };
      return { recovery: child?.status === "completed" ? "new_handoff" : "held" } as const;
    }
    if (match.issued === "rejected") return { recovery: "new_handoff" } as const;
    if (match.issued || lead.activeRunId || lead.status !== "completed")
      return { recovery: "held" } as const;
    return { recovery: "reissue" } as const;
  });

  const rows = (
    host: ThreadId,
    lead: ThreadId | undefined,
    input: {
      key?: string | undefined;
      cursor?: string | undefined;
      inbox?: boolean;
      starter?: RunId;
      outstanding?: boolean;
      unannounced?: boolean;
      projectId?: ProjectId | undefined;
    },
  ) => sql<Row>`
    SELECT m.message_id AS key,m.thread_id AS threadId,t.project_id AS projectId,
      m.run_id AS requestRunId,starter.turn_item_id AS requestItemId,
      receipt.run_id AS runId,receipt.after_ordinal AS afterOrdinal,
      receipt.incomplete,receipt.read_complete AS readComplete,receipt.read_item_id AS readItemId,receipt.read_through AS readThrough,receipt.receipt_token AS receiptToken,receipt.read_version AS readVersion,receipt.read_revision AS readRevision,
      ${
        input.inbox || input.unannounced
          ? sql`coalesce(result.completed_at, r.completed_at, '')`
          : input.outstanding
            ? sql`CASE WHEN receipt.run_id IS NULL OR result.status IN ('failed','cancelled') THEN '1' ELSE '0' END`
            : sql`''`
      } || ':' || printf('%020d',c.result_sequence) AS cursor
    FROM orchestration_command_receipts c
    JOIN orchestration_v2_projection_messages m ON m.message_id='message:' || c.command_id AND m.thread_id=c.aggregate_id
    JOIN orchestration_v2_projection_runs r ON r.run_id=m.run_id AND r.thread_id=m.thread_id
    JOIN orchestration_v2_projection_turn_items starter ON starter.run_id=m.run_id
      AND starter.thread_id=m.thread_id AND starter.type='user_message'
      AND json_extract(starter.payload_json,'$.messageId')=m.message_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id=m.thread_id
    JOIN projection_projects p ON p.project_id=t.project_id
    LEFT JOIN orchestrator_reports receipt ON receipt.handoff_id=m.message_id
      AND receipt.recipient_id=${host} AND receipt.lead_id=m.thread_id AND receipt.project_id=t.project_id
    LEFT JOIN orchestration_v2_projection_runs result ON result.run_id=receipt.run_id AND result.thread_id=m.thread_id
    WHERE c.command_id GLOB 'orchestrator-handoff:*' AND c.aggregate_kind='thread'
      AND c.command_type='message.dispatch' AND c.status='accepted'
      AND m.role='user' AND json_extract(m.payload_json,'$.createdBy')='agent'
      AND json_extract(m.payload_json,'$.creationSource')='mcp'
      AND json_extract(m.payload_json,'$.senderThreadId')=${host}
      AND json_extract(r.payload_json,'$.userMessageId')=m.message_id
      AND p.archived_at IS NULL AND p.deleted_at IS NULL AND t.archived_at IS NULL AND t.deleted_at IS NULL
      ${lead ? sql`AND m.thread_id=${lead}` : sql``}
      ${input.projectId ? sql`AND t.project_id=${input.projectId}` : sql``}
      ${input.key ? sql`AND m.message_id=${input.key}` : sql``}
      ${input.outstanding ? sql`AND coalesce(receipt.read_complete,0)=0` : sql``}
      ${input.starter ? sql`AND m.run_id=${input.starter} AND receipt.handoff_id IS NULL` : sql``}
      ${input.inbox ? sql`AND receipt.read_complete<>1 AND result.status='completed'` : sql``}
      ${
        input.unannounced
          ? sql`AND coalesce(receipt.read_complete,0)=0
              AND coalesce(result.completed_at, r.completed_at) > ${since}
              AND coalesce(result.status, r.status) IN ('completed','failed','cancelled')
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items stop
              WHERE stop.run_id=coalesce(receipt.run_id, m.run_id)
              AND stop.type='run_interrupt_request' AND stop.status<>'cancelled')
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages told
              WHERE told.thread_id=${host} AND told.message_id GLOB 'message:orchestrator-result:*'
              AND instr(told.payload_json, m.message_id || ' ' || coalesce(receipt.run_id, m.run_id)))`
          : sql``
      }
      ${input.cursor ? sql`AND cursor < ${input.cursor}` : sql``}
    ORDER BY cursor DESC LIMIT 41
  `;

  // Any request from the current Global that it has not read to the end. An accepted answer can
  // still turn out blank or cut and be asked for again, so only its full read ends what the lead
  // may owe. A request from a peer lead or a replaced Global can never be read, so it is not owed.
  const owed = Effect.fn("OrchestratorReports.owed")(function* (lead: ThreadId) {
    const host = yield* global;
    if (!host) return false;
    return (yield* rows(host.threadId, lead, { outstanding: true })).length > 0;
  }, NodeSqliteClient.readOnly);

  // Only a new MCP launch during the authenticated starter can opt a worker into split delivery.
  // The launch service uses its command id for both the new thread and its initial message.
  const linkLaunch = Effect.fn("OrchestratorReports.linkLaunch")(
    function* (caller: Caller, worker: ThreadId) {
      const host = yield* global;
      if (!host || !caller.activeRunId) return;
      const [root] = yield* sql<{ id: RunId }>`
        WITH RECURSIVE parents(id) AS (
          SELECT ${caller.activeRunId}
          UNION
          SELECT json_extract(r.payload_json,'$.restartContinuationOfRunId')
          FROM parents JOIN orchestration_v2_projection_runs r ON r.run_id=parents.id
          WHERE r.thread_id=${caller.id} AND json_extract(r.payload_json,'$.restartContinuationOfRunId') IS NOT NULL
        )
        SELECT r.run_id AS id FROM parents JOIN orchestration_v2_projection_runs r ON r.run_id=parents.id
        WHERE r.thread_id=${caller.id} AND json_extract(r.payload_json,'$.restartContinuationOfRunId') IS NULL
      `;
      if (!root || (yield* lineage(caller.id, root.id))?.id !== caller.activeRunId) return;
      const [request] = yield* rows(host.threadId, caller.id, { starter: root.id });
      if (!request) return;
      const shell = yield* projections.getThreadShell(caller.id);
      if (
        shell?.activeRunId !== caller.activeRunId ||
        shell.providerInstanceId !== caller.providerInstanceId ||
        shell.latestRunStopRequested ||
        shell.status !== "running"
      )
        return;
      yield* sql`
        INSERT OR IGNORE INTO orchestrator_report_workers(worker_id,lead_id,recipient_id,handoff_id)
        VALUES (${worker},${caller.id},${host.threadId},${request.key})
      `;
    },
    sql.withTransaction,
    publicError,
  );

  const recordNotice = (worker: ThreadId, key: string, run: RunId, id: string, retryAt: number) =>
    sql`UPDATE orchestrator_report_workers SET notice_id=${id}, worker_run_id=${run}, retry_at=${retryAt}
        WHERE worker_id=${worker} AND handoff_id=${key} AND withdrawn=0 AND notice_id IS NULL`.pipe(
      Effect.orDie,
    );
  const closeRetry = (key: string) =>
    sql`UPDATE orchestrator_report_workers SET retry_at=NULL
        WHERE handoff_id=${key} AND notice_id IS NOT NULL`.pipe(Effect.orDie);

  // A direct launch can be in flight before thread.create commits. Its reservation expires
  // with the call. Only the persisted queue or projected run can establish startup after restart.
  const launching = new Map<ThreadId, number>();
  const duringLaunch = <A, E, R>(id: ThreadId, launch: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => launching.set(id, (launching.get(id) ?? 0) + 1)),
      () => launch,
      () =>
        Effect.sync(() => {
          const left = (launching.get(id) ?? 1) - 1;
          if (left) launching.set(id, left);
          else launching.delete(id);
        }),
    );

  // Sending the last recovery check spends the budget, but the lead can still resume the worker
  // until the turn that check started, or its restart continuation, has ended.
  const lastCheckAnswered = Effect.fnUntraced(function* (
    lead: OrchestrationV2ThreadShell,
    sentAt: string,
    now: number,
  ) {
    const [check] = yield* sql<{ id: RunId }>`
      SELECT run_id AS id FROM orchestration_v2_projection_runs
      WHERE thread_id=${lead.id} AND (completed_at>${sentAt}
        OR status IN ('queued','preparing','starting','running','waiting'))
      ORDER BY ordinal LIMIT 1
    `;
    if (!check) return false;
    const answer = yield* trace(lead.id, check.id);
    if (answer?.status === "ended")
      return (
        lead.latestRunId !== answer.id ||
        now >= Math.max(answer.endedAt, startedAt) + CONTINUATION_GRACE
      );
    return !answer || answer.status === "completed";
  });

  const linkedWorkers = Effect.fnUntraced(function* (
    host: ThreadId,
    lead: OrchestrationV2ThreadShell,
    key: string,
    now: number,
  ) {
    const links = yield* sql<{
      id: ThreadId;
      starter: RunId | null;
      provider: string | null;
      run: RunId | null;
      notice: string | null;
      retryAt: number | null;
      queued: number;
      member: number;
      withdrawn: number;
      removed: number;
      starting: number;
      task: string | null;
    }>`
      SELECT w.worker_id AS id,r.run_id AS starter,r.provider_instance_id AS provider,w.worker_run_id AS run,
        w.notice_id AS notice,w.retry_at AS retryAt,q.thread_id IS NOT NULL AS queued,
        a.thread_id IS NOT NULL AS member,w.withdrawn,
        (t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL) AS removed,
        (t.thread_id IS NOT NULL AND r.status IN ('queued','preparing','starting')) AS starting,a.task
      FROM orchestrator_report_workers w
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id=w.worker_id
      LEFT JOIN orchestrator_agents a ON a.thread_id=w.worker_id
        AND a.orchestrator_thread_id=w.lead_id AND a.added_by='orchestrator'
      LEFT JOIN orchestrator_queue q ON q.thread_id=w.worker_id AND q.orchestrator_thread_id=w.lead_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id=w.worker_id
        AND json_extract(r.payload_json,'$.userMessageId')=w.worker_id
      WHERE w.handoff_id=${key} AND w.recipient_id=${host} AND w.lead_id=${lead.id}
      ORDER BY w.worker_id
    `;
    const workers: Array<(typeof links)[number]> = [];
    let waiting = 0;
    let pending = false;
    for (const link of links) {
      if (link.withdrawn || link.removed) continue;
      if (link.queued || launching.has(link.id)) {
        waiting++;
        continue;
      }
      if (!link.member || !link.starter) continue;
      const shell = yield* projections.getThreadShell(link.id);
      if (link.starting && !shell?.latestRunId) {
        waiting++;
        continue;
      }
      if (!shell?.latestRunId) continue;
      if (
        shell.projectId !== lead.projectId ||
        shell.providerInstanceId !== link.provider ||
        shell.deletedAt ||
        shell.archivedAt ||
        shell.linkOrigin ||
        shell.status === "rolled_back" ||
        shell.latestRunStopRequested ||
        (shell.settledOverride === "settled" && !link.notice) ||
        exceededDispatchModeLimit(lead, shell) ||
        exceededDispatchModeLimit(shell, lead)
      )
        continue;
      const origin = yield* trace(link.id, link.starter, true);
      // Until the lead has its news, a worker resumed by a later message still owes a result.
      if (
        link.notice &&
        (!origin || shell.latestRunId !== origin.id || (link.run && link.run !== origin.id))
      )
        continue;
      // An answered last check leaves a gap. Its final notice is local, so siblings need not wait.
      if (!link.notice && origin?.status !== "binding" && link.task) {
        const task = Option.getOrUndefined(decodeTask(link.task));
        if (
          task &&
          taskStatus(shell, task).reason === "recovery" &&
          !ProjectionStore.isSnoozed(shell, now) &&
          (yield* lastCheckAnswered(lead, task.updatedAt, now))
        )
          continue;
      }
      // The lead settles workers it has accepted. Their results still belong to the request.
      if (
        !available({ ...shell, settledOverride: null }, now) ||
        !origin ||
        !["completed", "ended"].includes(origin.status) ||
        shell.activeRunId ||
        !link.notice ||
        !link.run
      )
        pending = true;
      workers.push(link);
    }
    return {
      workers,
      pending: pending || waiting > 0,
      unavailable: workers.length + waiting < links.length,
    };
  });

  const references = Effect.fnUntraced(function* (
    host: ThreadId,
    lead: OrchestrationV2ThreadShell,
    key: string,
    now: number,
    cursor?: string,
  ) {
    const { workers, pending, unavailable: missing } = yield* linkedWorkers(host, lead, key, now);
    const refs: WorkerReferences = {
      ...(pending ? { workersPending: true } : {}),
      ...(missing ? { workersUnavailable: true } : {}),
    };
    const start = cursor ? workers.findIndex((w) => digest(w.id) === cursor) + 1 : 0;
    if (cursor && !start) return yield* unavailable();
    if (workers.length === 1 && !cursor) {
      refs.workerThreadId = workers[0]!.id;
      if (workers[0]!.run) refs.workerRunId = workers[0]!.run;
    } else if (workers.length) {
      const page = workers.slice(start, start + 5);
      refs.workers = page.map(({ id, run }) => ({ threadId: id, ...(run ? { runId: run } : {}) }));
      if (start + page.length < workers.length) refs.nextWorkerCursor = digest(page.at(-1)!.id);
    }
    return refs;
  });

  const describe = Effect.fnUntraced(function* (
    context: Effect.Success<ReturnType<typeof parties>>,
    row: Row,
    workerCursor?: string,
    evenIfHeld = false,
  ) {
    const { host, self, now, leads } = context;
    const { key, threadId, projectId, requestItemId, requestRunId, runId, afterOrdinal } = row;
    if (!leads.some((entry) => entry.threadId === threadId && entry.projectId === projectId))
      return;
    const lead = self.id === threadId ? self : yield* projections.getThreadShell(threadId);
    if (
      !lead ||
      lead.projectId !== projectId ||
      !(evenIfHeld ? reachable(lead) : available(lead, now)) ||
      exceededDispatchModeLimit(host, lead)
    )
      return;
    const starter = yield* lineage(threadId, requestRunId);
    if (!starter || starter.status === "waiting") return;
    const [source] = (yield* projections.getTimelinePage(threadId, {
      itemId: requestItemId,
      view: "messages",
      limit: 1,
    })).items;
    if (
      source?.visibility !== "local" ||
      source.sourceThreadId !== threadId ||
      source.sourceItemId !== requestItemId ||
      source.item.type !== "user_message" ||
      source.item.runId !== requestRunId ||
      source.item.messageId !== key
    )
      return;
    const request: Request & WorkerReferences = {
      key,
      threadId,
      projectId,
      requestItemId,
      requestRunId,
      ...(row.incomplete ? { incomplete: true } : {}),
      ...(self.id === lead.id ? yield* references(host.id, lead, key, now, workerCursor) : {}),
    };
    if (!runId || afterOrdinal === null) return { ...request, status: "open" } satisfies Report;
    const result = yield* lineage(threadId, runId);
    const failed = { ...request, runId, status: "failed" } satisfies Report;
    if (!result) return { ...failed, recovery: "held" } satisfies Report;
    if (result.id !== runId) {
      if (result.status === "running") return { ...failed, resumeRunId: result.id };
      if (result.status !== "completed") return { ...failed, recovery: "held" } satisfies Report;
      return { ...failed, ...(yield* missed(host.id, lead, key, runId, result.id)) };
    }
    if (result.status !== "completed")
      return { ...request, runId, status: "pending" } satisfies Report;

    // Select the terminal item before testing it. Earlier narration cannot stand in for a silent final.
    const [last, previous] = yield* sql<{
      id: TurnItemId;
      root: number;
      ordinal: number;
      asyncAfter: number;
    }>`
      SELECT i.turn_item_id AS id,i.ordinal,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items notice
          WHERE notice.run_id=i.run_id AND notice.ordinal>i.ordinal AND notice.type='assistant_message'
          AND json_extract(notice.payload_json,'$.delivery')='async') AS asyncAfter, (i.node_id IS NULL OR i.node_id=json_extract(r.payload_json,'$.rootNodeId')
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_nodes n
          WHERE n.node_id=i.node_id AND n.run_id=i.run_id AND n.thread_id=i.thread_id
          AND n.kind='assistant_message' AND n.parent_node_id=json_extract(r.payload_json,'$.rootNodeId'))
        -- StepRetention drops a finished step's node; its item stands for it.
        OR (i.type='assistant_message' AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_nodes n WHERE n.node_id=i.node_id))) AS root
      FROM orchestration_v2_projection_turn_items i JOIN orchestration_v2_projection_runs r ON r.run_id=i.run_id
      WHERE i.thread_id=${threadId} AND i.run_id=${runId} AND i.ordinal>${afterOrdinal}
        AND i.type NOT IN ('checkpoint','reasoning')
        AND (i.type<>'assistant_message' OR json_extract(i.payload_json,'$.delivery') IS NOT 'async')
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items steer
          WHERE steer.run_id=i.run_id AND steer.ordinal>${afterOrdinal} AND steer.type='user_message')
      ORDER BY i.ordinal DESC LIMIT 2
    `;
    if (
      !last?.root ||
      previous?.ordinal === last.ordinal ||
      (row.readItemId && row.readItemId !== last.id)
    )
      return failed;
    const [answer] = (yield* projections.getTimelinePage(threadId, {
      itemId: last.id,
      view: "messages",
      limit: 1,
    })).items;
    const item = answer?.item;
    if (
      answer?.visibility !== "local" ||
      answer.sourceThreadId !== threadId ||
      answer.sourceItemId !== last.id ||
      item?.type !== "assistant_message" ||
      item.id !== last.id ||
      item.runId !== runId ||
      item.parentItemId !== null ||
      item.status !== "completed" ||
      item.streaming ||
      item.delivery === "async" ||
      (last.asyncAfter === 1 && item.phase !== "final_answer") ||
      (item.phase !== undefined && item.phase !== "final_answer") ||
      !item.text.trim()
    )
      return failed;
    return {
      ...request,
      runId,
      itemId: item.id,
      status: "accepted",
      read: !!row.readComplete && row.readVersion === digest(item.text),
    } satisfies Report;
  });

  // A notice remains evidence of the lead's earlier attempt after a worker is reused.
  // It cannot supply current worker data or authorize a return on its own.
  const noticeAttempt = Effect.fnUntraced(function* (
    lead: OrchestrationV2ThreadShell,
    request: RunId,
    worker: ThreadId,
    command: string,
  ) {
    const [notice] = yield* sql<{ id: RunId | null; stopped: number }>`
      SELECT r.run_id AS id, EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs later
        JOIN orchestration_v2_projection_turn_items i ON i.run_id=later.run_id
        WHERE later.thread_id=r.thread_id AND later.ordinal>=r.ordinal
          AND i.type='run_interrupt_request' AND i.status<>'cancelled'
      ) AS stopped
      FROM orchestration_command_receipts c
      JOIN orchestration_v2_projection_runs starter ON starter.thread_id=c.aggregate_id
        AND starter.run_id=${request} AND starter.provider_instance_id=${lead.providerInstanceId}
      JOIN orchestration_v2_projection_messages m ON m.thread_id=c.aggregate_id
        AND m.message_id='message:' || c.command_id AND m.role='user'
        AND json_extract(m.payload_json,'$.createdBy')='agent'
        AND json_extract(m.payload_json,'$.creationSource')='server'
        AND json_extract(m.payload_json,'$.notification.source.kind')='subagent'
        AND json_extract(m.payload_json,'$.notification.source.childThreadId')=${worker}
      LEFT JOIN orchestration_v2_projection_runs r ON r.thread_id=c.aggregate_id AND r.run_id=m.run_id
      WHERE c.command_id=${command} AND c.command_id GLOB 'orchestrator-news:*'
        AND c.aggregate_id=${lead.id} AND c.aggregate_kind='thread'
        AND c.status='accepted' AND c.command_type='message.dispatch' AND c.result_sequence>0
        AND (r.run_id IS NULL OR (r.provider_instance_id=starter.provider_instance_id
          AND r.ordinal>starter.ordinal AND json_extract(r.payload_json,'$.userMessageId')=m.message_id))
    `;
    if (!notice || notice.stopped) return;
    if (!notice.id || lead.activeRunId === notice.id) return "wait" as const;
    const attempted = yield* trace(lead.id, notice.id);
    if (!attempted || attempted.status === "ended") return;
    return attempted.status === "completed" ? { id: attempted.id } : ("wait" as const);
  });

  const boundToNotice = Effect.fnUntraced(function* (
    host: ThreadId,
    lead: OrchestrationV2ThreadShell,
    row: Row,
  ) {
    if (!row.runId) return true;
    const previous = yield* sql<{ worker: ThreadId; notice: string }>`
      SELECT worker_id AS worker,notice_id AS notice FROM orchestrator_report_workers
      WHERE recipient_id=${host} AND lead_id=${lead.id} AND handoff_id=${row.key}
        AND notice_id IS NOT NULL AND worker_run_id IS NOT NULL
    `;
    for (const entry of previous) {
      const attempt = yield* noticeAttempt(lead, row.requestRunId, entry.worker, entry.notice);
      if (attempt && attempt !== "wait" && attempt.id === row.runId) return true;
    }
    return false;
  });

  const route = Effect.fn("OrchestratorReports.route")(
    function* (
      lead: OrchestrationV2ThreadShell,
      worker: OrchestrationV2ThreadShell,
      key: string,
      now: number,
      delivered: boolean,
    ) {
      const recipient = yield* global;
      if (
        !recipient ||
        !worker.latestRunId ||
        worker.latestRunStopRequested ||
        worker.settledOverride === "settled" ||
        worker.projectId !== lead.projectId ||
        lead.latestRunStopRequested ||
        lead.settledOverride === "settled"
      )
        return;
      const [link] = yield* sql<{
        starter: RunId;
        workerRun: RunId | null;
        notice: string | null;
        retryAt: number | null;
      }>`
        SELECT r.run_id AS starter, w.worker_run_id AS workerRun, w.notice_id AS notice,
               w.retry_at AS retryAt
        FROM orchestrator_report_workers w
        JOIN orchestrator_agents a ON a.thread_id=w.worker_id AND a.orchestrator_thread_id=w.lead_id
        JOIN orchestration_v2_projection_runs r ON r.thread_id=w.worker_id
          AND json_extract(r.payload_json,'$.userMessageId')=w.worker_id
        WHERE w.worker_id=${worker.id} AND w.withdrawn=0 AND r.provider_instance_id=${worker.providerInstanceId}
          AND w.handoff_id=${key} AND w.lead_id=${lead.id}
          AND w.recipient_id=${recipient.threadId} AND a.added_by='orchestrator'
      `;
      if (
        !link ||
        delivered !== !!link.notice ||
        (delivered && (!link.retryAt || link.workerRun !== worker.latestRunId))
      ) {
        return;
      }
      if (
        delivered &&
        (yield* sql`SELECT 1 FROM orchestration_command_receipts
          WHERE command_id=${"orchestrator-return:" + digest(key)}
            AND (status='rejected' OR result_sequence>0)`).length
      )
        return;
      const origin = yield* trace(worker.id, link.starter, true);
      if (origin?.id !== worker.latestRunId) {
        return;
      }
      if (origin.status === "binding") return "wait" as const;
      const [row] = yield* rows(recipient.threadId, lead.id, { key });
      if (!row || row.projectId !== lead.projectId || row.readItemId) {
        return;
      }
      const host = yield* projections.getThreadShell(recipient.threadId);
      const leads = yield* orchestrators;
      if (delivered && (host?.latestRunStopRequested || host?.settledOverride === "settled"))
        return "cancel" as const;
      if (
        !host ||
        host.latestRunStopRequested ||
        host.settledOverride === "settled" ||
        !leads.some((entry) => entry.threadId === lead.id && entry.projectId === lead.projectId) ||
        exceededDispatchModeLimit(host, lead) ||
        lead.linkOrigin ||
        host.linkOrigin ||
        !(yield* liveProject(host.projectId))
      )
        return;
      if (!available(host, now) || !available(lead, now)) {
        return "wait" as const;
      }
      const starter = yield* trace(lead.id, row.requestRunId);
      // Nothing can answer a request whose own turn was stopped, so its news is local again.
      if (!starter) {
        return;
      }
      if (starter.status === "binding") {
        // A continuation is queued, starting or still only reserved: it can still answer.
        return "wait" as const;
      }
      if (starter.status === "ended") {
        // A cut starter can precede its continuation's outbox entry. Hold unsent news briefly,
        // also after a restart. A newer turn or the end of the grace period settles the question.
        return lead.latestRunId === starter.id &&
          now < Math.max(starter.endedAt, startedAt) + CONTINUATION_GRACE
          ? ("wait" as const)
          : undefined;
      }
      const current: Report | undefined = yield* describe(
        { host, self: host, runId: row.requestRunId, leads, now },
        row,
      );
      if (current?.status === "pending") {
        return "wait" as const;
      }
      if (
        !current ||
        (current.status !== "open" &&
          !(current.status === "failed" && !current.recovery && !current.resumeRunId))
      ) {
        return;
      }
      if (link.notice) {
        const { workers, pending } = yield* linkedWorkers(host.id, lead, key, now);
        if (!workers.some((entry) => entry.id === worker.id)) {
          return;
        }
        if (pending) {
          return "wait" as const;
        }
        if (!(yield* boundToNotice(host.id, lead, row))) {
          return;
        }
        for (const entry of workers) {
          if (entry.retryAt === NO_RETURN) continue;
          if (!entry.notice || entry.retryAt === null) return;
          const attempt = yield* noticeAttempt(lead, row.requestRunId, entry.id, entry.notice);
          if (!attempt) {
            return;
          }
          if (attempt === "wait" || now < entry.retryAt) {
            return "wait" as const;
          }
        }
      }
      return delivered ? ("retry" as const) : ("separate" as const);
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    publicError,
  );

  /** Whether a lead without an answer waits for the user, or for work it started since the request. */
  const leadStillWaits = Effect.fnUntraced(function* (
    lead: OrchestrationV2ThreadShell,
    requestRunId: RunId,
    busy: ReadonlySet<ThreadId>,
  ) {
    // A turn that merely ended at some stage has nothing left to wait for.
    const own = taskStatus(lead);
    if (
      ["needs-you", "queued", "working", "waiting"].includes(own.state) &&
      own.reason !== "turn-ended"
    )
      return true;
    const queued = yield* sql`
      SELECT 1 FROM orchestrator_queue q
      JOIN orchestration_v2_projection_runs r ON r.run_id=${requestRunId}
      WHERE q.orchestrator_thread_id=${lead.id} AND q.queued_at>=r.requested_at LIMIT 1
    `;
    if (queued.length) return true;
    const agents = yield* sql<{ id: ThreadId; task: string | null; requestedAt: string }>`
      SELECT a.thread_id AS id,a.task,r.requested_at AS requestedAt
      FROM orchestrator_agents a JOIN orchestration_v2_projection_runs r ON r.run_id=${requestRunId}
      WHERE a.orchestrator_thread_id=${lead.id}
    `;
    for (const agent of agents) {
      const shell = yield* projections.getThreadShell(agent.id);
      if (!shell || shell.deletedAt !== null) continue;
      const askedAt = Math.max(
        ...[shell.latestRunRequestedAt, shell.latestUserMessageAt].map((when) =>
          when ? DateTime.toEpochMillis(when) : 0,
        ),
      );
      if (askedAt < Date.parse(agent.requestedAt)) continue;
      if (busy.has(agent.id)) return true;
      const { state, reason } = taskStatus(
        shell,
        agent.task ? Option.getOrUndefined(decodeTask(agent.task)) : undefined,
      );
      if (
        ["working", "queued", "waiting", "ready", "needs-you"].includes(state) &&
        reason !== "turn-ended"
      )
        return true;
    }
    return false;
  });

  /**
   * Why a handoff will get no answer by itself, or what to look at first: a known time, or the
   * lead's agents. Null while an answer can come, which the lead's own events announce.
   */
  const failedReturn = Effect.fnUntraced(function* (
    host: OrchestrationV2ThreadShell,
    lead: OrchestrationV2ThreadShell,
    row: Row,
    status: Report["status"] | undefined,
    now: number,
    busy: ReadonlySet<ThreadId>,
  ) {
    if (
      lead.deletedAt !== null ||
      lead.archivedAt !== null ||
      lead.latestRunStopRequested ||
      lead.settledOverride === "settled"
    )
      return null;
    const attempt = yield* trace(lead.id, row.runId ?? row.requestRunId);
    // A turn the user stopped stays quiet. One that is running or about to can still answer.
    if (!attempt) return null;
    // A declined continuation settles without an event.
    if (attempt.status === "binding" && !lead.activeRunId && lead.status !== "queued")
      return { recheckAt: now + CONTINUATION_GRACE };
    if (attempt.status !== "ended" && attempt.status !== "completed") return null;
    // The lead ended its turn without submitting anything.
    const unanswered = attempt.status === "completed" && status === "open";
    // An answer Global may not read right now is not a failed one.
    if (attempt.status !== "ended" && status !== "failed" && !unanswered) return null;
    const snoozedUntil = snoozeEnd(lead, now);
    if (unanswered && snoozedUntil !== null) return { recheckAt: snoozedUntil };
    const idleAt =
      Math.max(
        lead.latestRunCompletedAt ? DateTime.toEpochMillis(lead.latestRunCompletedAt) : 0,
        startedAt,
      ) + CONTINUATION_GRACE;
    const settledAt = unanswered
      ? idleAt
      : attempt.status === "ended"
        ? Math.max(attempt.endedAt, startedAt) + CONTINUATION_GRACE
        : 0;
    if (now < settledAt) return { recheckAt: settledAt };
    if (lead.activeRunId || lead.limitRecovery?.autoResume) return null;
    const [retry] = yield* sql`
      SELECT 1 FROM orchestrator_report_workers
      WHERE handoff_id=${row.key} AND recipient_id=${host.id} AND lead_id=${lead.id}
        AND withdrawn=0 AND retry_at>${NO_RETURN}
    `;
    const [ended] = yield* sql<{ at: string }>`
      SELECT coalesce(completed_at,requested_at) AS at FROM orchestration_v2_projection_runs WHERE run_id=${attempt.id}
    `;
    const limitAt = (ended ? Date.parse(ended.at) : now) + ANSWER_LIMIT;
    // A linked worker that stopped for good still counts as pending there, so look for signs of life.
    if (
      now < limitAt &&
      (retry ||
        ((yield* leadStillWaits(lead, row.requestRunId, busy)) &&
          (unanswered || (yield* linkedWorkers(host.id, lead, row.key, now)).pending)))
    )
      return { waiting: true, recheckAt: now < idleAt ? Math.min(idleAt, limitAt) : limitAt };
    // The lead's own words stay within Global's access.
    const error =
      attempt.id === lead.latestRunId &&
      lead.status === "failed" &&
      lead.lastError &&
      !exceededDispatchModeLimit(host, lead)
        ? ` ${lead.lastError.replace(/\s+/g, " ").slice(0, 300)}`
        : "";
    const failure =
      attempt.status === "ended"
        ? `the lead's turn ended before it finished.${error}`
        : unanswered
          ? "the lead ended its turn without returning an answer. Its chat may say more."
          : attempt.id === row.runId
            ? "the lead's answer was blank or cut off."
            : "the lead's answer was lost when its turn was interrupted.";
    return { failure };
  });

  /**
   * Outcomes Global has neither read nor been told about. Its own notices are the record.
   * `busy` names the agents that still work or have news on the way.
   */
  const unannounced = Effect.fn("OrchestratorReports.unannounced")(
    function* (busy: ReadonlySet<ThreadId>) {
      const returned: Array<{
        key: string;
        runId: RunId;
        threadId: ThreadId;
        failure?: string;
        held?: string;
      }> = [];
      let recheckAt = null as number | null;
      const recheck = (at: number) => {
        recheckAt = Math.min(recheckAt ?? Infinity, at);
      };
      /** Leads whose agents have to finish before a missing answer counts as missing. */
      const waiting = new Set<ThreadId>();
      const recipient = yield* global;
      const host = recipient && (yield* projections.getThreadShell(recipient.threadId));
      if (!host) return { returned, recheckAt, waiting };
      const now = yield* Clock.currentTimeMillis;
      const leads = yield* orchestrators;
      for (const row of yield* rows(host.id, undefined, { unannounced: true })) {
        if (returned.length === 10) break;
        const outcome = {
          key: row.key,
          runId: row.runId ?? row.requestRunId,
          threadId: row.threadId,
        };
        const result: Report | undefined = yield* describe(
          { host, self: host, runId: row.requestRunId, leads, now },
          row,
          undefined,
          true,
        );
        const lead = yield* projections.getThreadShell(row.threadId);
        if (result?.status === "accepted") {
          if (result.read || !lead) continue;
          const held = heldBy(lead, now);
          if (held === null) {
            returned.push(outcome);
            continue;
          }
          const end = snoozeEnd(lead, now);
          if (end !== null) recheck(end);
          // Recorded apart from the answer itself, which is still announced once it can be read.
          const [told] = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_messages
            WHERE thread_id=${host.id} AND message_id GLOB 'message:orchestrator-result:*'
              AND instr(payload_json, ${`${row.key} held ${outcome.runId}`})
          `;
          if (!told) returned.push({ ...outcome, held });
          continue;
        }
        if (
          !leads.some(
            (entry) => entry.threadId === row.threadId && entry.projectId === row.projectId,
          )
        )
          continue;
        const failed: Outlook | null =
          lead && (yield* failedReturn(host, lead, row, result?.status, now, busy));
        if (!failed) continue;
        if (failed.failure !== undefined) returned.push({ ...outcome, failure: failed.failure });
        if (failed.waiting) waiting.add(row.threadId);
        if (failed.recheckAt !== undefined) recheck(failed.recheckAt);
      }
      return { returned, recheckAt, waiting };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    publicError,
  );

  type Context = Effect.Success<ReturnType<typeof parties>>;
  const lookup = Effect.fnUntraced(function* (
    context: Context,
    key: string,
    workerCursor?: string,
  ) {
    if (!/^message:orchestrator-handoff:[a-f0-9]{64}$/.test(key)) return yield* unavailable();
    const { host, self } = context;
    const [row] = yield* rows(host.id, host.id === self.id ? undefined : self.id, { key });
    if (!row) return yield* unavailable();
    const report: Report | undefined = yield* describe(context, row, workerCursor);
    if (!report) return yield* unavailable();
    return { row, report };
  });

  const reissue = Effect.fn("OrchestratorReports.reissue")(
    function* (caller: OrchestrationV2ThreadShell, key: string) {
      const context = yield* parties(caller);
      if (
        context.self.id !== context.host.id ||
        context.host.runtimeMode !== caller.runtimeMode ||
        context.host.projectId !== caller.projectId
      )
        return yield* unavailable();
      const { row, report: current } = yield* lookup(context, key);
      if (current.recovery !== "reissue" || !row.runId) return yield* unavailable();
      const child = yield* lineage(row.threadId, row.runId);
      if (!child || child.id === row.runId || child.status !== "completed")
        return yield* unavailable();
      const lead = yield* projections.getThreadShell(row.threadId);
      if (!lead) return yield* unavailable();
      return {
        id: reissueId(key, row.runId, child.id),
        threadId: row.threadId,
        projectId: row.projectId,
        provider: lead.providerInstanceId,
      };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    publicError,
  );

  const report = Effect.fn("OrchestratorReports.report")(
    function* (caller: Caller, key: string) {
      const context = yield* parties(caller);
      const { self, host, runId } = context;
      if (self.id === host.id) return yield* unavailable();
      const { row, report: prior } = yield* lookup(context, key);
      if (prior.status === "pending" || prior.status === "accepted") return prior;
      if (row.readItemId !== null) return yield* unavailable();
      if (row.runId) {
        const previous = yield* lineage(self.id, row.runId);
        if (
          !previous ||
          (previous.id !== row.runId && prior.resumeRunId !== runId) ||
          (previous.id === row.runId && previous.status !== "completed")
        )
          return yield* unavailable();
      }
      const [active] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=${self.id}
      AND run_id=${runId} AND status='running' AND provider_instance_id=${caller.providerInstanceId}
    `;
      if (!active) return yield* unavailable();
      if ((yield* sql`SELECT 1 FROM orchestrator_reports WHERE run_id=${runId}`).length) {
        return yield* new OrchestratorError({
          message: "One result per turn. Leave the other request open for a later turn.",
        });
      }
      yield* sql`
      INSERT INTO orchestrator_reports (handoff_id,recipient_id,project_id,lead_id,run_id,incomplete,after_ordinal)
      VALUES (${key},${host.id},${row.projectId},${self.id},${runId},
        ${prior.workersUnavailable || prior.workersPending ? 1 : 0},(
        SELECT coalesce(max(ordinal),0) FROM orchestration_v2_projection_turn_items
        WHERE thread_id=${self.id} AND run_id=${runId}
      ))
      ON CONFLICT(handoff_id) DO UPDATE SET run_id=excluded.run_id,after_ordinal=excluded.after_ordinal,
        incomplete=excluded.incomplete,
        read_complete=0,read_through=0,read_item_id=NULL,receipt_token=NULL,read_version=NULL,read_revision=NULL
      WHERE orchestrator_reports.recipient_id=excluded.recipient_id AND orchestrator_reports.lead_id=excluded.lead_id
        AND orchestrator_reports.project_id=excluded.project_id
    `;
      const { report: current } = yield* lookup(context, key);
      if (current.status !== "pending" || current.runId !== runId) return yield* unavailable();
      return current;
    },
    sql.withTransaction,
    publicError,
  );

  const reports = Effect.fn("OrchestratorReports.reports")(
    function* (
      caller: Caller,
      input: {
        key?: string | undefined;
        cursor?: string | undefined;
        history?: boolean | undefined;
        projectId?: ProjectId | undefined;
      } = {},
    ) {
      const context = yield* parties(caller);
      if (input.key) {
        const result = {
          reports: [(yield* lookup(context, input.key, input.cursor)).report],
          nextCursor: null,
        };
        if (!fitsReportPage(result)) return yield* unavailable();
        return result;
      }
      const { host, self } = context;
      const lead = self.id === host.id ? undefined : self.id;
      const inbox = !lead && !input.history;
      const page = yield* rows(host.id, lead, {
        ...input,
        inbox,
        outstanding: !!lead && !input.history,
      });
      const results: Report[] = [];
      let scanned = 0;
      for (const row of page) {
        if (scanned === 40 || results.length === 10) break;
        scanned++;
        const result = yield* describe(context, row);
        if (
          result &&
          (input.history ||
            (inbox ? result.status === "accepted" && !result.read : result.status !== "accepted"))
        ) {
          if (!fitsReportPage({ reports: [...results, result], nextCursor: row.cursor })) {
            if (!results.length) return yield* unavailable();
            scanned--;
            break;
          }
          results.push(result);
        }
      }
      return {
        reports: results,
        nextCursor: scanned < page.length ? page[scanned - 1]!.cursor : null,
      };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    publicError,
  );

  const content = Effect.fnUntraced(function* (current: Report) {
    if (!current.itemId) return yield* unavailable();
    const [visible] = (yield* projections.getTimelinePage(current.threadId, {
      itemId: current.itemId,
      view: "messages",
      limit: 1,
    })).items;
    if (
      visible?.item.type !== "assistant_message" ||
      visible.item.id !== current.itemId ||
      visible.item.runId !== current.runId ||
      visible.visibility !== "local"
    )
      return yield* unavailable();
    return visible.item.text;
  });

  const checkRevision = (row: Row, offset: number, expected?: string, version = row.readVersion) =>
    (
      offset === 0
        ? expected === undefined
        : offset > 0 && !!expected && expected === row.readRevision && version === row.readVersion
    )
      ? Effect.void
      : Effect.fail(
          new OrchestratorError({
            message:
              "Missing or stale revision. Discard prior pages and restart read_report at offset zero.",
          }),
        );

  const readTarget = Effect.fn("OrchestratorReports.readTarget")(
    function* (caller: Caller, key: string, offset: number, expected?: string) {
      const context = yield* parties(caller);
      if (context.self.id !== context.host.id) return yield* unavailable();
      const { row, report } = yield* lookup(context, key);
      yield* checkRevision(row, offset, expected);
      if (report.status !== "accepted" || !report.itemId) return yield* unavailable();
      return { threadId: report.threadId, itemId: report.itemId };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    publicError,
  );

  const randomToken = () =>
    sql<{ token: string }>`SELECT lower(hex(randomblob(16))) AS token`.pipe(
      Effect.map(([row]) => row!.token),
    );

  // A page may never reach the provider. Only a separate echo of its final token retires it.
  const servePage = Effect.fn("OrchestratorReports.servePage")(
    function* (
      caller: Caller,
      key: string,
      offset: number,
      item: OrchestratorMcpThreadTimelineItem,
      expected?: string,
    ) {
      const context = yield* parties(caller);
      if (context.self.id !== context.host.id) return yield* unavailable();
      const { row, report: current } = yield* lookup(context, key);
      const raw = yield* content(current);
      const version = digest(raw);
      yield* checkRevision(row, offset, expected, version);
      // The thread reader withholds a message that names a computer-use tool. Match its text.
      const redacted = namesComputerUseTool(raw) ? WITHHELD : withoutWebhookUrlToken(raw);
      const same = row.readVersion === version;
      const text = item.text;
      if (
        current.status !== "accepted" ||
        item.sourceThreadId !== row.threadId ||
        item.itemId !== current.itemId ||
        item.runId !== current.runId ||
        item.visibility !== "local" ||
        item.type !== "assistant_message" ||
        item.status !== "completed" ||
        !text ||
        (row.readItemId !== null && row.readItemId !== item.itemId) ||
        offset > (same ? (row.readThrough ?? 0) : 0) ||
        text !== redacted.slice(offset, offset + text.length) ||
        item.textTruncated !== offset + text.length < redacted.length ||
        (item.textTruncated
          ? item.nextTextOffset !== offset + text.length
          : item.nextTextOffset != null)
      )
        return yield* unavailable();
      const revision = (same ? row.readRevision : null) ?? (yield* randomToken());
      const token = (same ? row.receiptToken : null) ?? (yield* randomToken());
      const page = (size: number) => ({
        reports: [current],
        revision,
        evidence: text.slice(0, size),
        ...(size === text.length && !item.textTruncated
          ? { nextOffset: null, receiptToken: token }
          : { nextOffset: offset + size }),
      });
      let end = text.length;
      if (!fitsReportPage(page(end))) {
        let low = 0;
        let high = end;
        while (high - low > 1) {
          const middle = Math.floor((low + high) / 2);
          if (fitsReportPage(page(middle))) low = middle;
          else high = middle;
        }
        end = low;
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end--;
      }
      if (end <= 0) return yield* unavailable();
      const result = page(end);
      if (!fitsReportPage(result)) return yield* unavailable();
      yield* sql`
        UPDATE orchestrator_reports SET read_item_id=${item.itemId},
          read_version=${version}, read_revision=${revision}, read_complete=${current.read ? 1 : 0},
          read_through=max(${same ? (row.readThrough ?? 0) : 0},${offset + end}),
          receipt_token=${result.nextOffset === null ? token : same ? row.receiptToken : null}
        WHERE handoff_id=${key} AND run_id=${item.runId}
      `;
      return result;
    },
    sql.withTransaction,
    publicError,
  );

  const acknowledge = Effect.fn("OrchestratorReports.acknowledge")(
    function* (caller: Caller, key: string, token: string) {
      const context = yield* parties(caller);
      if (context.self.id !== context.host.id) return yield* unavailable();
      const { row, report: current } = yield* lookup(context, key);
      if (
        current.status !== "accepted" ||
        !row.receiptToken ||
        token !== row.receiptToken ||
        row.readVersion !== digest(yield* content(current)) ||
        current.itemId !== row.readItemId
      )
        return yield* unavailable();
      if (!current.read || row.readComplete === 2) {
        yield* sql`
          UPDATE orchestrator_reports SET read_complete=1
          WHERE handoff_id=${key} AND recipient_id=${context.host.id} AND receipt_token=${token}
        `;
      }
      yield* closeRetry(key);
      return { reports: [{ ...current, read: true }] };
    },
    sql.withTransaction,
    publicError,
  );

  return {
    returnsSince: Date.parse(since),
    duringLaunch,
    owed,
    unannounced,
    reports,
    report,
    readTarget,
    servePage,
    acknowledge,
    reissue,
    route,
    linkLaunch,
    recordNotice,
    closeRetry,
  };
});
