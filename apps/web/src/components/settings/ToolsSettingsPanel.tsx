import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  isManagedSettingPath,
  suggestMcpServerName,
  type EnvironmentId,
  type McpMigrationInput,
  type ProjectId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { useManagedPolicy } from "../../state/managedPolicy";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useMcpMigrationDialog } from "./McpMigrationDialog";
import { useMcpServerDialog } from "./McpServerDialog";
import {
  AddedServerSignIn,
  EditControl,
  McpServerRow,
  type McpServerControls,
} from "./McpServerRow";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  gatewayOffImpact,
  listMcpServerEntries,
  matchesMcpServerSearch,
  projectMcpServerConfigs,
} from "./toolsSettings.logic";

/** A list this short is quicker to read than to search. */
const SEARCH_FROM = 8;

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * CCode holds for them, and the servers agents load from their own configs, ready to add.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCP servers`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  const members = scope.members.filter(
    (member) => member.environmentId === environment.environmentId,
  );
  if (projectScoped && members.length !== 1) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCP servers`}>
          <SettingsRow title={<T>Select a checkout to manage project MCP servers.</T>} />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const projectId = projectScoped ? members[0]?.id : undefined;
  return (
    <ToolsSections
      key={`${environment.environmentId}:${projectId ?? ""}`}
      environmentId={environment.environmentId}
      projectId={projectId}
    />
  );
}

function ToolsSections({
  environmentId,
  projectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { groups } = useSettingsScope();
  const navigate = useNavigate();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const scopeInput = projectId === undefined ? {} : { projectId };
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
  const rememberedApprovals =
    settings?.codexMcpToolApprovals.filter(
      (approval) => projectId === undefined || approval.projectId === projectId,
    ) ?? [];
  const checkouts = new Map<ProjectId, { label: string; workspaceRoot: string }>();
  if (failures.length || rememberedApprovals.length) {
    for (const group of groups) {
      const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
      for (const { id, workspaceRoot } of local) {
        checkouts.set(id, {
          label: local.length > 1 ? workspaceRoot : group.displayName,
          workspaceRoot,
        });
      }
    }
  }
  const gatewayQuery = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: scopeInput }),
    m,
  );
  const agentQuery = useEnvironmentQuery(
    canManage ? serverEnvironment.agentMcpServers({ environmentId, input: scopeInput }) : null,
    m,
  );
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const switchNative = (name: string, off: boolean) => {
    if (perServerUpdates) {
      void updateSettings({
        environmentId,
        input: { patch: { setAgentMcpServerOff: { name, off } } },
      });
      return;
    }
    void writeAgentMcpServerOff(
      environmentId,
      settings?.disabledAgentMcpServers ?? [],
      { server: name, off },
      (disabledAgentMcpServers) =>
        updateSettings({ environmentId, input: { patch: { disabledAgentMcpServers } } }),
    );
  };
  const [search, setSearch] = useState("");
  const filter = search.trim().toLowerCase();
  const migration = useMcpMigrationDialog(environmentId);
  const preview = (source: McpMigrationInput["source"]) =>
    void migration.open({ ...scopeInput, source });
  const canApply = useAtomValue(serverEnvironment.mcpMigrationApply.permissionAtom(environmentId));
  const names = new Set(Object.keys(configs));
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [added, setAdded] = useState<{ readonly id: number; readonly name: string } | null>(null);
  const servers = useMcpServerDialog({
    environmentId,
    ...scopeInput,
    names,
    onAdded: (name, config) => {
      if (config.transport.type === "http") setAdded({ id: (added?.id ?? 0) + 1, name });
    },
  });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canEdit = canManage && canWriteSettings && settings !== null;
  const editDisabledReason =
    canManage && !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : undefined;
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const managedPath =
    projectId === undefined ? "mcpServers" : `projectSettingsOverrides.${projectId}.mcpServers`;
  const addLockedReason = policy?.lockedSettings.some(
    (path) => path === managedPath || managedPath.startsWith(`${path}.`),
  )
    ? managed
    : undefined;

  const statuses = gatewayQuery.data?.servers ?? [];
  const entries = listMcpServerEntries({
    settings,
    configs,
    statuses,
    native: agentQuery.data?.servers ?? [],
    failures: canManage ? failures : [],
    scope: projectId,
    projectRoot: (id) => checkouts.get(id)?.workspaceRoot,
  });
  const listed = filter
    ? entries.filter((entry) => matchesMcpServerSearch(entry, filter))
    : entries;
  const loading =
    (gatewayQuery.data === null && gatewayQuery.error === null && settings === null) ||
    (canManage && agentQuery.data === null && agentQuery.error === null);
  const gatewayImpact =
    gatewayQuery.data === null
      ? null
      : gatewayOffImpact(gatewayQuery.data.enabled, gatewayQuery.data.servers);
  const gatewayPaused =
    gatewayQuery.data?.enabled === false && statuses.some((server) => server.gatewayManaged);
  const controls: McpServerControls = {
    environmentId,
    projectId,
    settings,
    canManage,
    canEdit,
    editDisabledReason,
    addLockedReason,
    lockedReason: (path) => (isManagedSettingPath(policy, path) ? managed : undefined),
    projectLabel: (id) => checkouts.get(id)?.label ?? id,
    projectRoot: (id) => checkouts.get(id)?.workspaceRoot,
    checking: gatewayQuery.isPending,
    onRecheck: gatewayQuery.refresh,
    onEdit: servers.edit,
    onImport: (server) => servers.importServer(server, suggestMcpServerName(server.name, names)),
    onSwitchNative: switchNative,
    onPreviewSaved: canApply ? (name) => preview({ kind: "configured", name }) : undefined,
    onPreviewNative: canApply
      ? (server, source) => preview({ kind: "native", name: server.name, source })
      : undefined,
    onOpenThread: (threadId) => {
      const ref = scopeThreadRef(environmentId, threadId);
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
      });
    },
  };

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="mcp-servers"
        title={projectId === undefined ? gt`MCP servers` : gt`Project MCP servers`}
        description={
          projectId === undefined ? undefined : (
            <T>CCode's servers for every project are under All projects.</T>
          )
        }
        headerAction={
          canManage ? (
            <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
              <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
                <PlusIcon aria-hidden />
                <T>Add server</T>
              </Button>
            </EditControl>
          ) : null
        }
      >
        {entries.length > SEARCH_FROM || search !== "" ? (
          <div className="p-2">
            <Input
              type="search"
              aria-label={gt`Search MCP servers`}
              placeholder={gt`Search MCP servers`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        ) : null}
        {gatewayImpact !== null || gatewayPaused ? (
          <McpGatewayOffRow environmentId={environmentId} impact={gatewayImpact} />
        ) : null}
        {editDisabledReason === undefined ? null : (
          <p className="px-4 py-2 text-xs text-muted-foreground">{editDisabledReason}</p>
        )}
        {gatewayQuery.data === null && gatewayQuery.error !== null ? (
          <QueryErrorRow
            title={<T>Couldn't check your MCP servers</T>}
            error={gatewayQuery.error}
            onRetry={gatewayQuery.refresh}
          />
        ) : null}
        {agentQuery.data === null && agentQuery.error !== null ? (
          <QueryErrorRow
            title={<T>Couldn't read your agents' configs</T>}
            error={agentQuery.error}
            onRetry={agentQuery.refresh}
          />
        ) : null}
        {loading ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Checking your MCP servers…</T>
              </span>
            }
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : listed.length > 0 ? (
          listed.map((entry) => <McpServerRow key={entry.key} entry={entry} controls={controls} />)
        ) : (
          <SettingsRow
            title={filter ? <T>No matching MCP servers</T> : <T>No MCP servers</T>}
            description={
              filter ? undefined : canManage ? (
                <T>Add one here, or set one up in an agent's own config.</T>
              ) : (
                <T>No MCP servers configured on this environment.</T>
              )
            }
          />
        )}
      </SettingsSection>
      {rememberedApprovals.length > 0 ? (
        <FoldedSettingsSection
          id="remembered-tool-approvals"
          title={m(T3_TOOLS_TITLE)}
          summary={m(alwaysAllowedCount(rememberedApprovals.length))}
        >
          {rememberedApprovals.map((approval) => {
            const checkout = checkouts.get(approval.projectId)?.label ?? approval.projectId;
            const provider =
              settings?.providerInstances[approval.instanceId]?.displayName ??
              (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
            const detail = [checkout, provider].join(" · ");
            return (
              <SettingsRow
                key={codexMcpToolApprovalKey(approval)}
                title={approval.tool}
                description={detail}
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canWriteSettings}
                    aria-label={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                    onClick={() =>
                      void updateSettings({
                        environmentId,
                        input: { patch: { revokeCodexMcpToolApprovals: [approval] } },
                      })
                    }
                  >
                    <T>Revoke</T>
                  </Button>
                }
              />
            );
          })}
          <div className="flex justify-end px-3 py-2 sm:px-4">
            <Button
              variant="ghost"
              size="sm"
              disabled={!canWriteSettings}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { revokeCodexMcpToolApprovals: rememberedApprovals } },
                })
              }
            >
              <T>Reset all</T>
            </Button>
          </div>
        </FoldedSettingsSection>
      ) : null}
      {servers.dialog}
      {added === null ? null : (
        <AddedServerSignIn
          key={added.id}
          environmentId={environmentId}
          projectId={projectId}
          server={added.name}
          status={statuses.find((server) => server.name === added.name)}
        />
      )}
      {migration.dialog}
    </SettingsPageContainer>
  );
}

function QueryErrorRow({
  title,
  error,
  onRetry,
}: {
  readonly title: ReactNode;
  readonly error: string;
  readonly onRetry: () => void;
}) {
  return (
    <SettingsRow
      title={title}
      description={<span role="alert">{error}</span>}
      control={
        <Button variant="outline" size="sm" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      }
    />
  );
}

function McpGatewayOffRow({
  environmentId,
  impact,
}: {
  readonly environmentId: EnvironmentId;
  readonly impact: "sign-in-and-use" | "sign-in" | "use" | null;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 first:rounded-t-xl">
      <p className="min-w-0 text-xs text-muted-foreground">
        {impact === "sign-in" ? (
          <T>The MCP gateway is off, so you can't sign in here.</T>
        ) : impact === "use" ? (
          <T>The MCP gateway is off, so agents don't use these sign-ins.</T>
        ) : (
          <T>
            The MCP gateway is off. Turn it on in Labs to route eligible HTTP servers through CCode.
          </T>
        )}
      </p>
      <Button
        variant="outline"
        size="sm"
        render={
          <Link to="/settings/labs" search={{ machine: environmentId }} hash="mcp-gateway-beta" />
        }
      >
        <T>Open Labs</T>
      </Button>
    </div>
  );
}
