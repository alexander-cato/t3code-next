import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pending_project_orchestrators (
      project_id TEXT PRIMARY KEY NOT NULL,
      awaiting_clone INTEGER NOT NULL
    )
  `;
});
