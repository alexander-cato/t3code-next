import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import CoordinatorHubs from "./ForkMigrations/123_CoordinatorHubs.ts";
import ThreadNotes from "./ForkMigrations/124_ThreadNotes.ts";
import NativeSubagentMessages from "./ForkMigrations/125_NativeSubagentMessages.ts";
import HubTaskPages from "./ForkMigrations/126_HubTaskPages.ts";
import OrchestratorAgents from "./ForkMigrations/127_OrchestratorAgents.ts";
import Designs from "./ForkMigrations/128_Designs.ts";
import ProjectOrchestratorProvisioning from "./ForkMigrations/129_ProjectOrchestratorProvisioning.ts";
import OrchestratorQueue from "./ForkMigrations/130_OrchestratorQueue.ts";
import ScheduledTaskRunHistory from "./ForkMigrations/131_ScheduledTaskRunHistory.ts";
import OrchestratorTasks from "./ForkMigrations/132_OrchestratorTasks.ts";
import Todos from "./ForkMigrations/133_Todos.ts";
import OrchestratorReports from "./ForkMigrations/134_OrchestratorReports.ts";
import WorktreeLaunchClaims from "./ForkMigrations/135_WorktreeLaunchClaims.ts";
import ScheduledRunAlerts from "./ForkMigrations/136_ScheduledRunAlerts.ts";
import OrchestratorReviews from "./ForkMigrations/137_OrchestratorReviews.ts";
import SandboxJobs from "./ForkMigrations/138_SandboxJobs.ts";

export const forkLedger = "t3_fork_migrations";
export const forkEntries = [
  [123, "CoordinatorHubs", CoordinatorHubs],
  [124, "ThreadNotes", ThreadNotes],
  [125, "NativeSubagentMessages", NativeSubagentMessages],
  [126, "HubTaskPages", HubTaskPages],
  [127, "OrchestratorAgents", OrchestratorAgents],
  [128, "Designs", Designs],
  [129, "ProjectOrchestratorProvisioning", ProjectOrchestratorProvisioning],
  [130, "OrchestratorQueue", OrchestratorQueue],
  [131, "ScheduledTaskRunHistory", ScheduledTaskRunHistory],
  [132, "OrchestratorTasks", OrchestratorTasks],
  [133, "Todos", Todos],
  [134, "OrchestratorReports", OrchestratorReports],
  [135, "WorktreeLaunchClaims", WorktreeLaunchClaims],
  [136, "ScheduledRunAlerts", ScheduledRunAlerts],
  [137, "OrchestratorReviews", OrchestratorReviews],
  [138, "SandboxJobs", SandboxJobs],
] as const;

export const forkManifest = forkEntries.map(([id, name]) => [id, name] as const);

type MigrationRow = { readonly id: number; readonly name: string };

function forkHistoryProblems(rows: ReadonlyArray<MigrationRow>) {
  return rows.flatMap(({ id, name }, i) =>
    forkEntries[i]?.[0] === id && forkEntries[i]?.[1] === name
      ? []
      : [`Unrecognized fork migration ${id}_${name}`],
  );
}

// Published fork builds placed this prefix at 122 or, after adopting nightly's receipt table, 123.
export function adoptedForkHistory(history: ReadonlyArray<MigrationRow>) {
  const hasReceipts = history.some(
    ({ id, name }) => id === 122 && name === "WorkflowOpenedRunReceipts",
  );
  const offset = hasReceipts ? 0 : 1;
  const first = 123 - offset;
  const fork = history.filter(({ id }) => id >= first).toSorted((a, b) => a.id - b.id);
  if (
    fork.length === 0 ||
    fork.length > 4 ||
    forkHistoryProblems(fork.map(({ id, name }) => ({ id: id + offset, name }))).length > 0
  )
    return;
  const shared = history.filter(({ id }) => id < first);
  if (!hasReceipts) shared.push({ id: 122, name: "WorkflowOpenedRunReceipts" });
  return { shared, fork, offset };
}

export function forkHistoryConflicts(
  shared: ReadonlyArray<MigrationRow>,
  fork: ReadonlyArray<MigrationRow>,
) {
  if (shared.length === 0 && fork.length > 0)
    return ["Fork migration history without shared migration history"];
  const legacyRows = shared.filter(({ id, name }) =>
    forkManifest.some(
      ([forkId, forkName]) =>
        forkId <= 126 && name === forkName && (id === forkId || id === forkId - 1),
    ),
  );
  if (legacyRows.length > 0 && (!adoptedForkHistory(shared) || fork.length > 0)) {
    return ["unexpected fork history in the shared migration table"];
  }
  return forkHistoryProblems(fork);
}

export const readForkHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables =
    yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${forkLedger}`;
  if (tables.length === 0) return [];
  return yield* sql<MigrationRow>`SELECT migration_id AS id, name FROM ${sql(forkLedger)} ORDER BY migration_id`;
});
