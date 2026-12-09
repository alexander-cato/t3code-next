import {
  type EnvironmentId,
  isListedThreadLineage,
  isOrchestratorThreadId,
  type Orchestrator,
  type OrchestratorAgent,
  type OrchestratorList,
  type ProjectId,
  type ScheduledTask,
  type ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as DateTime from "effect/DateTime";

import { threadKey } from "./state/entities.ts";
import { threadNeedsUser } from "./state/inboxBuckets.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { effectiveSnoozed } from "./state/threadSettled.ts";
import { isThreadWorking } from "./state/threadInbox.ts";

export interface EnvironmentOrchestrator extends Orchestrator {
  readonly environmentId: EnvironmentId;
}

export interface OrchestratorArrangement {
  readonly orchestrators: ReadonlyArray<EnvironmentOrchestrator>;
  /** All membership, including user chats attached for supervision. */
  readonly ownerByThreadKey: ReadonlyMap<string, EnvironmentOrchestrator>;
  /** The current orchestrator's title for chats launched as its agents. */
  readonly ownedThreadTitleByKey: ReadonlyMap<string, string>;
  /** Thread keys of orchestrators and agents still in play, which the main thread list leaves out. */
  readonly nestedThreadKeys: ReadonlySet<string>;
}

export const EMPTY_ORCHESTRATOR_ARRANGEMENT: OrchestratorArrangement = {
  orchestrators: [],
  ownerByThreadKey: new Map(),
  ownedThreadTitleByKey: new Map(),
  nestedThreadKeys: new Set(),
};

export function arrangeOrchestrators(
  lists: ReadonlyArray<readonly [EnvironmentId, OrchestratorList]>,
): OrchestratorArrangement {
  const orchestrators = lists.flatMap(([environmentId, list]) =>
    list.orchestrators.map((orchestrator) => ({ ...orchestrator, environmentId })),
  );
  const ownerByThreadKey = new Map<string, EnvironmentOrchestrator>();
  const ownedThreadTitleByKey = new Map<string, string>();
  const nestedThreadKeys = new Set<string>();
  for (const orchestrator of orchestrators) {
    const { environmentId } = orchestrator;
    nestedThreadKeys.add(threadKey({ environmentId, threadId: orchestrator.threadId }));
    for (const agent of orchestrator.agents) {
      const key = threadKey({ environmentId, threadId: agent.threadId });
      ownerByThreadKey.set(key, orchestrator);
      if (agent.addedBy === "orchestrator") ownedThreadTitleByKey.set(key, orchestrator.title);
      if (!agent.settled) nestedThreadKeys.add(key);
    }
  }
  return { orchestrators, ownerByThreadKey, ownedThreadTitleByKey, nestedThreadKeys };
}

/**
 * The list before the server sends one, as on a launch while it is unreachable: each project's
 * newest orchestrator chat among the cached threads. Who works for it is not known yet.
 */
export function orchestratorsFromThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
): OrchestratorList {
  const newest = new Map<ProjectId, EnvironmentThreadShell>();
  for (const thread of threads) {
    if (
      thread.environmentId === environmentId &&
      isOrchestratorThreadId(thread.id) &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.createdAt > (newest.get(thread.projectId)?.createdAt ?? "")
    ) {
      newest.set(thread.projectId, thread);
    }
  }
  return {
    orchestrators: [...newest.values()].map(({ id, projectId, title, createdAt }) => ({
      threadId: id,
      projectId,
      title,
      createdAt,
      agents: [],
      olderAgentCount: 0,
      contextUpdatedAt: null,
    })),
  };
}

/**
 * `nestedThreadKeys` for a list filtered to some projects, by `projectStandingKey`. An agent stays
 * in the list when its orchestrator's project is filtered out.
 */
export function nestedThreadKeysIn(
  arrangement: OrchestratorArrangement,
  projectKeys: ReadonlySet<string> | null,
): ReadonlySet<string> {
  if (projectKeys === null) return arrangement.nestedThreadKeys;
  return new Set(
    [...arrangement.nestedThreadKeys].filter((key) => {
      const owner = arrangement.ownerByThreadKey.get(key);
      return owner === undefined || projectKeys.has(projectStandingKey(owner));
    }),
  );
}

/** What an agent is doing, from most to least pressing for the user. */
const ORCHESTRATOR_AGENT_STATES = ["needs-you", "working", "failed", "idle", "settled"] as const;
export type OrchestratorAgentState = (typeof ORCHESTRATOR_AGENT_STATES)[number];

/** `shell` is undefined for an older settled chat the client has not loaded. */
export function orchestratorAgentState(
  agent: Pick<OrchestratorAgent, "settled">,
  shell: EnvironmentThreadShell | null | undefined,
): OrchestratorAgentState {
  if (shell == null) return agent.settled ? "settled" : "idle";
  // First: a settled chat keeps the plan it proposed, which would count as needing the user.
  if (shell.settledOverride === "settled") return "settled";
  if (threadNeedsUser(shell)) return "needs-you";
  if (isThreadWorking(shell)) return "working";
  return shell.latestRun?.status === "failed" ? "failed" : "idle";
}

/** One thing that wakes an orchestrator without the user: a schedule, webhook or watched PR. */
export type OrchestratorSubscription =
  | { readonly kind: "task"; readonly key: string; readonly task: ScheduledTask }
  | {
      readonly kind: "pull-request";
      readonly key: string;
      /** The chat that watches it: the orchestrator or one of its agents. */
      readonly threadId: ThreadId;
      readonly pullRequest: ThreadPullRequestLink;
    };

export function orchestratorSubscriptions(input: {
  readonly orchestratorThreadId: ThreadId;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  /** The orchestrator's own shell first, then its agents'. */
  readonly threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "pullRequests">>;
}): ReadonlyArray<OrchestratorSubscription> {
  return [
    ...input.tasks.flatMap((task) =>
      task.threadId === input.orchestratorThreadId && task.enabled
        ? [{ kind: "task" as const, key: `task:${task.id}`, task }]
        : [],
    ),
    ...input.threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((pullRequest) =>
        pullRequest.watch === undefined
          ? []
          : [
              {
                kind: "pull-request" as const,
                key: `pull-request:${thread.id}:${pullRequest.url}`,
                threadId: thread.id,
                pullRequest,
              },
            ],
      ),
    ),
  ];
}

export interface ProjectStanding {
  /** Open chats by state. Settled and snoozed ones and the orchestrator's own chat are left out. */
  readonly chats: Readonly<
    Record<Exclude<OrchestratorAgentState, "settled">, ReadonlyArray<EnvironmentThreadShell>>
  >;
  /** Its newest activity, settled chats included; null for a project without chats. */
  readonly lastActiveAt: string | null;
}

export const projectStandingKey = (ref: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) => `${ref.environmentId}:${ref.projectId}`;

/**
 * Where every project stands, from all of its chats and not only its orchestrator's agents. An
 * agent working in another project counts for the project whose orchestrator runs it.
 */
export function projectStandings(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  ownerByThreadKey: OrchestratorArrangement["ownerByThreadKey"],
): ReadonlyMap<string, ProjectStanding> {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const standings = new Map<
    string,
    {
      chats: Record<Exclude<OrchestratorAgentState, "settled">, EnvironmentThreadShell[]>;
      lastActiveAt: string | null;
    }
  >();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isOrchestratorThreadId(thread.id) ||
      !isListedThreadLineage(thread.lineage)
    ) {
      continue;
    }
    const { environmentId } = thread;
    const owner = ownerByThreadKey.get(threadKey({ environmentId, threadId: thread.id }));
    const key = projectStandingKey({
      environmentId,
      projectId: owner?.projectId ?? thread.projectId,
    });
    let standing = standings.get(key);
    if (standing === undefined) {
      standing = {
        chats: { "needs-you": [], working: [], failed: [], idle: [] },
        lastActiveAt: null,
      };
      standings.set(key, standing);
    }
    const activeAt =
      thread.latestRun?.completedAt ?? thread.latestUserMessageAt ?? thread.createdAt;
    if (standing.lastActiveAt === null || activeAt > standing.lastActiveAt) {
      standing.lastActiveAt = activeAt;
    }
    const state = orchestratorAgentState({ settled: thread.settledOverride === "settled" }, thread);
    if (state !== "settled" && !effectiveSnoozed(thread, { now }))
      standing.chats[state].push(thread);
  }
  return standings;
}
