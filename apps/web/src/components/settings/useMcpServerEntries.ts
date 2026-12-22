import { useAtomValue } from "@effect/atom-react";
import {
  listMcpServerEntries,
  projectMcpServerConfigs,
} from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";

/** The rows of Settings → MCP servers, which the sidebar's count reads too. */
export function useMcpServerEntries(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
) {
  const m = useMessages();
  const groups = useSettingsProjectGroups();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const home = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.homeDirectory,
  );
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const input = projectId === undefined ? {} : { projectId };
  const configs =
    projectId === undefined
      ? (settings?.mcpServers ?? {})
      : projectMcpServerConfigs(settings, projectId);
  const failures =
    useAtomValue(mcpFailuresByEnvironmentAtom)
      .find((entry) => entry.environmentId === environmentId)
      ?.failures.filter(
        (failure) =>
          projectId === undefined || failure.projectId === null || failure.projectId === projectId,
      ) ?? [];
  const checkouts = new Map<ProjectId, { label: string; workspaceRoot: string }>();
  for (const group of groups) {
    const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
    for (const { id, workspaceRoot } of local) {
      checkouts.set(id, {
        label: local.length > 1 ? workspaceRoot : group.displayName,
        workspaceRoot,
      });
    }
  }
  const gatewayQuery = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input }),
    m,
  );
  const agentQuery = useEnvironmentQuery(
    canManage ? serverEnvironment.agentMcpServers({ environmentId, input }) : null,
    m,
  );
  const entries = listMcpServerEntries({
    settings,
    configs,
    statuses: gatewayQuery.data?.servers ?? [],
    native: agentQuery.data?.servers ?? [],
    failures: canManage ? failures : [],
    scope: projectId,
    projectRoot: (id) => checkouts.get(id)?.workspaceRoot,
    home,
  });
  return { entries, settings, configs, canManage, checkouts, gatewayQuery, agentQuery };
}
