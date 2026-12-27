import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { RELAY_RUN_ALERT_MAX_AGE_MS } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

const ScheduledRunAlert = Schema.Struct({
  runId: RunId,
  threadId: ThreadId,
  result: Schema.Literals(["notify", "failed", "silent"]),
  title: Schema.NullOr(Schema.String),
  completedAt: Schema.String,
  acceptedAt: Schema.NullOr(Schema.String),
  permissionDenied: Schema.optional(Schema.BooleanFromBit),
});
export type ScheduledRunAlert = typeof ScheduledRunAlert.Type;

/**
 * Statements that save a finished scheduled run's alert, for the transaction that stores the run.
 * A run without a row keeps the thread's ordinary alerts: one a person joined or stopped, one that
 * reported no result, and one whose orchestrator receives its result instead of the user.
 * Retrying a failed workspace setup reuses the run, so its next ending replaces the failure.
 */
export const recordScheduledRunAlert = (
  sql: SqlClient.SqlClient,
  run: Pick<
    OrchestrationV2Run,
    "id" | "threadId" | "userMessageId" | "status" | "completedAt" | "requestedAt"
  >,
) => {
  if (run.status !== "completed" && run.status !== "failed") return [];
  const completedAt = run.completedAt ?? run.requestedAt;
  return [
    sql`
      INSERT INTO scheduled_run_alerts (run_id, thread_id, result, title, completed_at)
      SELECT ${run.id}, ${run.threadId},
        ${run.status === "failed" ? sql`'failed'` : sql`task.result_decision`},
        ${run.status === "failed" ? sql`NULL` : sql`task.result_title`},
        ${DateTime.formatIso(completedAt)}
      FROM scheduled_task_runs task
      WHERE task.message_id = ${run.userMessageId}
        ${run.status === "failed" ? sql`` : sql`AND task.result_decision IS NOT NULL`}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages person
          WHERE person.run_id = ${run.id} AND person.message_id <> task.message_id
            AND json_extract(person.payload_json, '$.createdBy') = 'user'
            AND json_extract(person.payload_json, '$.scheduledTaskId') IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items stop
          WHERE stop.thread_id = ${run.threadId} AND stop.run_id = ${run.id}
            AND stop.type = 'run_interrupt_request' AND stop.status <> 'cancelled'
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestrator_agents
          WHERE thread_id = ${run.threadId} AND added_by = 'orchestrator'
        )
      ON CONFLICT (run_id) DO UPDATE
      SET result = excluded.result, title = excluded.title,
          completed_at = excluded.completed_at, accepted_at = NULL
      WHERE scheduled_run_alerts.result = 'failed'
        AND scheduled_run_alerts.completed_at <> excluded.completed_at
    `,
    sql`
      DELETE FROM scheduled_run_alerts
      WHERE completed_at < ${DateTime.formatIso(DateTime.subtract(completedAt, { days: 1 }))}
    `,
  ];
};

export class ScheduledRunAlerts extends Context.Service<
  ScheduledRunAlerts,
  {
    /** The thread's saved alerts, oldest first, with those the relay already accepted. */
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ScheduledRunAlert>, SqlError.SqlError | Schema.SchemaError>;
    /** Threads with an alert the relay has not accepted and that can still ring. */
    readonly pendingThreadIds: Effect.Effect<
      ReadonlyArray<ThreadId>,
      SqlError.SqlError | Schema.SchemaError
    >;
    /** Ends this alert, but not the one a retry of the same run has saved since. */
    readonly markAccepted: (
      alert: Pick<ScheduledRunAlert, "runId" | "completedAt">,
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** Ends every unsent alert, for when the environment links to an account. */
    readonly markAllAccepted: Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/scheduledTasks/ScheduledRunAlerts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readThread = SqlSchema.findAll({
    Request: ThreadId,
    Result: ScheduledRunAlert,
    execute: (threadId) => sql`
      SELECT a.run_id AS "runId", a.thread_id AS "threadId", a.result, a.title,
        a.completed_at AS "completedAt", a.accepted_at AS "acceptedAt",
        (json_extract(r.payload_json, '$.permissionDenied') IS 1) AS "permissionDenied"
      FROM scheduled_run_alerts a
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
      WHERE a.thread_id = ${threadId} ORDER BY a.completed_at, a.rowid
    `,
  });
  const readPending = SqlSchema.findAll({
    Request: Schema.String,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: (oldest) => sql`
      SELECT DISTINCT thread_id AS "threadId" FROM scheduled_run_alerts
      WHERE completed_at >= ${oldest} AND accepted_at IS NULL AND result <> 'silent'
    `,
  });
  return ScheduledRunAlerts.of({
    forThread: readThread,
    pendingThreadIds: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const rows = yield* readPending(
        DateTime.formatIso(DateTime.subtract(now, { milliseconds: RELAY_RUN_ALERT_MAX_AGE_MS })),
      );
      return rows.map(({ threadId }) => threadId);
    }),
    markAccepted: Effect.fn("ScheduledRunAlerts.markAccepted")(function* (alert) {
      const acceptedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE scheduled_run_alerts SET accepted_at = ${acceptedAt}
        WHERE run_id = ${alert.runId} AND completed_at = ${alert.completedAt}`;
    }),
    markAllAccepted: Effect.gen(function* () {
      const acceptedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`UPDATE scheduled_run_alerts SET accepted_at = ${acceptedAt} WHERE accepted_at IS NULL`;
    }).pipe(Effect.withSpan("ScheduledRunAlerts.markAllAccepted")),
  });
});

export const layer = Layer.effect(ScheduledRunAlerts, make);
