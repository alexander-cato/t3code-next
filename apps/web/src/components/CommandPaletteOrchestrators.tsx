import type { ProjectId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useOpenOrchestrator } from "../hooks/useOpenOrchestrator";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { orchestratorProjects } from "../orchestratorProjects";
import { useOrchestratorArrangement, useOrchestratorEnvironmentIds } from "../state/orchestrators";
import {
  ADDON_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
  ITEM_ICON_CLASS,
} from "./CommandPalette.logic";
import { ProjectFavicon } from "./ProjectFavicon";

/** Opens the current project's orchestrator, or any project's by its name. */
export function useCommandPaletteOrchestratorItems(
  currentProject: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null,
): ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const gt = useGT();
  const openOrchestrator = useOpenOrchestrator();
  const projects = orchestratorProjects({
    groups: useSidebarProjectGroups(),
    environmentIds: useOrchestratorEnvironmentIds(),
    orchestrators: useOrchestratorArrangement().orchestrators,
  });
  if (projects.length === 0) return [];
  const current = projects.find(
    ({ ref }) =>
      ref.environmentId === currentProject?.environmentId && ref.projectId === currentProject.id,
  );
  const icon = <NetworkIcon className={ITEM_ICON_CLASS} />;
  return [
    ...(current
      ? [
          {
            kind: "action" as const,
            value: "action:open-orchestrator",
            searchTerms: ["orchestrator", "status", "agents", "overview"],
            title: gt("Open orchestrator"),
            description: current.project.title,
            icon,
            run: () => openOrchestrator(current.ref),
          },
        ]
      : []),
    {
      kind: "submenu" as const,
      value: "action:orchestrators",
      searchTerms: ["orchestrator", "status", "agents", "projects"],
      title: gt("Orchestrators"),
      icon,
      addonIcon: <NetworkIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "orchestrators",
          label: gt("Orchestrators"),
          items: projects.map(({ key, ref, project, environmentLabel }) => ({
            kind: "action" as const,
            value: `orchestrator:${key}`,
            searchTerms: [project.title],
            title: project.title,
            ...(environmentLabel ? { description: environmentLabel } : {}),
            icon: <ProjectFavicon project={project} className="size-4" />,
            run: () => openOrchestrator(ref),
          })),
        },
      ],
    },
  ];
}
