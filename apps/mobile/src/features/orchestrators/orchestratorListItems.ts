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
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  type EnvironmentId,
  isOrchestratorThreadId,
  type ScopedProjectRef,
} from "@t3tools/contracts";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { sortHomeProjectScopes, type HomeProjectScope } from "../home/homeThreadList";
import type { ThreadListV2Item, ThreadListV2ListItem } from "../threads/threadListV2";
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
  readonly now: string;
  readonly agentRows: (
    items: ReadonlyArray<ThreadListV2Item>,
  ) => ReadonlyArray<ThreadListV2ListItem>;
}): ReadonlyArray<ThreadListV2ListItem> {
  const { arrangement, scopes, collapsed, showsAll, expandedKeys, sourceControlWriters } =
    input.orchestrators;
  const { threads, selectedThreadKey } = input;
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

  const standings = projectStandings(threads, arrangement.ownerByThreadKey);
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
    const shelf = projectShelf(status.state);
    if (shelf === "projects") quietCount++;
    const agents = openAgentThreads(orchestrator, shells);
    const isSelected = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey;
    const expanded = expandedKeys.includes(key);
    const row: OrchestratorListItem = {
      type: "v2-orchestrator",
      key: `v2-orchestrator:${key}`,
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
      agents: expanded ? agents : agents.filter(isSelected),
      listed:
        showsAll ||
        quietCount <= ORCHESTRATOR_ROW_LIMIT ||
        shelf !== "projects" ||
        (chatKey !== null && chatKey === selectedThreadKey) ||
        agents.some(isSelected),
    };
  });

  const result: ThreadListV2ListItem[] = [];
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
      type: "v2-orchestrator",
      key: `v2-orchestrator:global:${environmentId}`,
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
      type: "v2-orchestrators",
      key: shelf === "projects" ? "v2-orchestrators" : `v2-orchestrators:${shelf}`,
      shelf,
      collapsed: folded,
      count: rows.length,
    });
    if (folded) continue;
    for (const { row, agents } of rows) {
      result.push(row);
      for (const item of input.agentRows(
        agents.map((agent): ThreadListV2Item => {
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
          item.type === "v2-thread"
            ? { ...item, key: item.key.replace("v2-thread:", "v2-agent:"), agent: true }
            : item,
        );
      }
    }
  }
  if (collapsed) return result;
  const hiddenCount = groups.length - listed.length;
  if (hiddenCount > 0 || (showsAll && quietCount > ORCHESTRATOR_ROW_LIMIT)) {
    result.push({ type: "v2-orchestrators-more", key: "v2-orchestrators-more", hiddenCount });
  }
  return result;
}

const keyOf = (project: EnvironmentProject) =>
  projectStandingKey({ environmentId: project.environmentId, projectId: project.id });

export function withOrchestratorItems(
  orchestratorItems: ReadonlyArray<ThreadListV2ListItem>,
  threadItems: ThreadListV2ListItem[],
): ThreadListV2ListItem[] {
  if (orchestratorItems.length === 0) return threadItems;
  return [
    ...orchestratorItems,
    ...(threadItems[0]?.type === "v2-thread"
      ? [{ type: "v2-threads-header", key: "v2-threads-header" } as const]
      : []),
    ...threadItems,
  ];
}
