import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestrator_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL UNIQUE,
      orchestrator_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      launch TEXT NOT NULL,
      queued_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestrator_queue_orchestrator
    ON orchestrator_queue (orchestrator_thread_id, queued_at)
  `;
  yield* sql`
    CREATE TABLE orchestrator_agent_limits (
      project_id TEXT PRIMARY KEY,
      agent_limit INTEGER NOT NULL
    )
  `;
});
