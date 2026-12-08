import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestrator_agents (
      thread_id TEXT PRIMARY KEY,
      orchestrator_thread_id TEXT NOT NULL,
      added_by TEXT NOT NULL,
      added_at TEXT NOT NULL,
      reported TEXT
    )
  `;
  yield* sql`
    CREATE INDEX orchestrator_agents_orchestrator
    ON orchestrator_agents (orchestrator_thread_id, added_at)
  `;
  yield* sql`
    CREATE TABLE orchestrator_briefs (
      project_id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // Workers the earlier task queue started stay with their orchestrator.
  yield* sql`
    INSERT OR IGNORE INTO orchestrator_agents
      (thread_id, orchestrator_thread_id, added_by, added_at, reported)
    SELECT json_extract(task, '$.workerThreadId'), coordinator_thread_id, 'orchestrator',
           json_extract(task, '$.updatedAt'), 'baseline'
    FROM coordinator_hub_tasks
    WHERE coordinator_thread_id LIKE 'orchestrator:%'
      AND json_extract(task, '$.runId') IS NOT NULL
  `;
});
