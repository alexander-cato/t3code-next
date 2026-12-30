import { suggestMcpServerName, type McpMigrationInput } from "@t3tools/contracts/agentTools";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { McpGatewayServer } from "@t3tools/contracts/provider";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { toastManager } from "../ui/toast";
import { codexMcpToolApprovalKey } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  gatewayOffImpact,
  matchesMcpServerSearch,
  offersMcpSignIn,
} from "@t3tools/client-runtime/tools-settings";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpSignInDialog, type McpSignInFlow } from "../chat/McpSignInDialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useMcpMigrationDialog } from "./McpMigrationDialog";
import { useMcpServerDialog } from "./McpServerDialog";
import { EditControl, McpServerRow, type McpServerControls } from "./McpServerRow";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useMcpSessionSignInFlow } from "../chat/McpSignInAction";
import { Input } from "../ui/input";
import { useMcpServerEntries } from "./useMcpServerEntries";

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
  const navigate = useNavigate();
  const { entries, settings, configs, canManage, checkouts, gatewayQuery, agentQuery } =
    useMcpServerEntries(environmentId, projectId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const scopeInput = projectId === undefined ? {} : { projectId };
  const rememberedApprovals =
    settings?.codexMcpToolApprovals.filter(
      (approval) => projectId === undefined || approval.projectId === projectId,
    ) ?? [];
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const perDriverUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpDriverUpdates === true,
  );
  const switchNative = async (name: string, off: boolean, driver?: ProviderDriverKind) => {
    if (driver !== undefined && !perDriverUpdates) return;
    if (perServerUpdates || driver !== undefined) {
      const result = await updateSettings({
        environmentId,
        input: {
          patch: {
            setAgentMcpServerOff: { name, off, ...(driver === undefined ? {} : { driver }) },
          },
        },
      });
      if (result._tag === "Failure")
        toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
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
  // Held by the page, so a notice that changes or removes its row keeps the sign-in open.
  const sessionSignIn = useMcpSessionSignInFlow(environmentId);
  const gatewaySignIn = useGatewaySignInFlow(environmentId, projectId);
  const signIn = useMcpSignInDialog(null);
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
    perDriverUpdates,
    onSwitchNative: switchNative,
    onPreviewSaved: canApply ? (name) => preview({ kind: "configured", name }) : undefined,
    onPreviewNative: canApply
      ? (server, source) => preview({ kind: "native", name: server.name, source })
      : undefined,
    onSignIn: (target) =>
      void signIn.begin(
        target.kind === "ccode"
          ? gatewaySignIn(target.copy.name)
          : sessionSignIn(target.failure.name, target.signIn),
      ),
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
          <McpGatewayOffRow impact={gatewayImpact} />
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
          status={statuses.find((server) => server.name === added.name)}
          onSignIn={() => void signIn.begin(gatewaySignIn(added.name))}
        />
      )}
      {signIn.dialog}
      {migration.dialog}
    </SettingsPageContainer>
  );
}

/** CCode's own sign-in to one of its servers, through the gateway. */
function useGatewaySignInFlow(environmentId: EnvironmentId, projectId: ProjectId | undefined) {
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  return (server: string): McpSignInFlow => {
    const input = { server, ...(projectId === undefined ? {} : { projectId }) };
    return {
      server,
      start: async () => {
        const result = await start({ environmentId, input });
        return result._tag === "Failure"
          ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
          : { ok: true, value: result.value.authorizationUrl };
      },
      complete: async (callbackUrl) => {
        const result = await complete({ environmentId, input: { ...input, callbackUrl } });
        return result._tag === "Failure"
          ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
          : { ok: true, value: result.value };
      },
    };
  };
}

/** Starts the sign-in of a server just added at an address, once its status shows it offers one. */
function AddedServerSignIn({
  status,
  onSignIn,
}: {
  readonly status: McpGatewayServer | undefined;
  readonly onSignIn: () => void;
}) {
  const handled = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (handled.current || status === undefined) return;
    handled.current = true;
    if (offersMcpSignIn(status)) onSignIn();
  }, [status, onSignIn]);
  return null;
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
  impact,
}: {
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
            The MCP gateway is off, so you can't sign in here and agents don't use these sign-ins.
          </T>
        )}
      </p>
    </div>
  );
}
