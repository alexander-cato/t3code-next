import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A job is saved before it is submitted, and kept until its chat has the result.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE sandbox_jobs (
      job_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      job_json TEXT NOT NULL,
      submission_json TEXT,
      submit_attempted INTEGER NOT NULL DEFAULT 0,
      automatic_minutes INTEGER NOT NULL,
      completion_event TEXT,
      delivered INTEGER NOT NULL DEFAULT 0,
      settled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (thread_id, request_id)
    )
  `;
  yield* sql`CREATE INDEX sandbox_jobs_thread_idx ON sandbox_jobs (thread_id, created_at)`;
  yield* sql`CREATE INDEX sandbox_jobs_open_idx ON sandbox_jobs (job_id) WHERE settled = 0`;
  yield* sql`CREATE INDEX sandbox_jobs_budget_idx ON sandbox_jobs (project_id, created_at)`;
});
