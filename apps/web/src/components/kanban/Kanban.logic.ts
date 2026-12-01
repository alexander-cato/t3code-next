import { partitionInbox } from "@t3tools/client-runtime/state/inbox-buckets";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import { isListedThreadLineage } from "@t3tools/contracts";

export interface KanbanThreadColumns<T> {
  /** Threads waiting on the user first, then running ones. */
  readonly inProgress: ReadonlyArray<{ readonly thread: T; readonly awaitingUser: boolean }>;
  readonly review: ReadonlyArray<T>;
  readonly done: ReadonlyArray<T>;
  readonly doneCount: number;
}

/** Settled work is paged in from the server, so the board shows only the most recent of it. */
export const KANBAN_DONE_LIMIT = 30;

export function buildKanbanColumns<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  now: string,
): KanbanThreadColumns<T> {
  const buckets = partitionInbox(threads, now);
  const settled = sortSettledThreads(
    threads.filter(
      (thread) =>
        thread.settledOverride === "settled" &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.delegatedFrom === null &&
        isListedThreadLineage(thread.lineage),
    ),
  );
  return {
    inProgress: [
      ...buckets.waiting.map((thread) => ({ thread, awaitingUser: true })),
      ...buckets.running.map((thread) => ({ thread, awaitingUser: false })),
    ],
    review: buckets.review,
    done: settled.slice(0, KANBAN_DONE_LIMIT),
    doneCount: settled.length,
  };
}
