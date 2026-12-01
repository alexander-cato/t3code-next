import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE coordinator_hubs (
      thread_id TEXT PRIMARY KEY,
      config TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE coordinator_hub_tasks (
      ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
      coordinator_thread_id TEXT NOT NULL REFERENCES coordinator_hubs(thread_id),
      task_key TEXT NOT NULL,
      state TEXT NOT NULL,
      task TEXT NOT NULL,
      launch_prompt TEXT,
      health_check_at INTEGER,
      last_activity_at INTEGER,
      UNIQUE (coordinator_thread_id, task_key)
    )
  `;
  yield* sql`
    CREATE INDEX coordinator_hub_tasks_active
    ON coordinator_hub_tasks (coordinator_thread_id, ordinal)
    WHERE state IN ('queued', 'dispatching', 'working', 'waiting_on_user')
  `;
});
