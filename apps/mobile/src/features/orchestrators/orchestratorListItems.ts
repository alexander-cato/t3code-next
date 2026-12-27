import {
  projectShelf,
  projectShelves,
  type ProjectShelf,
  projectStandingKey,
  projectStandings,
  type EnvironmentOrchestrator,
  type OrchestratorArrangement,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ThreadListItem } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { sortHomeProjectScopes, type HomeProjectScope } from "../home/homeThreadList";
import type { ThreadListRowItem } from "../threads/threadList";
import type { OrchestratorListItem } from "./orchestratorSectionItems";
import { projectStatus } from "./projectStatus";

/** Projects listed before "Show more", besides the ones that have something going on. */
export const ORCHESTRATOR_ROW_LIMIT = 8;

export interface OrchestratorListInput {
  readonly arrangement: OrchestratorArrangement;
  readonly globalHosts: ReadonlyMap<EnvironmentId, EnvironmentProject>;
  /** Every project with an orchestrator, and the groups that order them. */
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly collapsed: boolean;
  readonly folded?: readonly ProjectShelf[];
  readonly showsAll: boolean;
  /** `projectStandingKey`s of the projects whose agents are listed. */
  readonly expandedKeys: ReadonlyArray<string>;
  /** Where the viewer may approve workflow runs, which then need them. */
  readonly sourceControlWriters: ReadonlySet<EnvironmentId>;
  /** When the user last wrote in settled chats this device does not hold, by `projectStandingKey`. */
  readonly olderUserMessageTimes?: ReadonlyMap<string, string>;
}

/** The shells of an orchestrator's agents that are still in play. */
function openAgentThreads(
  orchestrator: EnvironmentOrchestrator | undefined,
  shells: ReadonlyMap<string, EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (orchestrator === undefined) return [];
  return orchestrator.agents.flatMap((agent) => {
    const shell = agent.settled
      ? undefined
      : shells.get(scopedThreadKey(orchestrator.environmentId, agent.threadId));
    return shell === undefined || shell.archivedAt !== null ? [] : [shell];
  });
}

export function buildOrchestratorListItems(input: {
  readonly orchestrators: OrchestratorListInput;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<ScopedProjectRef> | null;
  readonly selectedThreadKey: string | null;
  /** Threads listed even where their row would be folded away, as the open one is. */
  readonly keptThreadKeys?: ReadonlySet<string> | undefined;
  readonly now: string;
  readonly agentRows: (items: ReadonlyArray<ThreadListItem>) => ReadonlyArray<ThreadListRowItem>;
}): ReadonlyArray<ThreadListRowItem> {
  const { arrangement, scopes, collapsed, showsAll, expandedKeys, sourceControlWriters } =
    input.orchestrators;
  const { threads, selectedThreadKey } = input;
  const isKept = (key: string) =>
    key === selectedThreadKey || input.keptThreadKeys?.has(key) === true;
  const scopedKeys =
    input.projectRefs == null ? null : new Set(input.projectRefs.map(projectStandingKey));
  const projects = input.orchestrators.projects.filter(
    (project) =>
      (input.environmentId === null || project.environmentId === input.environmentId) &&
      (scopedKeys === null || scopedKeys.has(keyOf(project))),
  );
  const globalProjects = [...input.orchestrators.globalHosts.values()].filter(
    (project) =>
      (input.environmentId === null || project.environmentId === input.environmentId) &&
      (input.projectRefs == null ||
        input.projectRefs.some((ref) => ref.environmentId === project.environmentId)),
  );
  if (projects.length === 0 && globalProjects.length === 0) return [];

  const standings = projectStandings(
    threads,
    arrangement.ownerByThreadKey,
    input.orchestrators.olderUserMessageTimes,
  );
  const shells = new Map(
    threads.map((thread) => [scopedThreadKey(thread.environmentId, thread.id), thread]),
  );
  const orchestrators = new Map(
    arrangement.orchestrators.map((orchestrator) => [
      projectStandingKey(orchestrator),
      orchestrator,
    ]),
  );
  const titleCounts = new Map<string, number>();
  for (const { title } of projects) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);

  let quietCount = 0;
  const groups = sortProjectsByGroupOrder(
    projects,
    sortHomeProjectScopes({
      scopes,
      // Opening a project's orchestrator for the first time creates its chat, which is no activity.
      threads: threads.filter(
        (thread) => thread.latestUserMessageAt !== null || !isOrchestratorThreadId(thread.id),
      ),
      pendingTasks: [],
      projectSortOrder: "updated_at",
    }).map((scope) => ({ ...scope, memberProjectRefs: scope.projectRefs })),
  ).map((project) => {
    const key = keyOf(project);
    const orchestrator = orchestrators.get(key);
    const chatKey =
      orchestrator === undefined
        ? null
        : scopedThreadKey(orchestrator.environmentId, orchestrator.threadId);
    const standing = standings.get(key);
    const status = projectStatus(standing, chatKey === null ? undefined : shells.get(chatKey), {
      canWriteSourceControl: sourceControlWriters.has(project.environmentId),
      nextWakeAt: orchestrator?.nextWakeAt,
    });
    const shelf = projectShelf(
      status.state && { kind: status.state, wait: status.wait },
      standing,
      project,
    );
    if (shelf === "projects") quietCount++;
    const agents = openAgentThreads(orchestrator, shells);
    const isKeptAgent = (thread: EnvironmentThreadShell) =>
      isKept(scopedThreadKey(thread.environmentId, thread.id));
    const expanded = expandedKeys.includes(key);
    const row: OrchestratorListItem = {
      type: "list-orchestrator",
      key: `list-orchestrator:${key}`,
      project,
      showsEnvironment: (titleCounts.get(project.title) ?? 0) > 1,
      threadId: orchestrator?.threadId ?? null,
      ...status,
      lastActiveAt: status.activeAt ?? null,
      hasAgents: agents.length > 0,
      expanded,
    };
    return {
      row,
      shelf,
      // A collapsed row still lists the open agent, as a collapsed shelf does.
      agents: expanded ? agents : agents.filter(isKeptAgent),
      listed:
        showsAll ||
        quietCount <= ORCHESTRATOR_ROW_LIMIT ||
        shelf !== "projects" ||
        (chatKey !== null && isKept(chatKey)) ||
        agents.some(isKeptAgent),
    };
  });

  const result: ThreadListRowItem[] = [];
  for (const project of globalProjects) {
    const { environmentId } = project;
    const global = arrangement.globalByEnvironmentId.get(environmentId);
    if (global === undefined) continue;
    const threadId = global?.threadId ?? null;
    const status = projectStatus(
      undefined,
      threadId === null ? undefined : shells.get(scopedThreadKey(environmentId, threadId)),
      {
        canWriteSourceControl: sourceControlWriters.has(environmentId),
        nextWakeAt: global?.nextWakeAt,
      },
    );
    const requests = groups.reduce(
      (total, { row }) =>
        row.project.environmentId === environmentId && row.state === "needs-you"
          ? total + row.count
          : total,
      status.state === "needs-you" ? status.count : 0,
    );
    result.push({
      type: "list-orchestrator",
      key: `list-orchestrator:global:${environmentId}`,
      global: true,
      project,
      showsEnvironment: globalProjects.length > 1,
      threadId,
      ...(requests > 0 ? { state: "needs-you" as const, count: requests, wait: null } : status),
      lastActiveAt: status.activeAt ?? null,
      hasAgents: false,
      expanded: false,
    });
  }
  const listed = groups.filter((group) => group.listed);
  for (const { shelf, rows } of projectShelves(listed, (group) => group)) {
    const folded =
      shelf === "projects" ? collapsed : input.orchestrators.folded?.includes(shelf) === true;
    result.push({
      type: "list-orchestrators",
      key: shelf === "projects" ? "list-orchestrators" : `list-orchestrators:${shelf}`,
      shelf,
      collapsed: folded,
      count: rows.length,
    });
    if (folded) continue;
    for (const { row, agents } of rows) {
      result.push(row);
      for (const item of input.agentRows(
        agents.map((agent): ThreadListItem => {
          const snoozed = effectiveSnoozed(agent, { now: input.now });
          return {
            thread: agent,
            variant: snoozed ? "slim" : "card",
            snoozed,
            pinned: agent.pinnedAt != null,
            wokeAt: null,
            isLast: false,
          };
        }),
      )) {
        // A pinned agent is also in Pinned, so its row here needs a key of its own.
        result.push(
          item.type === "list-thread"
            ? { ...item, key: item.key.replace("list-thread:", "list-agent:"), agent: true }
            : item,
        );
      }
    }
  }
  if (collapsed) return result;
  const hiddenCount = groups.length - listed.length;
  if (hiddenCount > 0 || (showsAll && quietCount > ORCHESTRATOR_ROW_LIMIT)) {
    result.push({ type: "list-orchestrators-more", key: "list-orchestrators-more", hiddenCount });
  }
  return result;
}

const keyOf = (project: EnvironmentProject) =>
  projectStandingKey({ environmentId: project.environmentId, projectId: project.id });

export function withOrchestratorItems(
  orchestratorItems: ReadonlyArray<ThreadListRowItem>,
  threadItems: ThreadListRowItem[],
): ThreadListRowItem[] {
  if (orchestratorItems.length === 0) return threadItems;
  return [
    ...orchestratorItems,
    ...(threadItems[0]?.type === "list-thread" || threadItems[0]?.type === "list-group"
      ? [{ type: "list-threads-header", key: "list-threads-header" } as const]
      : []),
    ...threadItems,
  ];
}
