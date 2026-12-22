import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE worktree_launch_claims (
    thread_id TEXT NOT NULL,
    launch_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    project_root TEXT NOT NULL,
    checkout TEXT NOT NULL,
    physical_path TEXT,
    scope_root TEXT,
    physical_scope TEXT,
    bound INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    retained INTEGER NOT NULL DEFAULT 0,
    branch TEXT NOT NULL,
    identity TEXT,
    ready INTEGER NOT NULL,
    ticket TEXT NOT NULL,
    shell_pid INTEGER,
    owner_pid INTEGER,
    blocking INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (thread_id, launch_key)
  )`;
  yield* sql`CREATE INDEX worktree_launch_claims_checkout ON worktree_launch_claims(checkout)`;
});
