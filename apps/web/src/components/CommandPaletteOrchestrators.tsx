import { openWork } from "~/components/orchestrator/orchestratorPanelStore";
import type { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { GlobeIcon, ListChecksIcon, NetworkIcon } from "lucide-react";

import { useOpenOrchestrator } from "../hooks/useOpenOrchestrator";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { orchestratorProjects } from "../orchestratorProjects";
import {
  useCanReadProjectTasks,
  useGlobalOrchestrators,
  useOrchestratorArrangement,
  useOrchestratorEnvironmentIds,
} from "../state/orchestrators";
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
  activeThread: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const gt = useGT();
  const openOrchestrator = useOpenOrchestrator();
  const globals = useGlobalOrchestrators().map(({ ref, environmentLabel }) => ({
    kind: "action" as const,
    value: `action:global-orchestrator:${ref.environmentId}`,
    searchTerms: ["global", "orchestrator", "all projects", "inbox", "history", environmentLabel],
    title: gt`Global orchestrator`,
    description: environmentLabel,
    icon: <GlobeIcon className={ITEM_ICON_CLASS} />,
    run: () => openOrchestrator(ref, "global"),
  }));
  const canReadProjectTasks = useCanReadProjectTasks(activeThread?.environmentId ?? null);
  const projects = orchestratorProjects({
    groups: useSidebarProjectGroups(),
    environmentIds: useOrchestratorEnvironmentIds(),
    orchestrators: useOrchestratorArrangement().orchestrators,
  });
  if (projects.length === 0) return globals;
  const current = projects.find(
    ({ ref }) =>
      ref.environmentId === currentProject?.environmentId && ref.projectId === currentProject.id,
  );
  const icon = <NetworkIcon className={ITEM_ICON_CLASS} />;
  return [
    ...globals,
    ...(current && activeThread && canReadProjectTasks
      ? [
          {
            kind: "action" as const,
            value: "action:project-tasks",
            searchTerms: [
              "tasks",
              "project",
              "progress",
              "status",
              "history",
              "work",
              "subagents",
              "agents",
              "lineage",
              "delegated",
              "children",
            ],
            title: gt({ context: "current orchestrator tasks" })`Work`,
            description: current.project.title,
            icon: <ListChecksIcon className={ITEM_ICON_CLASS} />,
            run: async () => openWork(activeThread, "project-tasks"),
          },
        ]
      : []),
    ...(current
      ? [
          {
            kind: "action" as const,
            value: "action:open-orchestrator",
            searchTerms: ["orchestrator", "status", "agents", "overview"],
            title: gt`Open orchestrator`,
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
      title: gt`Orchestrators`,
      icon,
      addonIcon: <NetworkIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "orchestrators",
          label: gt`Orchestrators`,
          items: [
            ...globals,
            ...projects.map(({ key, ref, project, environmentLabel }) => ({
              kind: "action" as const,
              value: `orchestrator:${key}`,
              searchTerms: [project.title],
              title: project.title,
              ...(environmentLabel ? { description: environmentLabel } : {}),
              icon: <ProjectFavicon project={project} className="size-4" />,
              run: () => openOrchestrator(ref),
            })),
          ],
        },
      ],
    },
  ];
}
