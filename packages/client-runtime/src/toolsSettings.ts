import {
  isManagedSettingPath,
  isSuggestedMcpServerName,
  type EnvironmentId,
  mcpServerTransportSummary,
  type ManagedPolicySummary,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type ListedAgentMcpServerSource,
  type McpGatewayServer,
  type McpGatewaySignOutInput,
  type McpServerConfig,
  type McpServerTransport,
  type McpStartupFailure,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isAgentMcpServerOff, isT3McpServer } from "@t3tools/shared/agentTools";
import { fileDisplayName } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { AtomCommandResult } from "./state/runtime.ts";

export type McpServerNoteKind =
  | "signed-in-turned-off"
  | "signed-in-local"
  | "signed-in-insecure"
  | "unreachable"
  | "headers"
  | "no-sign-in"
  | "local"
  | "insecure"
  | "turned-off";

export type McpServerNoteTone = "ready" | "muted" | "warning" | "error";

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
  readonly unreachableReason?: McpGatewayServer["unreachableReason"];
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

/** Whether Settings → Tools has anything to show for an environment's settings. */
export function hasToolsSettings(
  settings: Pick<ServerSettings, "mcpGatewayEnabled" | "disabledAgentMcpServers" | "mcpServers">,
): boolean {
  return (
    settings.mcpGatewayEnabled ||
    settings.disabledAgentMcpServers.length > 0 ||
    Object.keys(settings.mcpServers).length > 0
  );
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf(
  configs: Readonly<Record<string, McpServerConfig>>,
  name: string,
): McpServerConfig | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
}

/** A project's own servers. An entry without a transport only switches the environment's server. */
export function projectMcpServerConfigs(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectId: ProjectId,
): Readonly<Record<string, McpServerConfig>> {
  return Object.fromEntries(
    Object.entries(settings?.projectSettingsOverrides[projectId]?.mcpServers ?? {}).flatMap(
      ([name, { enabled, transport }]) =>
        transport === undefined ? [] : [[name, { enabled, transport }]],
    ),
  );
}

const MCP_SERVER_GROUPS = ["signed-in", "needs-sign-in", "other"] as const;
export type McpServerGroup = (typeof MCP_SERVER_GROUPS)[number];

/** Signed out of a server CCode can sign in to, now or once the Labs gateway is on. */
const needsGatewaySignIn = (server: McpGatewayServer) =>
  server.signIn === "signed-out" &&
  (server.unavailable === undefined || server.unavailable === "labs-off");

/** An MCP server an agent couldn't start in a thread, and the provider that reported it. */
export interface McpServerFailure extends McpStartupFailure {
  readonly instanceId: ProviderInstanceId;
  readonly provider: string;
  readonly driver: ProviderDriverKind;
}

/** What the environment's enabled agents couldn't start, without the servers turned off since. */
function mcpServerFailures(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<McpServerFailure> {
  return providers.flatMap((provider) =>
    !provider.enabled
      ? []
      : (provider.mcpStartupFailures ?? [])
          .filter(({ name }) => !isAgentMcpServerOff(settings, name))
          .map((failure) => ({
            ...failure,
            instanceId: provider.instanceId,
            driver: provider.driver,
            provider: provider.displayName ?? provider.driver,
          })),
  );
}

export interface EnvironmentMcpFailures {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly failures: ReadonlyArray<McpServerFailure>;
}

/** The connected environments with servers that need attention. */
export function createMcpFailuresAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
}): Atom.Atom<ReadonlyArray<EnvironmentMcpFailures>> {
  return Atom.make((get) => {
    const presentations = get(input.presentationsAtom);
    return [...get(input.providersByEnvironmentAtom)].flatMap(([environmentId, providers]) => {
      const environment = presentations.get(environmentId);
      const settings = environment?.serverConfig?.settings;
      if (environment?.connection.phase !== "connected" || !settings) return [];
      const failures = mcpServerFailures(settings, providers);
      return failures.length === 0
        ? []
        : [{ environmentId, label: environment.entry.target.label, failures }];
    });
  }).pipe(Atom.withLabel("environment-mcp-failures"));
}

/**
 * One environment's failures. With projects selected, only theirs and those of servers every
 * project gets.
 */
export function mcpFailuresInScope(
  environments: ReadonlyArray<EnvironmentMcpFailures>,
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<ProjectId> | null,
): ReadonlyArray<McpServerFailure> {
  const failures =
    environments.find((entry) => entry.environmentId === environmentId)?.failures ?? [];
  return projectIds === null
    ? failures
    : failures.filter(({ projectId }) => projectId === null || projectIds.includes(projectId));
}

export const mcpFailureKey = ({ instanceId, name, definedBy, projectId }: McpServerFailure) =>
  JSON.stringify([instanceId, name, definedBy, projectId]);

/** Where Remove takes a server from: an agent's own config stays, so there it's turned off. */
export type McpServerSource =
  | "agent"
  | { readonly transport: McpServerTransport; readonly projectId?: ProjectId };

/** What Remove does about a failed server, or null when settings can't stop it from loading. */
export function mcpFailureSource(
  settings: ServerSettings,
  { name, definedBy, projectId, canDisable }: McpServerFailure,
): McpServerSource | null {
  switch (definedBy) {
    case "settings": {
      const config = configOf(settings.mcpServers, name);
      return config ? { transport: config.transport } : null;
    }
    case "project": {
      const transport = projectId
        ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
        : undefined;
      return projectId && transport ? { transport, projectId } : null;
    }
    case "agent":
      return canDisable && !isT3McpServer(settings, name) ? "agent" : null;
  }
}

/** The setting Remove would change, which an administrator's policy can lock. */
export function mcpFailureSettingPath({ name, definedBy, projectId }: McpServerFailure): string {
  switch (definedBy) {
    case "settings":
      return `mcpServers.${name}`;
    case "project":
      return `projectSettingsOverrides.${projectId}.mcpServers.${name}`;
    case "agent":
      return "disabledAgentMcpServers";
  }
}

/** The client's commands for one environment, as removing and saving a server use them. */
export interface McpServerCommands {
  readonly signOut: (input: McpGatewaySignOutInput) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly save: (patch: ServerSettingsPatch) => Promise<AtomCommandResult<unknown, unknown>>;
}

/** Signs out of a server at an address, then removes it; a failed sign-out keeps the server. */
export async function removeMcpServer(
  name: string,
  source: McpServerSource,
  { signOut, save }: McpServerCommands,
): Promise<AtomCommandResult<unknown, unknown>> {
  // Only servers that accept this patch report the failures an agent's server is removed from.
  if (source === "agent") return save({ setAgentMcpServerOff: { name, off: true } });
  if (source.transport.type === "http") {
    const result = await signOut({ server: name, removingFrom: source.projectId ?? null });
    if (result._tag === "Failure") return result;
  }
  return save(
    source.projectId
      ? { removeProjectMcpServer: { projectId: source.projectId, name } }
      : { mcpServers: { [name]: null } },
  );
}

/** What the Remove confirmation says will happen. */
export function removeMcpServerCopy(source: McpServerSource): string {
  if (source === "agent") {
    return msg(
      "Agents in CCode will stop loading this server. The original config stays in place. You can turn it back on under Found in your agents.",
    );
  }
  return source.transport.type === "http"
    ? msg("CCode signs out unless another configuration uses this sign-in.")
    : msg("Agents stop getting it from CCode.");
}

/**
 * The environment's checkouts by project id. A project with several there is named by folder, since
 * its name doesn't tell them apart.
 */
export function projectCheckouts(
  environmentId: EnvironmentId,
  groups: ReadonlyArray<{
    readonly label: string;
    readonly projects: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ProjectId;
      readonly workspaceRoot: string;
    }>;
  }>,
): ReadonlyMap<ProjectId, { readonly label: string; readonly workspaceRoot: string }> {
  return new Map(
    groups.flatMap(({ label, projects }) => {
      const local = projects.filter((project) => project.environmentId === environmentId);
      return local.map(
        ({ id, workspaceRoot }) =>
          [id, { label: local.length > 1 ? workspaceRoot : label, workspaceRoot }] as const,
      );
    }),
  );
}

/**
 * The Labs gateway being off is stated once for the section, so rows still group by whether CCode
 * holds a sign-in or can sign in once the gateway is on.
 */
export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === "signed-in") return "signed-in";
  return needsGatewaySignIn(server) ? "needs-sign-in" : "other";
}

export const offersMcpSignIn = (server: McpGatewayServer | undefined) =>
  server?.signIn === "signed-out" && server.unavailable === undefined;

/**
 * Short row status when the group heading alone doesn't explain the server's state.
 * Active signed-in and needs-sign-in rows return null so the address can use the full width.
 */
export function mcpServerNote(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
): McpServerNote | null {
  if (server.signIn === "signed-in") {
    switch (server.unavailable) {
      case "turned-off":
        return { kind: "signed-in-turned-off", tone: "warning" };
      case "runs-locally":
        return { kind: "signed-in-local", tone: "warning" };
      case "insecure-address":
        return { kind: "signed-in-insecure", tone: "warning" };
      case "labs-off":
      default:
        return null;
    }
  }

  if (needsGatewaySignIn(server)) return null;

  switch (server.unavailable) {
    case "turned-off":
      return { kind: "turned-off", tone: "muted" };
    case "runs-locally":
      return { kind: "local", tone: "ready" };
    case "insecure-address":
      return { kind: "insecure", tone: "warning" };
    case "labs-off":
    default:
      if (server.signIn === "unreachable") {
        return { kind: "unreachable", tone: "error", unreachableReason: server.unreachableReason };
      }
      if (server.signIn === "no-sign-in") {
        return config?.transport.type === "http" && config.transport.headers.length > 0
          ? { kind: "headers", tone: "ready" }
          : { kind: "no-sign-in", tone: "ready" };
      }
      return null;
  }
}

function serverSortRank(server: McpGatewayServer): number {
  if (server.signIn === "signed-in") {
    return server.unavailable === undefined || server.unavailable === "labs-off" ? 0 : 1;
  }
  switch (server.unavailable) {
    case "turned-off":
      return 3;
    case "insecure-address":
      return 2;
    case "runs-locally":
      return 1;
    case "labs-off":
    default:
      return server.signIn === "unreachable" ? 0 : 1;
  }
}

export function groupMcpServers(servers: ReadonlyArray<McpGatewayServer>): {
  readonly groups: ReadonlyArray<GroupedMcpServers>;
  readonly showGroupHeaders: boolean;
} {
  const buckets = new Map<McpServerGroup, Array<McpGatewayServer>>();
  for (const server of servers) {
    const group = classifyMcpServerGroup(server);
    const list = buckets.get(group);
    if (list) list.push(server);
    else buckets.set(group, [server]);
  }

  const groups: Array<GroupedMcpServers> = [];
  for (const group of MCP_SERVER_GROUPS) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    groups.push({
      group,
      servers: [...list].sort(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== "other");
  return { groups, showGroupHeaders };
}

/** Which OAuth-backed servers are affected while the Labs MCP gateway switch is off. */
export function gatewayOffImpact(
  enabled: boolean,
  servers: ReadonlyArray<McpGatewayServer>,
): "sign-in-and-use" | "sign-in" | "use" | null {
  if (enabled) return null;
  let hasSignedIn = false;
  let hasSignedOut = false;
  for (const server of servers) {
    if (server.unavailable !== "labs-off") continue;
    if (server.signIn === "signed-in") hasSignedIn = true;
    else if (server.signIn === "signed-out") hasSignedOut = true;
  }
  if (hasSignedIn && hasSignedOut) return "sign-in-and-use";
  if (hasSignedOut) return "sign-in";
  if (hasSignedIn) return "use";
  return null;
}

// Errs towards hiding: `authtoken` and `max-tokens` both match, `keyboard` and `path` don't.
const NAMES_A_SECRET =
  /token|secret|passw(?:or)?d|passphrase|creds?(?![a-z])|jwt|pass(?![a-z])|pwd|credential|authorization|bearer|cookie|keys?(?![a-z])|(?<![a-z])(?:auth|pat)(?![a-z])/i;
const HIDDEN = "…";
const namesASecret = (text: string) =>
  NAMES_A_SECRET.test(text.replace(/([a-z])([A-Z])/g, "$1-$2"));
const isUrl = (value: string) => /^[a-z][a-z0-9+.-]*:\/\/\S*$/i.test(value);
/** A `${NAME}` reference says where the secret is, not what it is. */
const isReference = (value: string) => /^(?:\w+ )?\$\{[^}:]+\}$/.test(value);

/** An address without what can hold a key: its credentials, parameters and long mixed segments. */
function safeUrl(url: string): string {
  return url
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)(?:[^?#]*[^/?#]|[^/]*)@/i, `$1${HIDDEN}@`)
    .replace(/[?#;].*$/s, HIDDEN)
    .replace(/(?<!\/)\/(?=[^/]*\d)(?=[^/]*[a-z])[^/]{16,}/gi, `/${HIDDEN}`);
}

function safeArgument(arg: string): string {
  if (isUrl(arg)) return safeUrl(arg);
  if (/^[^\s:@/=]+:(?!\/\/)\S+@[^\s@]+[:(/]/.test(arg)) return HIDDEN;
  const [, name, separator, value] = /^([^=:\s]+)(=|:(?!\/\/)\s*)(.+)$/s.exec(arg) ?? [];
  if (name !== undefined && separator !== undefined && value !== undefined) {
    if (!namesASecret(name)) return `${name}${separator}${safeArgument(value)}`;
    return isReference(value) ? arg : `${name}${separator}${HIDDEN}`;
  }
  // A script or a connection string: where its secret ends is anyone's guess.
  const mayHoldSecret =
    (/[\s;=]/.test(arg) && namesASecret(arg)) ||
    (arg.match(/[a-z][a-z0-9+.-]*:\/\/\S*/gi) ?? []).some((url) => safeUrl(url) !== url);
  return mayHoldSecret ? HIDDEN : arg;
}

const safeArguments = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.map((arg, index) => {
    const flag = args[index - 1];
    const followsSecretFlag =
      flag !== undefined && /^-[^=:\s]*$/.test(flag) && namesASecret(flag) && !isReference(arg);
    return followsSecretFlag ? HIDDEN : safeArgument(arg);
  });

/** A server's address or command as the page shows it, without the secrets typed into it. */
export const mcpServerAddress = (transport: McpServerTransport): string =>
  transport.type === "http"
    ? safeUrl(transport.url)
    : mcpServerTransportSummary({ ...transport, args: [...safeArguments(transport.args)] });

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers pair up one to one by name (HTTP header names ignore case), and `${NAME}`
// references by value too; a written value is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const theirs = variablesOf(found);
  const remaining = [...variablesOf(saved)];
  if (remaining.length !== theirs.length) return false;
  const key = (name: string) => (found.type === "http" ? name.toLowerCase() : name);
  // Pair exact values first so a sensitive entry, which matches any value, can't take their partner.
  const ordered = [
    ...theirs.filter((variable) => !variable.sensitive),
    ...theirs.filter((variable) => variable.sensitive),
  ];
  return ordered.every((variable) => {
    const match = remaining.findIndex(
      (own) =>
        key(own.name) === key(variable.name) &&
        (variable.sensitive || own.value === variable.value),
    );
    if (match === -1) return false;
    remaining.splice(match, 1);
    return true;
  });
}

/** Whether two copies of a server get other variables or headers, as far as their names show. */
export const sameServerSettings = (left: McpServerTransport, right: McpServerTransport) =>
  sameVariables(left, right) || sameVariables(right, left);

/**
 * Added when CCode has the server at the same address and variables under the agent's name, or the
 * `-<n>` name an import picks when that one is taken; a different server sharing the name is still
 * offered.
 */
export function isAgentMcpServerInT3(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  return Object.entries(configs).some(
    ([name, config]) =>
      isSuggestedMcpServerName(server.name, name) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

export function mcpServerStartup(
  settings: ServerSettings | null,
  policy: ManagedPolicySummary | undefined,
  name: string,
  server: McpServerConfig | AgentMcpServer | undefined,
) {
  if (!settings?.mcpGatewayEnabled || server?.transport?.type !== "stdio") return null;
  const agent = "sources" in server;
  if (
    agent &&
    !server.sources.some(
      (source) => source.driver === "claudeAgent" && source.project === undefined,
    )
  ) {
    return null;
  }
  return {
    value: settings.eagerMcpServers?.includes(name) ?? false,
    disabled:
      isManagedSettingPath(policy, "eagerMcpServers") ||
      (agent
        ? isAgentMcpServerOff(settings, name)
        : isManagedSettingPath(policy, `mcpServers.${name}`)),
  };
}

function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInT3(server, configs) ? 1 : 0;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** The filter's value for servers from every agent. */
export const ALL_AGENTS = "all";

/** What "Found in your agents" lists for the chosen agent. `servers` is null until they're read. */
export function agentMcpServerList(
  servers: ReadonlyArray<AgentMcpServer> | null,
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  agentFilter: string,
) {
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      (servers ?? [])
        .flatMap((server) => server.sources)
        .map((source) => [source.driver as string, source]),
    ).values(),
  ];
  // An agent whose servers are gone falls back to all of them.
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : ALL_AGENTS;
  // A disabled server may come from a file CCode doesn't read, such as a plugin's.
  const found = new Set((servers ?? []).map((server) => server.name));
  return {
    agents,
    shown,
    servers: sortAgentMcpServers(
      (servers ?? []).filter(
        (server) =>
          shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
      ),
      settings.mcpServers,
    ),
    unlisted:
      shown === ALL_AGENTS
        ? settings.disabledAgentMcpServers.filter(
            (name) => isAgentMcpServerOff(settings, name) && !found.has(name),
          )
        : [],
  };
}

/** The agents that define a server, with project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}

/** CCode's own entry for a server: in the selected scope, or a project's that needs attention. */
export interface SavedMcpServer {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly status: McpGatewayServer | undefined;
  /** Set on a project's entry shown while All projects is selected. */
  readonly project?: ProjectId;
}

export interface McpServerEntry {
  readonly key: string;
  readonly name: string;
  readonly icon: string | undefined;
  readonly transport: McpServerTransport | undefined;
  readonly saved: ReadonlyArray<SavedMcpServer>;
  readonly native: ReadonlyArray<AgentMcpServer>;
  readonly failures: ReadonlyArray<McpServerFailure>;
  /** Another entry has this name, so the closed row shows its address too. */
  readonly sharesName: boolean;
  /** The agents "Turn off" reaches: it goes by name, so a namesake's agents count too. */
  readonly switchable: ReadonlyArray<string>;
}

type MutableEntry = {
  -readonly [Key in keyof McpServerEntry]: McpServerEntry[Key] extends ReadonlyArray<infer Item>
    ? Array<Item>
    : McpServerEntry[Key];
};

/** Only Claude and Codex can leave one of their own servers out of CCode's sessions. */
export const canTurnOffNative = (driver: string, name: string) =>
  // Codex splits config override keys on every dot.
  driver === "claudeAgent" || (driver === "codex" && !name.includes("."));

const inProject = (
  folder: string | undefined,
  root: string | undefined,
  home: string | undefined,
) =>
  folder !== undefined &&
  root !== undefined &&
  (folder === root ||
    (home !== undefined && folder.startsWith("~/") && `${home}${folder.slice(1)}` === root));

/** Whether the account that reported a failure loads its servers from this source. */
export const reportedFrom = (
  source: ListedAgentMcpServerSource,
  failure: Pick<McpServerFailure, "driver" | "instanceId">,
) =>
  source.driver === failure.driver &&
  (source.instances === undefined || source.instances.includes(failure.instanceId));

/**
 * One entry per server: the copies agents load from their own configs and CCode's own, joined when
 * the name and address match. The same name at another address is another server.
 */
export function listMcpServerEntries({
  settings,
  configs,
  statuses,
  native,
  failures,
  scope,
  projectRoot,
  home,
}: {
  readonly settings: ServerSettings | null;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly statuses: ReadonlyArray<McpGatewayServer>;
  readonly native: ReadonlyArray<AgentMcpServer>;
  readonly failures: ReadonlyArray<McpServerFailure>;
  /** The selected project, or undefined for the whole environment. */
  readonly scope: ProjectId | undefined;
  readonly projectRoot: (projectId: ProjectId) => string | undefined;
  /** The environment's home folder, which its sources write as `~`. */
  readonly home: string | undefined;
}): ReadonlyArray<McpServerEntry> {
  const entries: Array<MutableEntry> = [];
  const add = (entry: Pick<MutableEntry, "key" | "name"> & Partial<MutableEntry>) => {
    const added: MutableEntry = {
      icon: undefined,
      transport: undefined,
      saved: [],
      native: [],
      failures: [],
      sharesName: false,
      switchable: [],
      ...entry,
    };
    entries.push(added);
    return added;
  };
  for (const server of native) {
    const { transport } = server;
    const entry =
      entries.find(
        (candidate) =>
          candidate.name === server.name &&
          (transport === undefined || candidate.transport === undefined
            ? transport === candidate.transport &&
              candidate.native[0]?.unsupported === server.unsupported
            : sameAddress(transport, candidate.transport)),
      ) ??
      add({
        key: JSON.stringify(["native", server.name, server.unsupported, transport]),
        name: server.name,
        transport,
      });
    entry.native.push(server);
    entry.icon ??= server.icon;
  }
  for (const [name, config] of Object.entries(configs)) {
    const status = statuses.find((server) => server.name === name);
    const matches = entries.filter(
      (candidate) =>
        candidate.transport !== undefined &&
        candidate.native.length > 0 &&
        isSuggestedMcpServerName(candidate.name, name) &&
        sameAddress(candidate.transport, config.transport),
    );
    const entry =
      matches.find((candidate) => candidate.name === name) ??
      matches[0] ??
      add({ key: JSON.stringify(["saved", name]), name, transport: config.transport });
    entry.saved.push({ name, config, status });
    entry.icon ??= status?.icon;
  }
  for (const failure of failures) {
    entryOfFailure(failure).failures.push(failure);
  }
  // A server switched off may come from a file CCode doesn't read, such as a plugin's.
  if (settings !== null && scope === undefined) {
    for (const name of settings.disabledAgentMcpServers) {
      if (isAgentMcpServerOff(settings, name) && !entries.some((entry) => entry.name === name)) {
        add({ key: JSON.stringify(["off", name]), name });
      }
    }
  }

  function entryOfFailure(failure: McpServerFailure): MutableEntry {
    const { name, definedBy, projectId } = failure;
    if (definedBy !== "agent") {
      const project = definedBy === "project" && projectId !== scope ? projectId : null;
      const listed = entries.find((entry) =>
        entry.saved.some((copy) => copy.name === name && (copy.project ?? null) === project),
      );
      if (listed !== undefined) return listed;
      const own =
        project === null
          ? undefined
          : settings?.projectSettingsOverrides[project]?.mcpServers?.[name];
      return add({
        key: JSON.stringify(["failed", definedBy, project, name]),
        name,
        transport: own?.transport,
        saved:
          project === null || own?.transport === undefined
            ? []
            : [
                {
                  name,
                  config: { enabled: own.enabled, transport: own.transport },
                  status: undefined,
                  project,
                },
              ],
      });
    }
    const root = projectId === null ? undefined : projectRoot(projectId);
    // Several rows match when an older server doesn't say which account loads which: no guess.
    const loads = (matches: (source: AgentMcpServerSource) => boolean) => {
      const found = entries.filter((entry) =>
        entry.native.some(
          (server) =>
            server.name === name &&
            server.sources.some((source) => reportedFrom(source, failure) && matches(source)),
        ),
      );
      return found.length === 1 ? found[0] : undefined;
    };
    const key = JSON.stringify([
      "failed",
      failure.instanceId,
      failure.projectDefined && projectId,
      name,
    ]);
    return (
      loads((source) => inProject(source.project, root, home)) ??
      // The agent said this project defines it, so it isn't the server every project gets.
      (failure.projectDefined ? undefined : loads((source) => source.project === undefined)) ??
      entries.find((entry) => entry.key === key) ??
      add({ key, name })
    );
  }

  const named = new Map<string, number>();
  for (const { name } of entries) named.set(name, (named.get(name) ?? 0) + 1);
  return entries
    .map((entry) => ({
      ...entry,
      sharesName: (named.get(entry.name) ?? 0) > 1,
      switchable: switchableAgents(
        entries.filter(({ name }) => name === entry.name),
        settings,
      ),
    }))
    .sort(
      (left, right) =>
        entryRank(left, settings) - entryRank(right, settings) ||
        left.name.localeCompare(right.name),
    );
}

/** The distinct places an entry's sign-in is missing: CCode's own, or an agent's session. */
export type McpSignInTarget =
  | { readonly kind: "ccode"; readonly copy: SavedMcpServer }
  | {
      readonly kind: "agent";
      readonly failure: McpServerFailure;
      readonly signIn: NonNullable<McpServerFailure["signIn"]>;
    };

export function mcpSignInTargets(
  entry: Pick<McpServerEntry, "saved" | "failures">,
): ReadonlyArray<McpSignInTarget> {
  const ccode = entry.saved.filter(
    ({ config, status }) => config.enabled && offersMcpSignIn(status),
  );
  return [
    ...ccode.map((copy) => ({ kind: "ccode" as const, copy })),
    ...entry.failures.flatMap((failure) =>
      failure.signIn === undefined ||
      // CCode's own sign-in is the one this session is missing.
      (failure.definedBy !== "agent" && ccode.some((copy) => copy.name === failure.name))
        ? []
        : [{ kind: "agent" as const, failure, signIn: failure.signIn }],
    ),
  ];
}

export type McpEntryState =
  | { readonly kind: "needs-sign-in"; readonly projects: number }
  | { readonly kind: "failed" | "unreachable" | "insecure" | "on" | "off" }
  /** Some copies are off; `agents` names those that get the server. */
  | { readonly kind: "partly-on"; readonly agents: ReadonlyArray<string> };

/** Whether an agent's own copy reaches its sessions in CCode. */
export const nativeSourceOn = (
  settings: ServerSettings | null,
  name: string,
  source: AgentMcpServerSource,
) =>
  source.disabled !== true &&
  !(
    settings !== null &&
    isAgentMcpServerOff(settings, name) &&
    canTurnOffNative(source.driver, name)
  );

export function mcpEntryState(
  entry: Pick<McpServerEntry, "saved" | "native" | "failures">,
  settings: ServerSettings | null,
): McpEntryState {
  const enabled = entry.saved.filter(({ config }) => config.enabled);
  const signIns = mcpSignInTargets(entry);
  if (signIns.length > 0 || enabled.some(({ status }) => status && needsGatewaySignIn(status))) {
    const projects = new Set(
      signIns.flatMap((target) =>
        target.kind === "agent" && target.failure.projectId !== null
          ? [target.failure.projectId]
          : [],
      ),
    );
    return { kind: "needs-sign-in", projects: projects.size };
  }
  if (entry.failures.length > 0) return { kind: "failed" };
  if (
    enabled.some(
      ({ status }) =>
        status?.signIn === "unreachable" &&
        (status.unavailable === undefined || status.unavailable === "labs-off"),
    )
  ) {
    return { kind: "unreachable" };
  }
  if (enabled.some(({ status }) => status?.unavailable === "insecure-address")) {
    return { kind: "insecure" };
  }
  // Every agent gets CCode's copy, whatever its own config says.
  if (enabled.length > 0) return { kind: "on" };
  const sources = entry.native.flatMap((server) =>
    server.sources.map((source) => ({
      agent: source.agent,
      on: nativeSourceOn(settings, server.name, source),
    })),
  );
  const agents = [...new Set(sources.flatMap(({ agent, on }) => (on ? [agent] : [])))];
  if (agents.length === 0) return { kind: "off" };
  return entry.saved.length === 0 && sources.every(({ on }) => on)
    ? { kind: "on" }
    : { kind: "partly-on", agents };
}

function entryRank(entry: McpServerEntry, settings: ServerSettings | null): number {
  switch (mcpEntryState(entry, settings).kind) {
    case "needs-sign-in":
    case "failed":
    case "unreachable":
      return 0;
    case "off":
      return 2;
    default:
      return 1;
  }
}

/** The agents whose own copies of one name CCode can leave out of its sessions. */
function switchableAgents(
  namesakes: ReadonlyArray<Pick<McpServerEntry, "name" | "native" | "failures">>,
  settings: ServerSettings | null,
): ReadonlyArray<string> {
  return [
    ...new Set(
      namesakes.flatMap(({ name, native, failures }) =>
        settings === null || isT3McpServer(settings, name)
          ? []
          : [
              ...native.flatMap((server) =>
                server.sources.flatMap((source) =>
                  source.disabled !== true && canTurnOffNative(source.driver, server.name)
                    ? [source.agent]
                    : [],
                ),
              ),
              ...failures.flatMap((failure) =>
                failure.definedBy === "agent" && failure.canDisable ? [failure.provider] : [],
              ),
            ],
      ),
    ),
  ];
}

/** Whether a search finds the entry, by name, address or agent. */
export function matchesMcpServerSearch(entry: McpServerEntry, search: string): boolean {
  return [
    entry.name,
    entry.transport === undefined ? "" : mcpServerAddress(entry.transport),
    ...entry.saved.map(({ name }) => name),
    ...entry.native.flatMap(({ sources }) => sources.map(({ agent }) => agent)),
    ...entry.failures.map(({ provider }) => provider),
  ].some((text) => text.toLowerCase().includes(search));
}

/** Whether the row asks for something: a sign-in, or a server that isn't running. */
export const needsAttention = (entry: McpServerEntry, settings: ServerSettings | null) =>
  entryRank(entry, settings) === 0;

export const MCP_SERVER_GROUP_LABELS: Readonly<Record<McpServerGroup, string | Msg>> = {
  "signed-in": msg({ context: "MCP server group heading" })`Signed in`,
  "needs-sign-in": msg({ context: "MCP server group heading" })`Needs sign-in`,
  other: msg({ context: "MCP server group heading" })`Other servers`,
};

export const GATEWAY_OFF_MESSAGES: Readonly<
  Record<NonNullable<ReturnType<typeof gatewayOffImpact>>, string | Msg>
> = {
  "sign-in": msg("The MCP gateway is off, so you can't sign in here."),
  use: msg("The MCP gateway is off, so agents don't use these sign-ins."),
  "sign-in-and-use": msg("The MCP gateway is off. Turn it on in Labs to use sign-ins here."),
};

/** A row note's short label and the full explanation behind it. */
export function mcpServerNoteCopy(
  note: McpServerNote,
  /** One of a project's own servers, which only that project's agents get. */
  project: boolean,
): { readonly label: string | Msg; readonly detail: string | Msg } {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: msg({ context: "MCP server status" })`Turned off`,
        detail: msg("Turned off in settings. CCode still holds its sign-in."),
      };
    case "signed-in-local":
      return {
        label: msg({ context: "MCP server runs locally as a command" })`Local`,
        detail: msg("Runs on this machine. CCode still holds its sign-in."),
      };
    case "signed-in-insecure":
      return {
        label: msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: msg(
          "Plain HTTP to another machine; CCode won't send it a sign-in. CCode still holds its sign-in.",
        ),
      };
    case "unreachable":
      if (note.unreachableReason === "untrusted-certificate") {
        return {
          label: msg({ context: "MCP server status" })`Untrusted certificate`,
          detail: msg(
            "CCode couldn't verify the MCP server's TLS certificate when checking for sign-in. If you use a private CA, set NODE_EXTRA_CA_CERTS to its PEM file and restart the CCode server.",
          ),
        };
      }
      return {
        label: msg({ context: "MCP server did not answer" })`Unreachable`,
        detail: msg("Couldn't reach it to check for a sign-in."),
      };
    case "headers":
      return {
        label: msg({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        detail: project
          ? msg("Uses the headers set here. Every agent in this project gets it.")
          : msg("Uses the headers set here. Every agent gets it."),
      };
    case "no-sign-in":
      return {
        label: msg({ context: "MCP server needs no OAuth sign-in" })`No sign-in`,
        detail: project
          ? msg("Needs no sign-in. Every agent in this project gets it.")
          : msg("Needs no sign-in. Every agent gets it."),
      };
    case "local":
      return {
        label: msg({ context: "MCP server runs locally as a command" })`Local`,
        detail: msg("Runs on this machine."),
      };
    case "insecure":
      return {
        label: msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: msg("Plain HTTP to another machine; CCode won't send it a sign-in."),
      };
    case "turned-off":
      return {
        label: msg({ context: "MCP server status" })`Turned off`,
        detail: msg("Turned off in settings."),
      };
  }
}
