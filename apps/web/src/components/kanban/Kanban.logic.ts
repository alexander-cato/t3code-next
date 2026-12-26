import {
  type InboxBucket,
  inboxBucket,
  partitionInbox,
} from "@t3tools/client-runtime/state/inbox-buckets";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { Todo } from "@t3tools/contracts/todos";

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

/** `environmentId:threadId` of every chat, sent or still a draft, a to-do was delegated to. */
export function delegatedThreadKeys(
  todos: ReadonlyArray<Pick<Todo, "threadId"> & { readonly environmentId: string }>,
): ReadonlySet<string> {
  return new Set(
    todos.flatMap((todo) =>
      todo.threadId === null ? [] : [`${todo.environmentId}:${todo.threadId}`],
    ),
  );
}

/** Chats a to-do was delegated to show on that to-do's card, not as cards of their own. */
export function withoutDelegatedThreads<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  delegated: ReadonlySet<string>,
): ReadonlyArray<T> {
  return delegated.size === 0
    ? threads
    : threads.filter((thread) => !delegated.has(`${thread.environmentId}:${thread.id}`));
}

/** What the chat a to-do was delegated to is doing, for its card; null when this client can't say. */
export function delegatedThreadState(
  thread: EnvironmentThreadShell | null,
  hasDraft: boolean,
  now: string,
): InboxBucket | "settled" | "idle" | "unsent" | null {
  if (thread === null) return hasDraft ? "unsent" : null;
  if (thread.settledOverride === "settled") return "settled";
  return inboxBucket(thread, now) ?? "idle";
}
