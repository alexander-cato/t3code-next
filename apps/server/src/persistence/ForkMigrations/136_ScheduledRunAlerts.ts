import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One finished scheduled run's phone alert, kept until the relay has it. Accepted rows stay for
// a day, because the run's own state must not ring again when it is re-published.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE scheduled_run_alerts (
      run_id TEXT NOT NULL PRIMARY KEY,
      thread_id TEXT NOT NULL,
      result TEXT NOT NULL,
      title TEXT,
      completed_at TEXT NOT NULL,
      accepted_at TEXT
    )
  `;
  yield* sql`CREATE INDEX scheduled_run_alerts_thread_idx ON scheduled_run_alerts (thread_id, completed_at)`;
  yield* sql`CREATE INDEX scheduled_run_alerts_completed_idx ON scheduled_run_alerts (completed_at)`;
});
