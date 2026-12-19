import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  isManagedSettingPath,
  mcpServerTransportSummary,
  mcpGatewayMigrationOrigin,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EnvironmentId,
  type McpGatewayServer,
  type McpMigrationInput,
  type ProjectId,
  type McpServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T3_TOOLS_TITLE, alwaysAllowedCount } from "@t3tools/client-runtime/state/shared-settings";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { BuildingIcon, CheckIcon, EllipsisIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useMcpMigrationDialog } from "./McpMigrationDialog";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  mcpServerNote,
  projectMcpServerConfigs,
  sortAgentMcpServers,
  type McpServerGroup,
  type McpServerNote,
  type McpServerNoteTone,
} from "./toolsSettings.logic";

const TOOLS_GRID_ACTIONS =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content_max-content]";
const TOOLS_GRID_READONLY =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content]";
const AGENT_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(9rem,11.5rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";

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
  const [search, setSearch] = useState("");
  const filter = search.trim().toLowerCase();
  const migration = useMcpMigrationDialog(environmentId);
  const preview = (source: McpMigrationInput["source"]) =>
    void migration.open({ ...scopeInput, source });
  const canApply = useAtomValue(serverEnvironment.mcpMigrationApply.permissionAtom(environmentId));
  const names = new Set(Object.keys(configs));
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  const servers = useMcpServerDialog({
    environmentId,
    ...scopeInput,
    names,
    onAdded: (name, config) => {
      if (config.transport.type === "http") setSignInNext(name);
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
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `${managedPath}.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.some(
    (path) => path === managedPath || managedPath.startsWith(`${path}.`),
  )
    ? managed
    : undefined;

  return (
    <SettingsPageContainer>
      {canManage && settings && failures.length > 0 ? (
        <SettingsSection id="mcp-failures" title={gt`Needs attention`}>
          {failures.map(
            ({
              name,
              instanceId,
              provider,
              signIn,
              canDisable,
              definedBy,
              projectId: failureProjectId,
            }) => {
              const checkout = failureProjectId ? checkouts.get(failureProjectId) : undefined;
              const projectTransport = failureProjectId
                ? settings.projectSettingsOverrides[failureProjectId]?.mcpServers?.[name]?.transport
                : undefined;
              const config =
                definedBy === "settings" ? configOf(settings.mcpServers, name) : undefined;
              const source = config
                ? { transport: config.transport }
                : definedBy === "project" && failureProjectId && projectTransport
                  ? {
                      projectId: failureProjectId,
                      projectLabel: checkout?.workspaceRoot ?? failureProjectId,
                      transport: projectTransport,
                    }
                  : definedBy === "agent" && canDisable && !isT3McpServer(settings, name)
                    ? ("agent" as const)
                    : null;
              const path =
                definedBy === "agent"
                  ? "disabledAgentMcpServers"
                  : definedBy === "project"
                    ? `projectSettingsOverrides.${failureProjectId}.mcpServers.${name}`
                    : `mcpServers.${name}`;
              const locked = isManagedSettingPath(policy, path) ? managed : undefined;
              return (
                <SettingsRow
                  key={JSON.stringify([instanceId, name, definedBy, failureProjectId])}
                  title={
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                        <span className="min-w-0 break-all">{name}</span>
                      </span>
                      {failureProjectId ? (
                        <span className="min-w-0 break-all text-xs text-muted-foreground">
                          {checkout?.label ?? failureProjectId}
                        </span>
                      ) : null}
                    </span>
                  }
                  description={
                    signIn ? (
                      <span className="flex flex-wrap gap-x-2">
                        {gt`${{ provider }} needs a sign-in`}
                        <InlineButton
                          onClick={() => {
                            const ref = scopeThreadRef(environmentId, signIn.threadId);
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: buildThreadRouteParams(
                                resolveThreadOpenRoute(ref, readThreadShell(ref), false),
                              ),
                            });
                          }}
                        >{gt`Open thread`}</InlineButton>
                      </span>
                    ) : (
                      gt`Failed to start in ${{ provider }}`
                    )
                  }
                  control={
                    <div className="flex items-center gap-3">
                      <McpSessionSignIn
                        environmentId={environmentId}
                        server={name}
                        target={signIn}
                      />
                      {source ? (
                        <EditControl
                          lockedReason={locked}
                          disabledReason={
                            editDisabledReason ??
                            (projectId !== undefined && definedBy !== "project"
                              ? gt`These servers apply to the whole environment. Select All projects to change them.`
                              : undefined)
                          }
                        >
                          <RemoveMcpServerButton
                            environmentId={environmentId}
                            name={name}
                            source={source}
                            disabled={
                              locked !== undefined ||
                              !canEdit ||
                              (projectId !== undefined && definedBy !== "project")
                            }
                          />
                        </EditControl>
                      ) : null}
                    </div>
                  }
                />
              );
            },
          )}
        </SettingsSection>
      ) : null}
      <Input
        type="search"
        aria-label={gt`Search MCP servers`}
        placeholder={gt`Search MCP servers`}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <SettingsSection
        id="mcp-servers"
        title={projectId === undefined ? gt`Environment MCP servers` : gt`Project MCP servers`}
        description={
          projectId === undefined ? (
            <T>Manage the servers CCode supplies to agents on this environment.</T>
          ) : (
            <T>
              Manage servers defined for this project. Environment servers are managed under All
              projects.
            </T>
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
        <McpServerRows
          environmentId={environmentId}
          projectId={projectId}
          configs={configs}
          filter={filter}
          canManage={canManage}
          canEdit={canEdit}
          editDisabledReason={editDisabledReason}
          lockedReason={lockedReason}
          onEdit={servers.edit}
          onPreview={canApply ? (name) => preview({ kind: "configured", name }) : undefined}
          signInNext={signInNext}
          onSignInNextHandled={() => setSignInNext(null)}
        />
      </SettingsSection>
      {canManage ? (
        <AgentMcpServerRows
          environmentId={environmentId}
          projectId={projectId}
          configs={configs}
          settings={settings}
          canSwitch={canWriteSettings && settings !== null && projectId === undefined}
          filter={filter}
          canAdd={canEdit}
          addLockedReason={addLockedReason}
          editDisabledReason={editDisabledReason}
          onImport={servers.importServer}
          onPreview={
            canApply
              ? (server, source) => preview({ kind: "native", name: server.name, source })
              : undefined
          }
        />
      ) : null}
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
      {migration.dialog}
    </SettingsPageContainer>
  );
}

function McpServerRows({
  environmentId,
  projectId,
  configs,
  filter,
  canManage,
  canEdit,
  editDisabledReason,
  lockedReason,
  onEdit,
  onPreview,
  signInNext,
  onSignInNextHandled,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly filter: string;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  /** Why an administrator's policy keeps this server as it is, if it does. */
  readonly lockedReason: (name: string) => string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  readonly onPreview: ((name: string) => void) | undefined;
  readonly signInNext: string | null;
  readonly onSignInNextHandled: () => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    useMessages(),
  );
  const notice =
    editDisabledReason === undefined ? null : (
      <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
        {editDisabledReason}
      </p>
    );
  if (query.data === null) {
    return (
      <>
        {notice}
        {query.error === null ? (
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
        ) : (
          <SettingsRow
            title={<T>Couldn't check your MCP servers</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )}
      </>
    );
  }
  const listed = query.data.servers.filter((server) =>
    `${server.name} ${server.summary}`.toLowerCase().includes(filter),
  );
  const gatewayOff = !query.data.enabled;
  const banner = gatewayOff ? (
    <McpGatewayOffRow
      environmentId={environmentId}
      impact={gatewayOffImpact(query.data.enabled, query.data.servers)}
    />
  ) : null;
  if (listed.length === 0) {
    return (
      <>
        {banner}
        {notice}
        <SettingsRow
          title={filter ? <T>No matching configured servers</T> : <T>No MCP servers</T>}
          description={
            filter ? undefined : canManage ? (
              <T>Add one here, or from the servers your agents use below.</T>
            ) : (
              <T>No MCP servers configured on this environment.</T>
            )
          }
        />
      </>
    );
  }

  const { groups, showGroupHeaders } = groupMcpServers(listed);
  const gridCols = canManage ? TOOLS_GRID_ACTIONS : TOOLS_GRID_READONLY;
  const hasTopBanner = gatewayOff || editDisabledReason !== undefined;

  return (
    <>
      {banner}
      {notice}
      <div className="@container/tools-table">
        <div className={gridCols}>
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
              !hasTopBanner && "rounded-t-xl",
              SUBGRID_ROW,
            )}
          >
            <span>
              <T context="table column heading for MCP server name">Server</T>
            </span>
            <span>
              <T context="table column heading for MCP server URL or command">Address or command</T>
            </span>
            <span />
            {canManage ? <span /> : null}
          </div>
          {groups.flatMap(({ group, servers }, groupIndex) => [
            ...(showGroupHeaders
              ? [
                  <h3
                    key={`group:${group}`}
                    className={cn(
                      "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                      groupIndex > 0 && "border-t border-border/50",
                    )}
                  >
                    <ServerGroupLabel group={group} />
                  </h3>,
                ]
              : []),
            ...servers.map((server, rowIndex) => (
              <McpGatewayServerRow
                key={`server:${server.name}`}
                environmentId={environmentId}
                projectId={projectId}
                server={server}
                config={configOf(configs, server.name)}
                canManage={canManage}
                canEdit={canEdit}
                isRefreshing={query.isPending}
                divided={rowIndex > 0 || (!showGroupHeaders && groupIndex > 0)}
                topRoundedOnNarrow={
                  !hasTopBanner && !showGroupHeaders && groupIndex === 0 && rowIndex === 0
                }
                lockedReason={lockedReason(server.name)}
                editDisabledReason={editDisabledReason}
                onEdit={onEdit}
                onPreview={onPreview}
                signInNext={signInNext === server.name}
                onSignInNextHandled={onSignInNextHandled}
                onRecheck={() => query.refresh()}
              />
            )),
          ])}
        </div>
      </div>
    </>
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

function ServerGroupLabel({ group }: { readonly group: McpServerGroup }) {
  switch (group) {
    case "signed-in":
      return <T context="MCP server group heading">Signed in</T>;
    case "needs-sign-in":
      return <T context="MCP server group heading">Needs sign-in</T>;
    case "other":
      return <T context="MCP server group heading">Other servers</T>;
  }
}

type McpServerRemovalSource =
  | "agent"
  | {
      readonly transport: McpServerConfig["transport"] | undefined;
      readonly projectId?: ProjectId;
      readonly projectLabel?: string;
    };

function useRemoveMcpServerDialog({
  environmentId,
  name,
  source,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source: McpServerRemovalSource;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.mcpServerSave, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const remove = async () => {
    setRemoving("busy");
    const result =
      source === "agent"
        ? await updateSettings({
            environmentId,
            input: { patch: { setAgentMcpServerOff: { name, off: true } } },
          })
        : await save({
            environmentId,
            input: {
              name,
              config: null,
              ...(source.projectId === undefined ? {} : { projectId: source.projectId }),
            },
          });
    setRemoving(null);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: name }}` },
    );
  };

  const dialog = (
    <AlertDialog
      open={removing !== null}
      onOpenChange={(open) => {
        if (!open && removing !== "busy") setRemoving(null);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${{ server: name }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {source !== "agent" && source.projectLabel ? (
              <span className="block break-all">{source.projectLabel}</span>
            ) : null}
            {source === "agent" ? (
              <T>
                Agents in CCode will stop loading this server. The original config stays in place.
                You can turn it back on under Native configurations.
              </T>
            ) : source.transport?.type === "http" ? (
              <T>CCode signs out unless another configuration uses this sign-in.</T>
            ) : (
              <T>Agents stop getting it from CCode.</T>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={removing === "busy"}
            render={<Button variant="outline" disabled={removing === "busy"} />}
          >
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={removing === "busy"}
            onClick={() => void remove()}
          >
            {removing === "busy" && <Spinner size="sm" />}
            <T>Remove</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return { open: () => setRemoving("confirm"), dialog };
}

function RemoveMcpServerButton({
  environmentId,
  name,
  source,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source: McpServerRemovalSource;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const removal = useRemoveMcpServerDialog({ environmentId, name, source });
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        aria-label={gt`Remove ${{ server: name }} from CCode`}
        onClick={removal.open}
      >
        <Trash2Icon aria-hidden />
        <T>Remove</T>
      </Button>
      {removal.dialog}
    </>
  );
}

function McpGatewayServerRow({
  environmentId,
  projectId,
  server,
  config,
  canManage,
  canEdit,
  isRefreshing,
  divided,
  topRoundedOnNarrow,
  lockedReason,
  editDisabledReason,
  onEdit,
  onPreview,
  signInNext,
  onSignInNextHandled,
  onRecheck,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  /** Changing the server also needs settings:write, and the environment selected. */
  readonly canEdit: boolean;
  readonly isRefreshing: boolean;
  readonly divided: boolean;
  readonly topRoundedOnNarrow: boolean;
  /** Why this server cannot be edited. */
  readonly lockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  readonly onPreview: ((name: string) => void) | undefined;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: () => void;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.mcpServerSave, {
    reportFailure: false,
  });
  const [signingOut, setSigningOut] = useState(false);
  const removal = useRemoveMcpServerDialog({
    environmentId,
    name: server.name,
    source: {
      transport: config?.transport,
      ...(projectId === undefined ? {} : { projectId }),
    },
  });
  const input = { server: server.name, ...(projectId === undefined ? {} : { projectId }) };
  const { begin, dialog } = useMcpSignInDialog({
    server: server.name,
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
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: server.name }}` },
    );
  };
  const toggle = async (enabled: boolean) => {
    if (config === undefined) return;
    const next = { ...config, enabled };
    const result = await save({
      environmentId,
      input: { name: server.name, config: next, ...(projectId === undefined ? {} : { projectId }) },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
    }
  };

  const group = classifyMcpServerGroup(server);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

  const note = mcpServerNote(server, config);
  const turnedOff = server.unavailable === "turned-off";

  const signInControl =
    server.signIn === "signed-in" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={signingOut}
        aria-busy={signingOut}
        aria-label={gt`Sign out of ${{ server: server.name }}`}
        onClick={() => void leave()}
      >
        {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
      </Button>
    ) : group === "needs-sign-in" ? (
      <Button
        variant={offersSignIn ? "default" : "outline"}
        size="sm"
        disabled={!offersSignIn}
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : note?.kind === "unreachable" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={isRefreshing}
        aria-busy={isRefreshing}
        aria-label={gt`Check ${{ server: server.name }} again`}
        onClick={onRecheck}
      >
        {isRefreshing ? <T>Checking…</T> : <T>Check again</T>}
      </Button>
    ) : null;

  const actions = !canManage ? null : (
    <div className="flex items-center justify-end gap-1.5">
      {signInControl}
      {config === undefined ? (
        <span aria-hidden className="inline-block size-8 shrink-0 sm:size-7" />
      ) : (
        <Menu>
          <EditControl lockedReason={lockedReason} disabledReason={editDisabledReason}>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={!canEdit}
                  aria-label={gt`More for ${{ server: server.name }}`}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
          </EditControl>
          <MenuPopup align="end">
            <MenuItem onClick={() => onEdit(server.name, config)}>
              <T>Edit</T>
            </MenuItem>
            <MenuItem onClick={() => void toggle(!config.enabled)}>
              {config.enabled ? <T>Disable server</T> : <T>Enable server</T>}
            </MenuItem>
            {onPreview !== undefined &&
            !server.gatewayManaged &&
            config.transport.type === "http" &&
            mcpGatewayMigrationOrigin(config.transport.url) !== undefined ? (
              <MenuItem onClick={() => onPreview(server.name)}>
                <T>Preview gateway migration</T>
              </MenuItem>
            ) : null}
            <MenuItem variant="destructive" onClick={removal.open}>
              <T>Remove</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </div>
  );

  return (
    <>
      <div
        className={cn(
          "grid min-h-10.5 items-center gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
          canManage ? "grid-cols-[minmax(0,1fr)_auto] gap-x-3" : "grid-cols-1",
          SUBGRID_ROW,
          divided && "border-t border-border/50",
          topRoundedOnNarrow && "@max-[42rem]/tools-table:rounded-t-xl",
        )}
      >
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <McpServerTitle
              name={server.name}
              icon={server.icon}
              command={config?.transport.type === "stdio"}
              dimmed={turnedOff}
            />
            {lockedReason === undefined ? null : (
              <SharedTooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    role="img"
                    aria-label={lockedReason}
                    className="inline-flex shrink-0 cursor-default items-center rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
                label={lockedReason}
              >
                <BuildingIcon aria-hidden className="size-3.5" />
              </SharedTooltipTrigger>
            )}
            {note === null ? null : (
              <span className="inline-flex shrink-0 @min-[42rem]/tools-table:hidden">
                <McpServerNoteBadge note={note} project={projectId !== undefined} />
              </span>
            )}
          </div>
          {server.gatewayManaged ? (
            <span className="pl-6 text-xs text-muted-foreground">
              {server.unavailable === "labs-off" ? <T>Gateway paused</T> : <T>Gateway managed</T>}
            </span>
          ) : null}
        </div>

        <div
          className={cn(
            "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
            note === null && "@min-[42rem]/tools-table:col-span-2",
          )}
        >
          <ServerAddressText summary={server.summary} />
        </div>

        {note === null ? null : (
          <div className="hidden min-w-0 @min-[42rem]/tools-table:block">
            <McpServerNoteBadge note={note} project={projectId !== undefined} />
          </div>
        )}

        {canManage ? (
          <div className="col-start-2 row-span-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
            {actions}
          </div>
        ) : null}
      </div>
      {dialog}
    </>
  );
}

const NOTE_DOT_CLASSNAME: Readonly<Record<McpServerNoteTone, string>> = {
  ready: "bg-muted-foreground/45",
  muted: "bg-muted-foreground/30",
  warning: "bg-warning",
  error: "bg-destructive",
};

function McpServerNoteBadge({
  note,
  project,
}: {
  readonly note: McpServerNote;
  /** One of a project's own servers, which only that project's agents get. */
  readonly project: boolean;
}) {
  const gt = useGT();
  const { label, detail } = mcpServerNoteCopy(note, project, gt);

  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={detail}
    >
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", NOTE_DOT_CLASSNAME[note.tone])}
      />
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

function mcpServerNoteCopy(
  note: McpServerNote,
  project: boolean,
  gt: ReturnType<typeof useGT>,
): {
  readonly label: string;
  readonly detail: string;
} {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings. CCode still holds its sign-in.`,
      };
    case "signed-in-local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine. CCode still holds its sign-in.`,
      };
    case "signed-in-insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; CCode won't send it a sign-in. CCode still holds its sign-in.`,
      };
    case "unreachable":
      return {
        label: gt({ context: "MCP server did not answer" })`Unreachable`,
        detail: gt`Couldn't reach it to check for a sign-in.`,
      };
    case "headers":
      return {
        label: gt({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        detail: project
          ? gt`Uses the headers set here. Every agent in this project gets it.`
          : gt`Uses the headers set here. Every agent gets it.`,
      };
    case "no-sign-in":
      return {
        label: gt({ context: "MCP server needs no OAuth sign-in" })`No sign-in`,
        detail: project
          ? gt`Needs no sign-in. Every agent in this project gets it.`
          : gt`Needs no sign-in. Every agent gets it.`,
      };
    case "local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine; agents start it themselves.`,
      };
    case "insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; CCode won't send it a sign-in.`,
      };
    case "turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings.`,
      };
  }
}

function ServerAddressText({ summary }: { readonly summary: string }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block truncate font-mono text-xs leading-5 text-muted-foreground" />}
      label={summary}
      align="start"
      variant="code"
    >
      {summary}
    </SharedTooltipTrigger>
  );
}

/** Wraps an unavailable edit control so hover and keyboard focus still explain why it is off. */
function EditControl({
  lockedReason,
  disabledReason,
  children,
}: {
  readonly lockedReason: string | undefined;
  readonly disabledReason: string | undefined;
  readonly children: ReactNode;
}) {
  if (lockedReason !== undefined) {
    return <ManagedControl reason={lockedReason}>{children}</ManagedControl>;
  }
  if (disabledReason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={disabledReason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={disabledReason}
    >
      <span inert className="inline-flex">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

function AgentMcpServerRows({
  environmentId,
  projectId,
  configs,
  settings,
  canSwitch,
  filter: search,
  canAdd,
  addLockedReason,
  editDisabledReason,
  onImport,
  onPreview,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly filter: string;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly settings: ServerSettings | null;
  readonly canSwitch: boolean;
  readonly canAdd: boolean;
  readonly addLockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onPreview: ((server: AgentMcpServer, source: AgentMcpServerSource) => void) | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    useMessages(),
  );
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const serversOff = settings?.disabledAgentMcpServers ?? [];
  const isOff = (name: string) => settings !== null && isAgentMcpServerOff(settings, name);
  // The dimmed row and "Turn on" carry the off state; status text would widen the action column.
  const turnedOff = (name: string) => (
    <EditControl lockedReason={undefined} disabledReason={editDisabledReason}>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Turn ${{ server: name }} back on for agents in CCode`}
        disabled={!canSwitch}
        onClick={() => {
          if (perServerUpdates) {
            void updateSettings({
              environmentId,
              input: { patch: { setAgentMcpServerOff: { name, off: false } } },
            });
            return;
          }
          void writeAgentMcpServerOff(
            environmentId,
            serversOff,
            { server: name, off: false },
            (disabledAgentMcpServers) =>
              updateSettings({ environmentId, input: { patch: { disabledAgentMcpServers } } }),
          );
        }}
      >
        <T context="lets agents load an MCP server again">Turn on</T>
      </Button>
    </EditControl>
  );
  const section = (children: ReactNode, filter?: ReactNode) => (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`Native configurations`}
      description={
        <T>
          Entries from provider configs on this environment. Providers keep control of these entries
          and their sign-ins.
        </T>
      }
      headerAction={filter}
    >
      {children}
    </SettingsSection>
  );
  if (query.data === null) {
    return section(
      query.error === null ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Reading your agents' configs…</T>
            </span>
          }
          role="status"
          aria-live="polite"
          aria-busy="true"
        />
      ) : (
        <SettingsRow
          title={<T>Couldn't read your agents' configs</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      ),
    );
  }
  const names = new Set(Object.keys(configs));
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      query.data.servers
        .flatMap((server) => server.sources)
        .map((source) => [source.driver, source]),
    ).values(),
  ];
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : "all";
  const servers = sortAgentMcpServers(
    query.data.servers.filter(
      (server) =>
        (shown === "all" || server.sources.some((source) => source.driver === shown)) &&
        `${server.name} ${server.sources.map((source) => source.agent).join(" ")}`
          .toLowerCase()
          .includes(search),
    ),
    configs,
  );
  // A disabled server may come from a file CCode doesn't read, such as a plugin's.
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted =
    projectId === undefined && shown === "all"
      ? serversOff.filter(
          (name) => isOff(name) && !found.has(name) && name.toLowerCase().includes(search),
        )
      : [];
  const filter =
    agents.length < 2 ? undefined : (
      <Select
        value={shown}
        onValueChange={(value) => {
          if (value !== null) setAgentFilter(value);
        }}
      >
        <SelectTrigger aria-label={gt`Show servers from`} className="min-w-40" size="sm">
          <SelectValue>
            {shown === "all" ? (
              <T>All agents</T>
            ) : (
              <AgentOption source={agents.find((source) => source.driver === shown)} />
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="all">
            <T>All agents</T>
          </SelectItem>
          {agents.map((source) => (
            <SelectItem key={source.driver} value={source.driver}>
              <AgentOption source={source} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );

  if (servers.length === 0 && unlisted.length === 0) {
    return section(
      <SettingsRow
        title={
          search || shown !== "all" ? (
            <T>No matching native servers</T>
          ) : (
            <T>No native MCP servers found in this scope</T>
          )
        }
      />,
      filter,
    );
  }

  return section(
    <div className="@container/tools-table">
      <div className={AGENT_GRID}>
        <div
          aria-hidden
          className={cn(
            "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 first:rounded-t-xl @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
            SUBGRID_ROW,
          )}
        >
          <span>
            <T context="table column heading for MCP server name">Server</T>
          </span>
          <span>
            <T context="table column heading for MCP server URL or command">Address or command</T>
          </span>
          <span>
            <T context="table column heading for which agents configure an MCP server">From</T>
          </span>
          <span />
        </div>
        {servers.map((server, index) => {
          const added = isAgentMcpServerInT3(server, configs);
          const unsupported = server.transport === undefined;
          const off = isOff(server.name);
          const quiet = unsupported || off;
          const eligible =
            server.transport?.type === "http" &&
            mcpGatewayMigrationOrigin(server.transport.url) !== undefined;
          const source = server.sources.find(
            (source) => shown === "all" || source.driver === shown,
          )!;
          const compactSources = formatAgentSourcesCompact(server.sources);
          const detailSources = formatAgentSourcesDetail(server.sources);
          const summary =
            server.transport === undefined
              ? undefined
              : mcpServerTransportSummary(server.transport);
          return (
            <div
              key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
              className={cn(
                "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                SUBGRID_ROW,
                index > 0 ? "border-t border-border/50" : "@max-[42rem]/tools-table:rounded-t-xl",
              )}
            >
              <div className="min-w-0">
                <McpServerTitle
                  name={server.name}
                  icon={server.icon}
                  command={server.transport?.type === "stdio"}
                  dimmed={quiet}
                />
                <span className="pl-6 text-xs text-muted-foreground">
                  {source.disabled ? (
                    <T>Disabled in native config</T>
                  ) : (
                    <T>Enabled in native config</T>
                  )}
                </span>
              </div>

              <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                {summary !== undefined ? (
                  <ServerAddressText summary={summary} />
                ) : server.unsupported === "sse" ? (
                  <span className="block truncate text-xs leading-5 text-muted-foreground">
                    <T>SSE transport</T>
                  </span>
                ) : null}
              </div>

              <div className="col-start-1 row-start-3 min-w-0 @min-[42rem]/tools-table:col-start-3 @min-[42rem]/tools-table:row-start-1">
                <SharedTooltipTrigger
                  render={
                    <span
                      tabIndex={0}
                      className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                  label={detailSources}
                  className="whitespace-pre-line"
                >
                  <AgentIcons sources={server.sources} dimmed={quiet} />
                  <span className="truncate">{compactSources}</span>
                </SharedTooltipTrigger>
              </div>

              <div className="col-start-2 row-span-3 row-start-1 flex flex-wrap items-center justify-end gap-2 @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                {off &&
                  (projectId === undefined ? (
                    turnedOff(server.name)
                  ) : (
                    <McpServerNoteBadge note={{ kind: "turned-off", tone: "muted" }} project />
                  ))}
                {eligible && onPreview !== undefined ? (
                  <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canAdd}
                      aria-label={gt`Preview gateway migration for ${{ server: server.name }}`}
                      onClick={() => onPreview(server, source)}
                    >
                      <T>Preview migration</T>
                    </Button>
                  </EditControl>
                ) : null}
                {unsupported ? (
                  <span className="text-xs text-muted-foreground">
                    {server.unsupported === "sse" ? (
                      <T>SSE is unsupported</T>
                    ) : server.unsupported === "credential-address" ? (
                      <T>Address contains credentials or parameters</T>
                    ) : (
                      <T>Unsupported transport</T>
                    )}
                  </span>
                ) : (
                  <div className="flex items-center gap-2">
                    {!eligible ? (
                      <span className="text-xs text-muted-foreground">
                        {server.transport?.type === "stdio" ? (
                          <T>Runs directly</T>
                        ) : (
                          <T>Gateway address unsupported</T>
                        )}
                      </span>
                    ) : null}
                    {added ? (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                        <T>In CCode</T>
                      </span>
                    ) : (
                      <EditControl
                        lockedReason={addLockedReason}
                        disabledReason={editDisabledReason}
                      >
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={gt`Add ${{ server: server.name }} directly to CCode`}
                          disabled={!canAdd}
                          onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
                        >
                          <T>Add directly</T>
                        </Button>
                      </EditControl>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {unlisted.map((name, index) => (
          <div
            key={`off:${name}`}
            className={cn(
              "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 last:rounded-b-xl @min-[42rem]/tools-table:py-1.5",
              SUBGRID_ROW,
              servers.length + index > 0
                ? "border-t border-border/50"
                : "@max-[42rem]/tools-table:rounded-t-xl",
            )}
          >
            <div className="min-w-0">
              <McpServerTitle name={name} icon={undefined} command={false} dimmed />
            </div>
            <div className="col-start-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4">
              {turnedOff(name)}
            </div>
          </div>
        ))}
      </div>
    </div>,
    filter,
  );
}

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
function McpServerTitle({
  name,
  icon,
  command,
  dimmed = false,
}: {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
  readonly dimmed?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <McpServerIcon
        icon={icon}
        command={command}
        className={cn("size-4", dimmed && "opacity-55")}
      />
      <SharedTooltipTrigger
        render={
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-5 font-medium",
              dimmed ? "text-muted-foreground" : "text-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
    </span>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({
  sources,
  dimmed = false,
}: {
  readonly sources: ReadonlyArray<AgentMcpServerSource>;
  readonly dimmed?: boolean;
}) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center gap-1", dimmed && "opacity-60")}
    >
      {agents.map((source) => (
        <ProviderInstanceIcon
          key={source.driver}
          driverKind={source.driver}
          displayName={source.agent}
          badgeContent="none"
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

/** An agent with its logo, as the filter lists it. */
function AgentOption({ source }: { readonly source: AgentMcpServerSource | undefined }) {
  if (source === undefined) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <ProviderInstanceIcon
        driverKind={source.driver}
        displayName={source.agent}
        badgeContent="none"
        iconClassName="size-3.5"
      />
      {source.agent}
    </span>
  );
}
