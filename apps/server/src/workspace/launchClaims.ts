import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as SqlClient from "effect/sql/SqlClient";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { canonicalize, overlaps } from "./workspaceLease.ts";
import { OrchestrationV2Run, OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

/** Whether a launch or the setup shell it started can still write to the checkout. */
export const launchActive = (claim: {
  readonly failed: number;
  readonly owner_pid: number | null;
  readonly shell_pid: number | null;
}) =>
  (!claim.failed && claim.owner_pid !== null && isProcessAlive(claim.owner_pid)) ||
  (claim.shell_pid !== null && isProcessAlive(claim.shell_pid));

/** Like `launchActive`, but a launch whose process was never recorded counts as still running. */
export const launchMayWrite = (claim: Parameters<typeof launchActive>[0]) =>
  launchActive(claim) || (!claim.failed && claim.owner_pid === null);

/**
 * A launch that stopped keeps its claim so a retry finds the checkout. Whether its thread no
 * longer needs that retry: it is gone, finished, works elsewhere, or ran again since.
 */
export const launchOutgrown = (
  claim: { readonly launch_key: string; readonly bound_path: string },
  thread: Pick<
    OrchestrationV2ThreadShell,
    "deletedAt" | "archivedAt" | "settledAt" | "worktreePath"
  > | null,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "startedAt" | "completedAt">>,
) => {
  if (
    thread === null ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledAt !== null
  )
    return true;
  if (thread.worktreePath !== claim.bound_path) return thread.worktreePath !== null;
  // A launch without a first message is keyed by its command and creates the thread, so every
  // run there came later.
  const launched = runs.find((run) => run.id === claim.launch_key)?.ordinal ?? 0;
  return runs.some(
    (run) => run.ordinal > launched && run.startedAt !== null && run.completedAt !== null,
  );
};

// A task setup can write to siblings of the project checkout. Check both the
// recorded destination and the current alias, even when the owner has moved.
// A launch that stopped holds its folder against others, never its own thread.
export const launchPending = Effect.fnUntraced(
  function* (
    sql: SqlClient.SqlClient,
    fs: FileSystem.FileSystem,
    path: Path.Path,
    threadId: string,
    checkout: string | null,
    ownTicket?: string,
  ) {
    const claims = yield* sql<{
      thread_id: string;
      bound: number;
      retained: number;
      checkout: string;
      scope_root: string | null;
      physical_scope: string | null;
      physical_path: string | null;
      ticket: string;
      ready: number;
      failed: number;
      owner_pid: number | null;
      shell_pid: number | null;
    }>`SELECT thread_id, bound, retained, checkout, scope_root, physical_scope, physical_path,
            ticket, ready, failed, owner_pid, shell_pid FROM worktree_launch_claims WHERE blocking = 1`;
    if (!claims.length) return false;
    if (!checkout)
      return claims.some(
        (row) => row.thread_id === threadId && !row.bound && !row.retained && launchActive(row),
      );
    const current = yield* canonicalize(fs, path, checkout);
    for (const row of claims) {
      if (row.thread_id === threadId && !launchActive(row)) continue;
      if (
        ownTicket &&
        row.ticket === ownTicket &&
        row.thread_id === threadId &&
        row.checkout === checkout &&
        row.ready &&
        !row.retained
      )
        continue;
      const scope = row.scope_root ?? row.checkout;
      if (!scope) return true;
      const original = row.physical_scope ?? row.physical_path;
      if (overlaps(path, scope, checkout) || (original && overlaps(path, original, current)))
        return true;
      const resolved = yield* fs
        .realPath(scope)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => canonicalize(fs, path, scope)));
      if (overlaps(path, resolved, current)) return true;
    }
    return false;
  },
  Effect.orElseSucceed(() => true),
);
