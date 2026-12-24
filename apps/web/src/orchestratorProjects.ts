import {
  type EnvironmentOrchestrator,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import type { SidebarProjectGroupMember, SidebarProjectSnapshot } from "./sidebarProjectGrouping";

export interface OrchestratorProject {
  /** `projectStandingKey`, also how the sidebar scopes projects. */
  readonly key: string;
  readonly ref: ScopedProjectRef;
  readonly group: SidebarProjectSnapshot;
  readonly project: SidebarProjectGroupMember;
  /** Set when another project has the same name. */
  readonly environmentLabel: string | null;
  readonly orchestratorSupported: boolean;
  /** Null until the chat is first opened. */
  readonly orchestrator: EnvironmentOrchestrator | null;
}

/**
 * Every project with an orchestrator to open, in sidebar order and without No project. An archived
 * one stays last while it has an orchestrator chat, which the thread list leaves to it.
 */
export function orchestratorProjects(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly orchestrators: ReadonlyArray<EnvironmentOrchestrator>;
  readonly includeWorkspaces?: boolean;
}): ReadonlyArray<OrchestratorProject> {
  const orchestratorByProject = new Map(
    input.orchestrators.map((orchestrator) => [projectStandingKey(orchestrator), orchestrator]),
  );
  const members = [
    ...pickableProjectGroups(input.groups),
    ...input.groups.filter((group) => group.archived),
  ].flatMap((group) =>
    group.memberProjects
      .filter(
        (project) =>
          project.isScratch !== true &&
          (input.includeWorkspaces || input.environmentIds.includes(project.environmentId)) &&
          (project.archivedAt == null ||
            orchestratorByProject.has(
              projectStandingKey({ environmentId: project.environmentId, projectId: project.id }),
            )),
      )
      .map((project) => ({ group, project })),
  );
  const countByTitle = new Map<string, number>();
  for (const { project } of members) {
    countByTitle.set(project.title, (countByTitle.get(project.title) ?? 0) + 1);
  }
  return members.map(({ group, project }) => {
    const ref = { environmentId: project.environmentId, projectId: project.id };
    const key = projectStandingKey(ref);
    return {
      key,
      ref,
      group,
      project,
      environmentLabel: countByTitle.get(project.title)! > 1 ? project.environmentLabel : null,
      orchestratorSupported: input.environmentIds.includes(ref.environmentId),
      orchestrator: orchestratorByProject.get(key) ?? null,
    };
  });
}
