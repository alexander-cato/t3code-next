import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  projectStandingKey,
  type ProjectShelf,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { useProjects } from "../../state/entities";
import {
  globalOrchestratorHostsAtom,
  orchestratorEnvironment,
  orchestratorEnvironmentIdsAtom,
  useOrchestratorArrangement,
} from "../../state/orchestrators";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildHomeProjectScopes } from "../home/homeThreadList";
import type { OrchestratorListInput } from "./orchestratorListItems";

const foldedShelvesAtom = Atom.make<readonly ProjectShelf[]>([]).pipe(Atom.keepAlive);
const NONE: ReadonlyArray<string> = [];

export const showAllOrchestratorsAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:show-all-orchestrators"),
);

/** What the thread lists need to show the Orchestrators section. */
export function useOrchestratorList(): OrchestratorListInput {
  const arrangement = useOrchestratorArrangement();
  const globalHosts = useAtomValue(globalOrchestratorHostsAtom);
  const olderUserMessageTimes = useAtomValue(orchestratorEnvironment.olderUserMessageTimesAtom);
  const environmentIds = useAtomValue(orchestratorEnvironmentIdsAtom);
  const sourceControlWriters = useEnvironmentsWithScope(
    // The hook builds an atom per list it is given, so the list keeps its identity.
    useMemo(() => environmentIds.map((environmentId) => ({ environmentId })), [environmentIds]),
    AuthSourceControlWriteScope,
  );
  const allProjects = useProjects();
  const { sidebarProjectGroupingMode } = useMobileProjectGroupingSettings();
  const folded = useAtomValue(foldedShelvesAtom);
  const showsAll = useAtomValue(showAllOrchestratorsAtom);
  const collapsed = useAtomValue(
    mobilePreferencesAtom,
    (preferences) =>
      AsyncResult.isSuccess(preferences) && preferences.value.orchestratorsCollapsed === true,
  );
  const expandedKeys = useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences) ? (preferences.value.expandedOrchestrators ?? NONE) : NONE,
  );
  // An archived project stays while it has an orchestrator chat, which the thread list leaves to it.
  const openedProjectKeys = new Set(arrangement.orchestrators.map(projectStandingKey));
  const projects = allProjects.filter(
    (project) =>
      !project.isScratch &&
      environmentIds.includes(project.environmentId) &&
      (project.archivedAt == null ||
        openedProjectKeys.has(
          projectStandingKey({ environmentId: project.environmentId, projectId: project.id }),
        )),
  );
  const scopes = buildHomeProjectScopes({
    projects: allProjects,
    environmentId: null,
    projectGroupingMode: sidebarProjectGroupingMode,
  });
  return {
    arrangement,
    globalHosts,
    projects,
    scopes,
    collapsed,
    folded,
    showsAll,
    expandedKeys,
    sourceControlWriters,
    olderUserMessageTimes,
  };
}

export function useToggleOrchestratorsCollapsed() {
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const setFolded = useAtomSet(foldedShelvesAtom);
  return (shelf: ProjectShelf) => {
    if (shelf !== "projects") {
      setFolded((current) =>
        current.includes(shelf) ? current.filter((key) => key !== shelf) : [...current, shelf],
      );
      return;
    }
    void savePreferences({
      transform: (current) => ({ orchestratorsCollapsed: current.orchestratorsCollapsed !== true }),
    });
  };
}

/** Shows or hides a project's agents in the thread lists. Saved on this device. */
export function useSetOrchestratorExpanded() {
  const savePreferences = useAtomCommand(saveMobilePreferences);
  return (project: ScopedProjectRef, expanded: boolean) => {
    const key = projectStandingKey(project);
    void savePreferences({
      transform: (current) => ({
        expandedOrchestrators: [
          ...(current.expandedOrchestrators ?? NONE).filter((other) => other !== key),
          ...(expanded ? [key] : []),
        ],
      }),
    });
  };
}
