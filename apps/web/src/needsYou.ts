import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  hasBlockedCompletion,
  unseenRunBlocker,
} from "@t3tools/client-runtime/state/thread-settled";
import type { DelegatedWorkerAttention } from "@t3tools/client-runtime/state/delegated-worker-attention";
import {
  type HeldRequests,
  withoutHeldRequests,
} from "@t3tools/client-runtime/state/question-inbox";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { NEEDS_YOU_LABEL } from "@t3tools/client-runtime/thread-state-copy";
import { msg, type Msg } from "gt-react";

import { isLatestRunSettled } from "./session-logic";

/** Why a thread waits on the user, most urgent first. */
const NEEDS_YOU_REASONS = [
  "approval",
  "input",
  "request",
  "blocked",
  "worker",
  "plan",
  "failed",
] as const;
type NeedsYouReason = (typeof NEEDS_YOU_REASONS)[number];
const rankOf = (reason: NeedsYouReason) => NEEDS_YOU_REASONS.indexOf(reason);

export const NEEDS_YOU_REASON_LABELS: Record<NeedsYouReason, string | Msg> = {
  approval: msg({ context: "a thread waits for the user to approve an action" })`Approval`,
  input: msg({ context: "a thread waits for the user to answer a question" })`Question`,
  request: msg("Guest request"),
  blocked: NEEDS_YOU_LABEL,
  worker: msg({ context: "a thread's delegated worker stopped making progress" })`Worker stuck`,
  plan: msg("Plan ready"),
  failed: msg({ context: "a thread's last run failed" })`Failed`,
};

export interface NeedsYouEntry {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly title: string;
  readonly reason: NeedsYouReason;
  readonly failure?: NonNullable<ReturnType<typeof unseenRunBlocker>>;
  /** When it started waiting, as near as the shell tells; older waits rank first. */
  readonly since: string;
  /** The longest-stuck delegated worker under this thread, which opening the entry shows. */
  readonly worker?: DelegatedWorkerAttention;
}

type NeedsYouShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "title"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingUserInputAt"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "hasActionableProposedPlan"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "snoozedUntil"
  | "snoozedAt"
  | "settledOverride"
  | "settledAt"
  | "unreadAfterSettlement"
  | "lastVisitedAt"
  | "updatedAt"
> & {
  readonly source?: Pick<
    EnvironmentThreadShell["source"],
    | "pendingRuntimeRequest"
    | "latestRunPermissionDenied"
    | "latestRunStopRequested"
    | "latestRunQuiet"
  >;
};

function pendingReason(thread: NeedsYouShell): NeedsYouReason | null {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") return "approval";
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") return "input";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "request";
  if (
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan &&
    isLatestRunSettled(thread.latestRun, thread.runtime)
  ) {
    return "plan";
  }

  return null;
}

/**
 * Threads waiting on the user, ranked by reason and then by how long they have waited. A snoozed
 * thread stays parked until it raises its hand, and a subagent's ask is listed once, on the
 * parent that shows it.
 */
export function rankNeedsYou(
  threads: ReadonlyArray<NeedsYouShell>,
  options: {
    readonly held?: HeldRequests;
    readonly now: string;
    readonly providersByEnvironment?: ReadonlyMap<
      EnvironmentThreadShell["environmentId"],
      Parameters<typeof unseenRunBlocker>[1]
    >;
    readonly delegatedUnderParent: ReadonlySet<string>;
    /** From `delegatedWorkerAttentionByParent`: workers are listed under their parent. */
    readonly workerAttention?: ReadonlyMap<string, ReadonlyArray<DelegatedWorkerAttention>>;
  },
): NeedsYouEntry[] {
  const entries: NeedsYouEntry[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    if (isShownUnderParent(ref, thread.lineage, options.delegatedUnderParent)) continue;
    if (effectiveSnoozed(thread, { now: options.now })) continue;
    const key = scopedThreadKey(ref);
    const worker = options.workerAttention?.get(key)?.[0];
    const remaining = options.held ? withoutHeldRequests(thread, options.held) : thread;
    const own =
      pendingReason(remaining) ??
      (remaining === thread && hasBlockedCompletion(thread) ? "blocked" : null);
    const failure =
      !own && !worker
        ? unseenRunBlocker(thread, options.providersByEnvironment?.get(thread.environmentId))
        : null;
    // A stuck worker outranks the parent's own plan or failure, not its own questions.
    const reason =
      worker && (own === null || rankOf(own) > rankOf("worker"))
        ? "worker"
        : (own ?? (failure ? "failed" : null));
    if (reason === null) continue;
    const since =
      (reason === "input" ? thread.pendingUserInputAt : null) ??
      (reason === "worker" ? worker?.since : null) ??
      (reason === "failed" || reason === "blocked" ? thread.latestRun?.completedAt : null) ??
      thread.updatedAt;
    entries.push({
      key,
      ref,
      title: thread.title,
      reason,
      since,
      ...(failure ? { failure } : {}),
      ...(worker ? { worker } : {}),
    });
  }
  return entries.toSorted(
    (left, right) =>
      rankOf(left.reason) - rankOf(right.reason) ||
      left.since.localeCompare(right.since) ||
      left.key.localeCompare(right.key),
  );
}

export const FAILURE_GUIDANCE = {
  fetch: [
    msg("Git couldn’t fetch changes for the new worktree."),
    msg("Check remote access, then choose Retry in the chat."),
  ],
  workspace: [
    msg("Workspace setup failed."),
    msg("Open the chat to review the setup error before retrying."),
  ],
  missing: [
    msg("The workspace folder is missing."),
    msg("Open the chat to see which folder to restore or change."),
  ],
  admin_limit: [
    msg("You reached your workspace’s limit for using ChatGPT in other apps."),
    msg("Open the chat and copy the request for your workspace admin to raise the limit."),
  ],
  unconfirmed: [
    msg("Message delivery was not confirmed."),
    msg("Check the previous turn and any actions it started before continuing."),
  ],
  sign_in: [msg("The provider requires sign-in."), msg("Open provider setup to sign in.")],
  permission_error: [
    msg("A permission error stopped the run."),
    msg("Open the chat to check which access is needed."),
  ],
} as const;
