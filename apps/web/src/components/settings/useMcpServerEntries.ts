import { useAtomValue } from "@effect/atom-react";
import {
  listMcpServerEntries,
  mcpFailuresInScope,
  projectCheckouts,
  projectMcpServerConfigs,
} from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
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
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    projectId === undefined ? null : [projectId],
  );
  const checkouts = projectCheckouts(
    environmentId,
    groups.map((group) => ({ label: group.displayName, projects: group.memberProjects })),
  );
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
