import {
  mcpGatewayMigrationOrigin,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type ListedAgentMcpServerSource,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { T, useGT, useMessages, part, plural } from "gt-react";
import { BuildingIcon, ChevronRightIcon, EllipsisIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError } from "../../state/query";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  canTurnOffNative,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  isAgentMcpServerInT3,
  mcpEntryState,
  mcpServerAddress,
  mcpServerNote,
  mcpServerNoteCopy,
  mcpServerStartup,
  mcpSignInTargets,
  nativeSourceOn,
  offersMcpSignIn,
  removeMcpServerCopy,
  reportedFrom,
  sameServerSettings,
  type McpServerEntry,
  type McpServerFailure,
  type McpSignInTarget,
  type SavedMcpServer,
} from "@t3tools/client-runtime/tools-settings";

/** What the page lets this connection change, and why not when it can't. */
export interface McpServerControls {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly settings: ServerSettings | null;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly addLockedReason: string | undefined;
  /** Why an administrator's policy keeps a setting as it is, if it does. */
  readonly lockedReason: (path: string) => string | undefined;
  readonly projectLabel: (projectId: ProjectId) => string;
  readonly projectRoot: (projectId: ProjectId) => string | undefined;
  readonly checking: boolean;
  readonly onRecheck: () => void;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  readonly onImport: (server: AgentMcpServer) => void;
  readonly perDriverUpdates: boolean;
  readonly onSwitchNative: (name: string, off: boolean, driver?: ProviderDriverKind) => void;
  readonly onPreviewSaved: ((name: string) => void) | undefined;
  readonly onPreviewNative:
    | ((server: AgentMcpServer, source: AgentMcpServerSource) => void)
    | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onSignIn: (target: McpSignInTarget) => void;
}

function SignInButton({
  target,
  label,
  controls,
}: {
  readonly target: McpSignInTarget;
  readonly label: string;
  readonly controls: McpServerControls;
}) {
  const server = target.kind === "ccode" ? target.copy.name : target.failure.name;
  return (
    <Button
      size="sm"
      aria-label={`${label} · ${server}`}
      aria-haspopup="dialog"
      onClick={() => controls.onSignIn(target)}
    >
      {label}
    </Button>
  );
}

function useSetSavedEnabled({ environmentId, projectId }: McpServerControls) {
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.mcpServerSave, { reportFailure: false });
  return async (copy: SavedMcpServer, enabled: boolean) => {
    const result = await save({
      environmentId,
      input: {
        name: copy.name,
        config: { ...copy.config, enabled },
        ...(projectId === undefined ? {} : { projectId }),
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
    }
  };
}

const savedPath = (copy: SavedMcpServer, scope: ProjectId | undefined) => {
  const project = copy.project ?? scope;
  return project === undefined
    ? `mcpServers.${copy.name}`
    : `projectSettingsOverrides.${project}.mcpServers.${copy.name}`;
};

/** Why the switch for agents' own servers is unavailable; it covers the whole environment. */
const nativeSwitchReason = (controls: McpServerControls, gt: ReturnType<typeof useGT>) =>
  controls.editDisabledReason ??
  (controls.projectId !== undefined
    ? gt`These servers apply to the whole environment. Select All projects to change them.`
    : undefined);

export function McpServerRow({
  entry,
  controls,
}: {
  readonly entry: McpServerEntry;
  readonly controls: McpServerControls;
}) {
  const [open, setOpen] = useState(false);
  const { settings } = controls;
  const state = mcpEntryState(entry, settings);
  const address = entry.transport === undefined ? undefined : mcpServerAddress(entry.transport);
  // A copy CCode found no address for is told from its namesakes by its account.
  const told = address ?? [...new Set(entry.failures.map(({ provider }) => provider))].join(", ");
  const checking =
    controls.checking &&
    state.kind === "on" &&
    entry.saved.some(
      ({ config, status }) =>
        config.enabled && config.transport.type === "http" && status === undefined,
    );
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="@container/mcp-row">
      <div className="flex min-h-12 flex-wrap items-center gap-x-3 pr-3 sm:pr-4 @min-[34rem]/mcp-row:flex-nowrap">
        <CollapsibleTrigger className="flex min-w-0 flex-1 basis-full items-center gap-2 self-stretch rounded-md py-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:pl-4 @min-[34rem]/mcp-row:basis-0">
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <McpServerIcon
            icon={entry.icon}
            command={entry.transport?.type === "stdio"}
            className={cn("size-4", state.kind === "off" && "opacity-55")}
          />
          <span className="flex min-w-0 flex-1 flex-col @min-[34rem]/mcp-row:flex-row @min-[34rem]/mcp-row:items-center @min-[34rem]/mcp-row:gap-3">
            <span className="min-w-0 @min-[34rem]/mcp-row:flex-1">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    "min-w-0 text-sm font-medium",
                    open ? "wrap-anywhere" : "truncate",
                    state.kind === "off" && "text-muted-foreground",
                  )}
                >
                  {entry.name}
                </span>
                <AgentIcons entry={entry} settings={settings} />
              </span>
              {entry.sharesName && told !== "" ? (
                <span
                  className={cn(
                    "block truncate text-xs text-muted-foreground",
                    address !== undefined && "font-mono",
                  )}
                >
                  {told}
                </span>
              ) : null}
            </span>
            <EntryState state={checking ? { kind: "checking" } : state} />
          </span>
        </CollapsibleTrigger>
        <div className="flex shrink-0 justify-end pb-2 pl-15 empty:hidden sm:pl-16 @min-[34rem]/mcp-row:min-w-40 @min-[34rem]/mcp-row:pb-0 @min-[34rem]/mcp-row:pl-0 @min-[34rem]/mcp-row:empty:flex">
          <RowAction entry={entry} controls={controls} onOpen={() => setOpen(true)} />
        </div>
      </div>
      <CollapsiblePanel>
        <McpServerDetails entry={entry} address={address} controls={controls} />
      </CollapsiblePanel>
    </Collapsible>
  );
}

const STATE_DOT: Readonly<Record<EntryStateKind, string>> = {
  "needs-sign-in": "bg-warning",
  failed: "bg-destructive",
  unreachable: "bg-destructive",
  insecure: "bg-warning",
  on: "bg-success",
  "partly-on": "bg-success",
  off: "bg-muted-foreground/40",
  checking: "bg-muted-foreground/40",
};

type DisplayState = ReturnType<typeof mcpEntryState> | { readonly kind: "checking" };
type EntryStateKind = DisplayState["kind"];

function EntryState({ state }: { readonly state: DisplayState }) {
  const label = entryStateLabel(state, useGT());
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground @min-[34rem]/mcp-row:w-44 @min-[34rem]/mcp-row:shrink-0">
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[state.kind])} />
      <span className="truncate">{label}</span>
    </span>
  );
}

function entryStateLabel(state: DisplayState, gt: ReturnType<typeof useGT>): string {
  switch (state.kind) {
    case "needs-sign-in": {
      const count = state.projects;
      return count > 1
        ? gt`${plural({ count }, { one: part`Needs sign-in in ${{ count }} project`, other: part`Needs sign-in in ${{ count }} projects` })}`
        : gt({ context: "MCP server status" })`Needs sign-in`;
    }
    case "failed":
      return gt({ context: "MCP server status" })`Failed to start`;
    case "unreachable":
      return gt({ context: "MCP server did not answer" })`Unreachable`;
    case "insecure":
      return gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`;
    case "checking":
      return gt({ context: "MCP server status" })`Checking…`;
    case "on":
      return gt({ context: "MCP server status" })`On`;
    case "partly-on":
      return gt`On for ${{ agents: state.agents.join(", ") }}`;
    case "off":
      return gt({ context: "MCP server status" })`Off`;
  }
}

/** The one thing a closed row offers: what the server needs now, or the way back on. */
function RowAction({
  entry,
  controls,
  onOpen,
}: {
  readonly entry: McpServerEntry;
  readonly controls: McpServerControls;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const setSavedEnabled = useSetSavedEnabled(controls);
  if (!controls.canManage) return null;
  const { settings } = controls;
  const targets = mcpSignInTargets(entry);
  // More than one copy or account: the button says which one it acts on.
  const several =
    new Set([
      ...entry.saved.map(() => "CCode"),
      ...entry.native.flatMap(({ sources }) => sources.map(({ agent }) => agent)),
      ...entry.failures.flatMap((failure) =>
        failure.definedBy === "agent" ? [failure.provider] : [],
      ),
    ]).size > 1 || entry.saved.length > 1;
  const [target] = targets;
  if (target !== undefined) {
    if (targets.length > 1) {
      return (
        <Button size="sm" aria-label={`${gt`Choose sign-in`} · ${entry.name}`} onClick={onOpen}>
          <T>Choose sign-in</T>
        </Button>
      );
    }
    const who = target.kind === "ccode" ? "CCode" : target.failure.provider;
    return (
      <SignInButton
        target={target}
        label={several ? gt`Sign in for ${{ agent: who }}` : gt`Sign in`}
        controls={controls}
      />
    );
  }
  const state = mcpEntryState(entry, settings);
  if (state.kind === "unreachable") {
    return (
      <Button
        variant="outline"
        size="sm"
        disabled={controls.checking}
        aria-busy={controls.checking}
        aria-label={gt`Check ${{ server: entry.name }} again`}
        onClick={controls.onRecheck}
      >
        {controls.checking ? <T>Checking…</T> : <T>Check again</T>}
      </Button>
    );
  }
  if (state.kind !== "off") return null;
  if (settings !== null && isAgentMcpServerOff(settings, entry.name)) {
    const agents = entry.switchable;
    const sources = new Set(
      entry.native.flatMap((server) => server.sources.map(({ agent }) => agent)),
    );
    return (
      <NativeSwitch
        entry={entry}
        controls={controls}
        variant="outline"
        label={
          agents.length > 0 &&
          (entry.saved.length > 0 ||
            agents.length < sources.size ||
            agents.some((agent) => !sources.has(agent)))
            ? gt`Turn on for ${{ agents: agents.join(", ") }}`
            : gt`Turn on`
        }
      />
    );
  }
  const [copy] = entry.saved;
  if (copy === undefined || entry.saved.length > 1 || copy.project !== undefined) return null;
  return (
    <EditControl
      lockedReason={controls.lockedReason(savedPath(copy, controls.projectId))}
      disabledReason={controls.editDisabledReason}
    >
      <Button
        variant="outline"
        size="sm"
        disabled={!controls.canEdit}
        aria-label={gt`Turn on ${{ server: copy.name }} in CCode`}
        onClick={() => void setSavedEnabled(copy, true)}
      >
        {several ? <T>Turn on in CCode</T> : <T>Turn on</T>}
      </Button>
    </EditControl>
  );
}

function NativeSwitch({
  entry,
  controls,
  variant,
  label,
}: {
  readonly entry: McpServerEntry;
  readonly controls: McpServerControls;
  readonly variant: "outline" | "ghost";
  readonly label: string;
}) {
  const gt = useGT();
  const off = controls.settings !== null && isAgentMcpServerOff(controls.settings, entry.name);
  const reason = nativeSwitchReason(controls, gt);
  const locked = controls.lockedReason("disabledAgentMcpServers");
  return (
    <EditControl lockedReason={locked} disabledReason={reason}>
      <Button
        variant={variant}
        size="sm"
        disabled={!controls.canEdit || reason !== undefined || locked !== undefined}
        aria-label={`${label} · ${entry.name}`}
        onClick={() => controls.onSwitchNative(entry.name, !off)}
      >
        {label}
      </Button>
    </EditControl>
  );
}

function DetailLine({
  title,
  detail,
  children,
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <li className="flex min-h-9 items-center gap-3 text-xs">
      <div className="flex min-w-0 flex-1 flex-col @min-[34rem]/mcp-row:flex-row @min-[34rem]/mcp-row:gap-3">
        <span className="min-w-0 wrap-break-word text-foreground @min-[34rem]/mcp-row:w-48 @min-[34rem]/mcp-row:shrink-0">
          {title}
        </span>
        {detail ? (
          <span className="min-w-0 wrap-break-word text-muted-foreground">{detail}</span>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-1">{children}</div> : null}
    </li>
  );
}

/** A copy's less-used actions. A reason they are unavailable heads the menu. */
function LineMenu({
  server,
  reason,
  children,
}: {
  readonly server: string;
  readonly reason?: string | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label={gt`More for ${{ server }}`} />}
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-80">
        <MenuGroup>
          {reason === undefined ? null : <MenuGroupLabel>{reason}</MenuGroupLabel>}
          {children}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/** Whether a failure in every project is about this copy, which the agent loads everywhere. */
const loadsShared = (server: AgentMcpServer, failure: McpServerFailure) =>
  server.sources.some(
    (source) =>
      reportedFrom(source, failure) && source.project === undefined && source.disabled !== true,
  );

function McpServerDetails({
  entry,
  address,
  controls,
}: {
  readonly entry: McpServerEntry;
  readonly address: string | undefined;
  readonly controls: McpServerControls;
}) {
  const targets = mcpSignInTargets(entry);
  // One line per agent and account, so each says its own state.
  const copies = entry.native.flatMap(splitByAccount);
  const agents = entry.switchable;
  const titles = copies.map((server) => formatAgentSourcesCompact(server.sources));
  const [settingsOf] = [...copies, ...entry.saved.map(({ config }) => config)].flatMap(
    ({ transport }) => transport ?? [],
  );
  const differs = (transport: McpServerTransport | undefined) =>
    transport !== undefined &&
    settingsOf !== undefined &&
    !sameServerSettings(transport, settingsOf);
  const switches = (server: AgentMcpServer) =>
    server.sources.some(
      ({ agent, driver, disabled }) =>
        disabled !== true && canTurnOffNative(driver, server.name) && agents.includes(agent),
    );
  const copySwitches = copies.some(switches);
  // A lone agent failure is told on the line of the copy it is about.
  const told = (failure: McpServerFailure) =>
    failure.definedBy === "agent" &&
    failure.projectId === null &&
    copies.some((server) => loadsShared(server, failure));
  return (
    <div className="space-y-2 pr-3 pb-3 pl-9 sm:pr-4 sm:pl-10">
      {address === undefined ? null : (
        <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{address}</p>
      )}
      <ServerStartup entry={entry} controls={controls} />
      <ul className="space-y-1">
        {entry.failures
          .filter((failure) => !told(failure))
          .map((failure) => (
            <FailureLine
              key={JSON.stringify([failure.instanceId, failure.definedBy, failure.projectId])}
              failure={failure}
              target={
                targets.length > 1
                  ? targets.find((target) => target.kind === "agent" && target.failure === failure)
                  : undefined
              }
              nativeSwitch={
                !copySwitches && failure.definedBy === "agent" && agents.includes(failure.provider)
                  ? { entry, agents }
                  : undefined
              }
              controls={controls}
            />
          ))}
        {entry.saved.map((copy) => (
          <SavedLine
            key={JSON.stringify([copy.project, copy.name])}
            entry={entry}
            copy={copy}
            differs={differs(copy.config.transport)}
            target={
              targets.length > 1
                ? targets.find((target) => target.kind === "ccode" && target.copy === copy)
                : undefined
            }
            controls={controls}
          />
        ))}
        {copies.map((server, index) => (
          <NativeLine
            key={JSON.stringify(
              server.sources.map(({ agent, file, project }) => [agent, file, project]),
            )}
            entry={entry}
            server={server}
            failures={entry.failures.filter(
              (failure) => told(failure) && loadsShared(server, failure),
            )}
            title={
              titles.filter((title) => title === titles[index]).length > 1
                ? `${titles[index]} · ${server.sources[0]?.file}`
                : titles[index]!
            }
            differs={differs(server.transport)}
            target={
              targets.length > 1
                ? targets.find(
                    (target) =>
                      target.kind === "agent" &&
                      told(target.failure) &&
                      loadsShared(server, target.failure),
                  )
                : undefined
            }
            nativeSwitch={switches(server) ? { entry, agents } : undefined}
            controls={controls}
          />
        ))}
      </ul>
    </div>
  );
}

/** Claude starts a command server on first use unless the user asks for it in every session. */
function ServerStartup({
  entry,
  controls,
}: {
  readonly entry: McpServerEntry;
  readonly controls: McpServerControls;
}) {
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const policy = useManagedPolicy(controls.environmentId);
  if (!controls.canManage || controls.projectId !== undefined) return null;
  const copy = entry.saved.find(({ project }) => project === undefined);
  const native = entry.native.find(
    (server) =>
      server.name === entry.name &&
      !isAgentMcpServerInT3(
        server,
        Object.fromEntries(entry.saved.map(({ name, config }) => [name, config])),
      ),
  );
  const name = copy?.name ?? entry.name;
  const server = copy?.config ?? native;
  const startup = mcpServerStartup(controls.settings, policy, name, server);
  if (!startup) return null;
  const locked =
    copy === undefined ? false : controls.lockedReason(savedPath(copy, undefined)) !== undefined;
  return (
    <label className="flex w-fit items-center gap-2 text-xs text-muted-foreground">
      <Switch
        size="sm"
        disabled={!controls.canEdit || locked || startup.disabled}
        checked={startup.value}
        onCheckedChange={(eager) =>
          void update({
            environmentId: controls.environmentId,
            input: { patch: { setMcpServerEager: { name, eager } } },
          })
        }
      />
      <T>Start with every Claude session</T>
    </label>
  );
}

/** One account's copies, apart from those its own config turns off. */
function splitByAccount(server: AgentMcpServer): ReadonlyArray<AgentMcpServer> {
  const groups = new Map<string, Array<ListedAgentMcpServerSource>>();
  for (const source of server.sources) {
    const key = JSON.stringify([source.agent, source.file, source.disabled === true]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [source]);
    else group.push(source);
  }
  return [...groups.values()].map((sources) => ({ ...server, sources }));
}

/** The switch for agents' own copies goes by name, so it names every agent it covers. */
interface NativeSwitchScope {
  readonly entry: McpServerEntry;
  readonly agents: ReadonlyArray<string>;
}

function useNativeSwitchLabel(controls: McpServerControls) {
  const gt = useGT();
  return ({ entry, agents }: NativeSwitchScope) => {
    const names = agents.join(", ");
    const off = controls.settings !== null && isAgentMcpServerOff(controls.settings, entry.name);
    if (off) return agents.length > 1 ? gt`Turn on for ${{ agents: names }}` : gt`Turn on`;
    return agents.length > 1 ? gt`Turn off for ${{ agents: names }}` : gt`Turn off`;
  };
}

/** The way back on, where the closed row doesn't already offer it. */
function NativeTurnOn({
  scope,
  controls,
}: {
  readonly scope: NativeSwitchScope | undefined;
  readonly controls: McpServerControls;
}) {
  const label = useNativeSwitchLabel(controls);
  const { settings, canManage } = controls;
  if (
    scope === undefined ||
    !canManage ||
    settings === null ||
    !isAgentMcpServerOff(settings, scope.entry.name) ||
    mcpEntryState(scope.entry, settings).kind === "off"
  ) {
    return null;
  }
  return (
    <NativeSwitch entry={scope.entry} controls={controls} variant="ghost" label={label(scope)} />
  );
}

function NativeTurnOffItem({
  scope,
  controls,
}: {
  readonly scope: NativeSwitchScope;
  readonly controls: McpServerControls;
}) {
  const gt = useGT();
  const label = useNativeSwitchLabel(controls);
  const { entry } = scope;
  const reason =
    controls.lockedReason("disabledAgentMcpServers") ?? nativeSwitchReason(controls, gt);
  const detail =
    reason ?? gt`Covers every ${{ server: entry.name }} these agents load, in any project.`;
  return (
    <MenuItem
      disabled={!controls.canEdit || reason !== undefined}
      onClick={() => controls.onSwitchNative(entry.name, true)}
    >
      <span className="flex min-w-0 flex-col">
        {label(scope)}
        <span className="text-xs text-muted-foreground">{detail}</span>
      </span>
    </MenuItem>
  );
}

const offersTurnOff = (
  scope: NativeSwitchScope | undefined,
  { settings, canManage }: McpServerControls,
): scope is NativeSwitchScope =>
  scope !== undefined &&
  canManage &&
  settings !== null &&
  !isAgentMcpServerOff(settings, scope.entry.name);

function FailureLine({
  failure,
  target,
  nativeSwitch,
  controls,
}: {
  readonly failure: McpServerFailure;
  readonly target: McpSignInTarget | undefined;
  readonly nativeSwitch: NativeSwitchScope | undefined;
  readonly controls: McpServerControls;
}) {
  const gt = useGT();
  const { signIn, projectId } = failure;
  const turnOff = offersTurnOff(nativeSwitch, controls);
  return (
    <DetailLine
      title={
        projectId === null
          ? failure.provider
          : `${failure.provider} · ${controls.projectLabel(projectId)}`
      }
      detail={
        signIn
          ? gt({ context: "MCP server status" })`Needs sign-in`
          : gt({ context: "MCP server status" })`Failed to start`
      }
    >
      {target ? <SignInButton target={target} label={gt`Sign in`} controls={controls} /> : null}
      <NativeTurnOn scope={nativeSwitch} controls={controls} />
      {signIn || turnOff ? (
        <LineMenu server={failure.name}>
          {signIn ? (
            <MenuItem onClick={() => controls.onOpenThread(signIn.threadId)}>
              <T>Open thread</T>
            </MenuItem>
          ) : null}
          {turnOff ? <NativeTurnOffItem scope={nativeSwitch} controls={controls} /> : null}
        </LineMenu>
      ) : null}
    </DetailLine>
  );
}

function SavedLine({
  entry,
  copy,
  differs,
  target,
  controls,
}: {
  readonly entry: McpServerEntry;
  readonly copy: SavedMcpServer;
  readonly differs: boolean;
  readonly target: McpSignInTarget | undefined;
  readonly controls: McpServerControls;
}) {
  const gt = useGT();
  const m = useMessages();
  const setSavedEnabled = useSetSavedEnabled(controls);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const { environmentId, projectId, canEdit, onEdit, onPreviewSaved } = controls;
  const { name, config, status, project } = copy;
  const removal = useRemoveMcpServerDialog({
    environmentId,
    name,
    source: {
      transport: config.transport,
      ...((project ?? projectId) === undefined ? {} : { projectId: project ?? projectId! }),
      ...(project === undefined
        ? {}
        : { projectLabel: controls.projectRoot(project) ?? controls.projectLabel(project) }),
    },
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({
      environmentId,
      input: { server: name, ...(projectId === undefined ? {} : { projectId }) },
    });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: name }}` },
    );
  };
  const locked = controls.lockedReason(savedPath(copy, projectId));
  const editable = canEdit && locked === undefined;
  const note = status === undefined ? null : mcpServerNote(status, config);
  const detail =
    !config.enabled && status?.signIn !== "signed-in"
      ? gt({ context: "MCP server status" })`Off`
      : note !== null
        ? m(mcpServerNoteCopy(note, projectId !== undefined).detail)
        : status?.signIn === "signed-in"
          ? gt({ context: "MCP server status" })`Signed in`
          : offersMcpSignIn(status)
            ? gt({ context: "MCP server status" })`Needs sign-in`
            : undefined;
  const gateway = config.transport.type === "http" && config.transport.gateway !== undefined;
  return (
    <DetailLine
      title={
        <span className="inline-flex items-center gap-1.5">
          {[
            "CCode",
            ...(name === entry.name ? [] : [name]),
            ...(project === undefined ? [] : [controls.projectLabel(project)]),
          ].join(" · ")}
          {locked === undefined ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  role="img"
                  aria-label={locked}
                  className="inline-flex rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={locked}
            >
              <BuildingIcon aria-hidden className="size-3.5" />
            </SharedTooltipTrigger>
          )}
        </span>
      }
      detail={[
        detail,
        gateway ? gt`Uses the gateway` : undefined,
        differs ? settingsDifference(config.transport, gt) : undefined,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      {!controls.canManage ? null : (
        <>
          {target ? <SignInButton target={target} label={gt`Sign in`} controls={controls} /> : null}
          {project === undefined ? (
            <EditControl lockedReason={locked} disabledReason={controls.editDisabledReason}>
              <Button
                variant="ghost"
                size="sm"
                disabled={!canEdit}
                aria-label={
                  config.enabled
                    ? gt`Turn off ${{ server: name }} in CCode`
                    : gt`Turn on ${{ server: name }} in CCode`
                }
                onClick={() => void setSavedEnabled(copy, !config.enabled)}
              >
                {config.enabled ? <T>Turn off</T> : <T>Turn on</T>}
              </Button>
            </EditControl>
          ) : null}
          <LineMenu server={name} reason={locked ?? controls.editDisabledReason}>
            {project === undefined ? (
              <MenuItem disabled={!editable} onClick={() => onEdit(name, config)}>
                <T>Edit</T>
              </MenuItem>
            ) : null}
            {project === undefined &&
            onPreviewSaved !== undefined &&
            config.transport.type === "http" &&
            !gateway &&
            mcpGatewayMigrationOrigin(config.transport.url) !== undefined ? (
              <MenuItem disabled={!editable} onClick={() => onPreviewSaved(name)}>
                <T>Use gateway…</T>
              </MenuItem>
            ) : null}
            {status?.signIn === "signed-in" ? (
              <MenuItem disabled={signingOut} onClick={() => void leave()}>
                <T>Sign out</T>
              </MenuItem>
            ) : null}
            <MenuItem variant="destructive" disabled={!editable} onClick={removal.open}>
              <T>Remove</T>
            </MenuItem>
          </LineMenu>
          {removal.dialog}
        </>
      )}
    </DetailLine>
  );
}

function NativeLine({
  entry,
  server,
  title,
  differs,
  failures,
  target,
  nativeSwitch,
  controls,
}: {
  readonly entry: McpServerEntry;
  /** One account's copies. */
  readonly server: AgentMcpServer;
  readonly title: string;
  readonly differs: boolean;
  readonly failures: ReadonlyArray<McpServerFailure>;
  readonly target: McpSignInTarget | undefined;
  readonly nativeSwitch: NativeSwitchScope | undefined;
  readonly controls: McpServerControls;
}) {
  const gt = useGT();
  const { settings, onPreviewNative } = controls;
  const [source] = server.sources;
  const copied = isAgentMcpServerInT3(
    server,
    Object.fromEntries(entry.saved.map(({ name, config }) => [name, config])),
  );
  const relayed = entry.saved.some(
    ({ config }) => config.transport.type === "http" && config.transport.gateway !== undefined,
  );
  const canRelay =
    server.transport?.type === "http" &&
    mcpGatewayMigrationOrigin(server.transport.url) !== undefined;
  const signIn = failures.find((failure) => failure.signIn !== undefined)?.signIn;
  // Failures in single projects have lines of their own, which this one sums up.
  const reported = entry.failures.filter(
    (failure) =>
      failure.definedBy === "agent" && source !== undefined && reportedFrom(source, failure),
  );
  const individual = controls.perDriverUpdates && controls.canManage && source !== undefined;
  const reason = nativeSwitchReason(controls, gt);
  const locked =
    controls.lockedReason("disabledAgentMcpServers") ??
    controls.lockedReason("disabledAgentMcpServerCopies");
  const turnOff = !individual && offersTurnOff(nativeSwitch, controls);
  const addable = controls.canManage && server.transport !== undefined && !copied;
  const relayable =
    controls.canManage &&
    canRelay &&
    !relayed &&
    onPreviewNative !== undefined &&
    source !== undefined;
  const editable = controls.canEdit && controls.addLockedReason === undefined;
  const detail = [
    signIn !== undefined
      ? gt({ context: "MCP server status" })`Needs sign-in`
      : failures.length > 0
        ? gt({ context: "MCP server status" })`Failed to start`
        : source?.disabled === true
          ? gt`Off in the agent's own config`
          : source !== undefined && !nativeSourceOn(settings, server.name, source)
            ? gt`Off in CCode`
            : reported.length > 0
              ? entryStateLabel(
                  mcpEntryState({ saved: [], native: [], failures: reported }, settings),
                  gt,
                )
              : gt({ context: "MCP server status" })`On`,
    // Only Claude says a server is the same for every project.
    signIn !== undefined && source?.driver === "claudeAgent"
      ? gt`One sign-in covers every project`
      : undefined,
    differs ? settingsDifference(server.transport, gt) : undefined,
    server.unsupported === "sse"
      ? gt`CCode can't copy it: SSE is unsupported`
      : server.unsupported === "credential-address"
        ? gt`CCode can't copy it: its address contains credentials or parameters`
        : server.unsupported === "unsupported"
          ? gt`CCode can't copy it: unsupported transport`
          : undefined,
  ].filter((text) => text !== undefined);
  return (
    <DetailLine
      title={
        <SharedTooltipTrigger
          render={
            <span
              tabIndex={0}
              className="cursor-default rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={formatAgentSourcesDetail(server.sources)}
          className="whitespace-pre-line"
        >
          {title}
        </SharedTooltipTrigger>
      }
      detail={detail.join(" · ")}
    >
      {target ? <SignInButton target={target} label={gt`Sign in`} controls={controls} /> : null}
      {individual ? (
        <EditControl lockedReason={locked} disabledReason={reason}>
          <Switch
            size="sm"
            aria-label={server.name + " · " + title}
            checked={nativeSourceOn(settings, server.name, source)}
            disabled={
              !nativeSwitch || !controls.canEdit || locked !== undefined || reason !== undefined
            }
            onCheckedChange={(on) => controls.onSwitchNative(server.name, !on, source.driver)}
          />
        </EditControl>
      ) : (
        <NativeTurnOn scope={nativeSwitch} controls={controls} />
      )}
      {addable || relayable || turnOff || signIn !== undefined ? (
        <LineMenu
          server={server.name}
          reason={
            addable || relayable
              ? (controls.addLockedReason ?? controls.editDisabledReason)
              : undefined
          }
        >
          {signIn === undefined ? null : (
            <MenuItem onClick={() => controls.onOpenThread(signIn.threadId)}>
              <T>Open thread</T>
            </MenuItem>
          )}
          {addable ? (
            <MenuItem disabled={!editable} onClick={() => controls.onImport(server)}>
              <T>Add to CCode</T>
            </MenuItem>
          ) : null}
          {relayable ? (
            <MenuItem disabled={!editable} onClick={() => onPreviewNative(server, source)}>
              <T>Use gateway…</T>
            </MenuItem>
          ) : null}
          {turnOff ? <NativeTurnOffItem scope={nativeSwitch} controls={controls} /> : null}
        </LineMenu>
      ) : null}
    </DetailLine>
  );
}

/** Copies at one address can still get different keys; the values stay hidden. */
const settingsDifference = (
  transport: McpServerTransport | undefined,
  gt: ReturnType<typeof useGT>,
) => (transport?.type === "http" ? gt`Different headers` : gt`Different environment values`);

function useRemoveMcpServerDialog({
  environmentId,
  name,
  source,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source: {
    readonly transport: McpServerConfig["transport"];
    readonly projectId?: ProjectId;
    readonly projectLabel?: string;
  };
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.mcpServerSave, { reportFailure: false });
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const remove = async () => {
    setRemoving("busy");
    const result = await save({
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
            {source.projectLabel ? (
              <span className="block break-all">{source.projectLabel}</span>
            ) : null}
            {m(removeMcpServerCopy(source))}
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

/** Wraps an unavailable edit control so hover and keyboard focus still explain why it is off. */
export function EditControl({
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

/** The agents whose own configs name the server, dimmed where it is off. */
function AgentIcons({
  entry,
  settings,
}: {
  readonly entry: McpServerEntry;
  readonly settings: ServerSettings | null;
}) {
  const agents = new Map<string, { agent: string; driver: ProviderDriverKind; on: boolean }>();
  for (const server of entry.native) {
    for (const source of server.sources) {
      const on = nativeSourceOn(settings, server.name, source);
      const known = agents.get(source.driver);
      agents.set(source.driver, {
        agent: source.agent,
        driver: source.driver,
        on: on || known?.on === true,
      });
    }
  }
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center gap-1">
      {[...agents.values()].map(({ agent, driver, on }) => (
        <span key={driver} className={cn("inline-flex", !on && "opacity-35 grayscale")}>
          <ProviderInstanceIcon
            driverKind={driver}
            displayName={agent}
            badgeContent="none"
            iconClassName="size-3.5"
          />
        </span>
      ))}
    </span>
  );
}
