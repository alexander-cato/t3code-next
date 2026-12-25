import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { mSource, msg, type M } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";

type DelegatedWorkerAttentionReason = NonNullable<
  OrchestrationV2ThreadShell["delegatedWorkerAttention"]
>["reason"];

/** A delegated worker the server's health check gave up on, as its parent shows it. */
export interface DelegatedWorkerAttention {
  readonly worker: ScopedThreadRef;
  readonly workerTitle: string;
  readonly parent: ScopedThreadRef;
  /** The one run the attention is about; Stop names it so it cannot reach a later run. */
  readonly runId: RunId;
  readonly since: string;
  readonly reason: DelegatedWorkerAttentionReason;
}

type AttentionShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "title" | "archivedAt" | "deletedAt" | "lineage" | "latestRun"
> & {
  readonly source: Pick<OrchestrationV2ThreadShell, "delegatedWorkerAttention">;
};

/**
 * The worker's attention while it still applies. The server only sends it for the run it is
 * about, before anyone writes to or stops the worker; this also drops it once a newer run shows up
 * here first, so a cached shell never offers Stop for a run that already moved on.
 */
export function delegatedWorkerAttentionOf(shell: AttentionShell): DelegatedWorkerAttention | null {
  const attention = shell.source.delegatedWorkerAttention;
  const parentThreadId = shell.lineage.parentThreadId;
  if (
    attention == null ||
    parentThreadId === null ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    (shell.latestRun !== null && shell.latestRun.runId !== attention.runId)
  ) {
    return null;
  }
  return {
    worker: scopeThreadRef(shell.environmentId, shell.id),
    workerTitle: shell.title,
    parent: scopeThreadRef(shell.environmentId, parentThreadId),
    runId: attention.runId,
    since: attention.since,
    reason: attention.reason,
  };
}

/** Workers needing the user, by their parent's scoped thread key, longest waiting first. */
export function delegatedWorkerAttentionByParent(
  shells: ReadonlyArray<AttentionShell>,
): ReadonlyMap<string, ReadonlyArray<DelegatedWorkerAttention>> {
  const byParent = new Map<string, DelegatedWorkerAttention[]>();
  for (const shell of shells) {
    const attention = delegatedWorkerAttentionOf(shell);
    if (attention === null) continue;
    const key = scopedThreadKey(attention.parent);
    const list = byParent.get(key);
    if (list) list.push(attention);
    else byParent.set(key, [attention]);
  }
  for (const list of byParent.values()) {
    list.sort(
      (left, right) =>
        left.since.localeCompare(right.since) ||
        scopedThreadKey(left.worker).localeCompare(scopedThreadKey(right.worker)),
    );
  }
  return byParent;
}

/** Same workers, same runs, same causes: nothing a reader shows would change. */
export function sameDelegatedWorkerAttention(
  left: ReadonlyArray<DelegatedWorkerAttention>,
  right: ReadonlyArray<DelegatedWorkerAttention>,
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index]!;
      return (
        entry.runId === other.runId &&
        entry.reason === other.reason &&
        entry.since === other.since &&
        entry.workerTitle === other.workerTitle &&
        scopedThreadKey(entry.worker) === scopedThreadKey(other.worker)
      );
    })
  );
}

const ATTENTION_COPY = {
  starting: {
    title: msg("Worker has not started"),
    description: msg("Its run never got going. The provider may still be launching it."),
  },
  stalled: {
    title: msg("Worker stalled"),
    description: msg("It stopped making progress, and automatic restarts did not help."),
  },
  restart_unavailable: {
    title: msg("Worker stuck"),
    description: msg("It stopped making progress, and its provider cannot restart it here."),
  },
} as const satisfies Record<DelegatedWorkerAttentionReason, unknown>;

export function delegatedWorkerAttentionTitle(
  reason: DelegatedWorkerAttentionReason,
  resolve: M = mSource,
): string {
  return resolve(ATTENTION_COPY[reason].title);
}

export function delegatedWorkerAttentionDescription(
  reason: DelegatedWorkerAttentionReason,
  resolve: M = mSource,
): string {
  return resolve(ATTENTION_COPY[reason].description);
}
