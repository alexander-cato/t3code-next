import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Agent-written memory, stop rules, and the newest runs of each scheduled task.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN memory TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN stop_when TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN max_runs INTEGER`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN max_consecutive_failures INTEGER`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN stopped_reason TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_message_id TEXT`;
  yield* sql`
    CREATE TABLE scheduled_task_runs (
      task_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      thread_id TEXT,
      message_id TEXT NOT NULL PRIMARY KEY,
      error TEXT,
      result_decision TEXT,
      result_title TEXT,
      result_summary TEXT,
      result_stop INTEGER,
      result_reported_at TEXT
    )
  `;
  yield* sql`CREATE INDEX scheduled_task_runs_task_started_at ON scheduled_task_runs (task_id, started_at)`;
});
