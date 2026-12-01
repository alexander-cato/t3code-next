import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE thread_notes (
      thread_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE thread_message_pins (
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, message_id)
    )
  `;
  yield* sql`
    CREATE TABLE daily_recaps (
      day TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      thread_count INTEGER NOT NULL,
      saved_at TEXT NOT NULL
    )
  `;
});
