import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

/** Running is agent work in progress, waiting needs the user, review is finished work to check. */
export type InboxBucket = "running" | "waiting" | "review";

const REVIEW_RUN_STATUSES = new Set(["completed", "failed", "interrupted"]);

export function threadNeedsUser(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "interactionMode"
    | "hasActionableProposedPlan"
  >,
): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
  );
}

/** Where a listed thread goes in the inbox, or null when it has nothing for the user. */
export function inboxBucket(thread: EnvironmentThreadShell, now: string): InboxBucket | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (!isListedThreadLineage(thread.lineage) || thread.delegatedFrom !== null) return null;
  if (thread.settledOverride === "settled") return null;
  if (threadNeedsUser(thread)) return "waiting";
  if (effectiveSnoozed(thread, { now })) return null;
  if (isThreadWorking(thread)) return "running";
  const run = thread.latestRun;
  return run !== null && REVIEW_RUN_STATUSES.has(run.status) ? "review" : null;
}

export interface InboxBuckets<T> {
  readonly running: ReadonlyArray<T>;
  readonly waiting: ReadonlyArray<T>;
  readonly review: ReadonlyArray<T>;
}

/** Waiting and review show what came back most recently first; running shows the latest send. */
export function partitionInbox<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  now: string,
): InboxBuckets<T> {
  const running: T[] = [];
  const waiting: T[] = [];
  const review: T[] = [];
  for (const thread of threads) {
    const bucket = inboxBucket(thread, now);
    if (bucket === "running") running.push(thread);
    else if (bucket === "waiting") waiting.push(thread);
    else if (bucket === "review") review.push(thread);
  }
  return {
    running: sortWorkingThreadsBySend(running),
    waiting: sortInboxThreadsByReturn(waiting),
    review: sortInboxThreadsByReturn(review),
  };
}
