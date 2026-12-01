import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX coordinator_hub_tasks_state_ordinal
    ON coordinator_hub_tasks (coordinator_thread_id, state, ordinal)
  `;
  yield* sql`
    CREATE INDEX coordinator_hub_tasks_settled
    ON coordinator_hub_tasks (coordinator_thread_id, json_extract(task, '$.updatedAt') DESC, ordinal DESC)
    WHERE state IN ('completed', 'failed', 'cancelled')
  `;
  yield* sql`
    CREATE INDEX coordinator_hub_tasks_running
    ON coordinator_hub_tasks (coordinator_thread_id, ordinal)
    WHERE state IN ('dispatching', 'working')
  `;
});
