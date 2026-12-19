import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE todos (
      todo_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      notes TEXT NOT NULL,
      project_id TEXT,
      priority TEXT NOT NULL,
      due_date TEXT,
      status TEXT NOT NULL,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`CREATE INDEX todos_status_completed_idx ON todos (status, completed_at)`;
  yield* sql`CREATE INDEX todos_thread_idx ON todos (thread_id) WHERE thread_id IS NOT NULL`;
});
