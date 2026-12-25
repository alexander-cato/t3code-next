import {
  type McpServerConfig,
  type McpServerTransport,
  type McpServerName,
  type ResolvedMcpServer,
  mcpServerTransportSummary,
  mcpServerVariableRecord,
  type McpServerProjectOverride,
} from "@t3tools/contracts/agentTools";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type McpGatewayServerInput,
  type McpGatewaySignOutInput,
  type McpGatewayServers,
  type McpGatewayServersInput,
  type McpServerIcons as McpServerIconsResult,
  type McpGatewaySignInCompleteInput,
  type McpGatewaySignInStartResult,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  ProviderMcpSignInError,
} from "@t3tools/contracts/provider";
import {
  type ServerSettings as ServerSettingsValue,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { gatewayCandidate, gatewayStillAllows } from "../mcp/mcpGatewayPolicy.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

type SaveServerInput = {
  readonly threadId: ThreadId | undefined;
  readonly name: McpServerName;
} & (
  | {
      readonly projectId?: undefined;
      readonly eager?: boolean | undefined;
      readonly config: McpServerConfig | null;
    }
  | { readonly projectId: ProjectId; readonly config: McpServerProjectOverride | null }
);

/**
 * Signs an agent's MCP server in through the session that reported it needs
 * one. Agents keep the credential themselves, so this never starts a session.
 * With the MCP gateway on, T3 signs a server it can relay in itself and keeps the token.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /**
     * The environment's servers as the gateway sees them, or one project's own, for
     * Settings → Tools. No secrets.
     */
    readonly gatewayServers: (
      input: McpGatewayServersInput,
    ) => Effect.Effect<McpGatewayServers, ServerSettingsError>;
    /** Each server's icon, without the status checks `gatewayServers` makes. */
    readonly serverIcons: Effect.Effect<McpServerIconsResult, ServerSettingsError>;
    /** T3's own sign-in to one of the environment's servers or a project's own, outside any thread. */
    readonly gatewaySignInStart: (
      input: McpGatewayServerInput,
    ) => Effect.Effect<McpGatewaySignInStartResult, ProviderMcpSignInError>;
    readonly gatewaySignInComplete: (
      input: McpGatewaySignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /** Forgets T3's sign-in; agents routed to the server are asked to sign in again. */
    readonly gatewaySignOut: (
      input: McpGatewaySignOutInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
    /**
     * Saves one of the environment's servers for an agent, `null` removing it. A grant left at an
     * address it newly takes goes first, so a failure stops the save; a removed or changed
     * address is signed out after it, and a server that signs in with OAuth asks the agent's
     * thread for a sign-in. A save settings refuse, such as under a policy lock, changes nothing.
     */
    readonly saveServer: (
      input: SaveServerInput,
    ) => Effect.Effect<ServerSettingsValue, ServerSettingsError | ProviderMcpSignInError>;
    readonly settingsWriteHooks: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings.SettingsWriteHooks | undefined>;
  }
>()("t3/mcpApps/McpSignIn") {}

/** How long a server may take to say whether it takes a sign-in before the page shows none. */
const GATEWAY_STATUS_WAIT = "10 seconds";

const isSignInError = Schema.is(ProviderMcpSignInError);

const originProjectId = (
  settings: ServerSettingsValue,
  projectId: ProjectId | null,
  name: string,
) =>
  projectId !== null &&
  settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport !== undefined
    ? projectId
    : null;

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  /**
   * Servers with `${NAME}` references expanded as agents' sessions expand them, so T3 signs in to
   * the address agents reach. One whose variable isn't set keeps its references.
   */
  const expanded = Effect.fn("McpSignIn.expanded")(function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
  ) {
    const names = environmentReferenceNames(servers);
    if (names.length === 0) return servers;
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.orElseSucceed(() => ({})),
          );
    const lookup = (name: string) => environment[name] ?? shell[name];
    // One at a time, so each result lines up with its input even when names repeat.
    return servers.map(
      (server) => expandEnvironmentReferences([server], lookup).servers[0] ?? server,
    );
  });
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const notices = yield* McpSignInNotices.McpSignInNotices;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const signedIn = Effect.fn("McpSignIn.signedIn")(
    function* (server: string, target: ProviderMcpSignInStartInput | McpGatewayServerInput) {
      yield* mcpSessions.clearStartupFailures(
        (entry) =>
          entry.name === server &&
          (!("threadId" in target)
            ? target.projectId === undefined
              ? entry.definedBy === "settings"
              : entry.definedBy === "project" && entry.projectId === target.projectId
            : entry.signIn?.threadId === target.threadId &&
              entry.signIn.providerThreadId === target.providerThreadId),
      );
      if (Option.isNone(settings)) return;
      const current = yield* settings.value.getSettings;
      if (current.dismissedMcpSignIns.includes(server)) {
        yield* settings.value.updateSettings({
          dismissedMcpSignIns: current.dismissedMcpSignIns.filter((name) => name !== server),
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );
  const gatewayDenial = Option.isNone(settings)
    ? undefined
    : managedCapabilityDenial(settings.value.managedPolicy, "mcpGateway");
  /**
   * Who runs each sign-in, fixed when it starts, so completion can't switch owners. Each start
   * stores a new entry, so a completion clears only its own, never a newer attempt's.
   */
  const owners = new Map<
    string,
    { readonly owner: "t3"; readonly projectId: ProjectId | null } | { readonly owner: "agent" }
  >();
  const startLocks = yield* KeyedLock.make<string>();
  const ownerKey = (input: ProviderMcpSignInStartInput) =>
    `${input.threadId}\u0000${input.providerThreadId}\u0000${input.server}`;

  /**
   * The server, when T3 signs it in itself for the gateway rather than the agent: no
   * policy turns it off, and the card's provider thread on the provider instance the gateway routed for.
   */
  const gatewayTarget = Effect.fn("McpSignIn.gatewayTarget")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    if (Option.isNone(gateway) || Option.isNone(oauth) || gatewayDenial !== undefined) {
      return undefined;
    }
    const projection = yield* threadManagement.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread === undefined) return undefined;
    const routed = yield* gateway.value.signInTarget(
      input.threadId,
      providerThread.providerInstanceId,
      input.server,
    );
    if (Option.isNone(settings)) return undefined;
    const read = yield* Effect.all([
      settings.value.getSettings,
      projections.getThreadShell(input.threadId),
    ]).pipe(Effect.option);
    if (Option.isNone(read)) return undefined;
    const [current, thread] = read.value;
    // A route was recorded when the session was prepared; the server must still be configured the
    // same way now. One added since isn't routed yet: signed in, its session reopens with it.
    // Configured differently since, the route gives way to the server as it is now.
    const candidate =
      routed !== undefined && gatewayStillAllows(current, thread, routed)
        ? routed
        : gatewayCandidate(current, thread, input.server);
    if (candidate === undefined || !gatewayStillAllows(current, thread, candidate)) {
      return undefined;
    }
    const [server] = routed === candidate ? [candidate] : yield* expanded([candidate]);
    return server?.transport.type === "http" &&
      parseCredentialDestination(server.transport.url) !== undefined
      ? {
          server,
          oauth: oauth.value,
          projectId: originProjectId(current, thread?.projectId ?? null, server.name),
        }
      : undefined;
  });

  /**
   * A live process keeps the config it opened with, so an idle one closes and the next message
   * reopens it through the gateway. A busy one picks the sign-in up when it next reopens.
   */
  const reopenThroughGateway = Effect.fn("McpSignIn.reopenThroughGateway")(
    function* (input: ProviderMcpSignInStartInput) {
      const projection = yield* threadManagement.getThreadRecords(input.threadId, [
        "providerThreads",
      ]);
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      )?.providerSessionId;
      if (providerSessionId == null || !(yield* providerSessions.isLive(providerSessionId))) return;
      // Background tasks, live requests and other threads' work outlive a turn; closing the
      // process would kill them, so any of those, or a failed check, keeps the session.
      const unfinished = Effect.gen(function* () {
        const others = yield* providerSessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        if (others.length > 0) return true;
        const records = yield* projections.getThreadRecords(
          input.threadId,
          ["runtimeRequests", "providerThreads"],
          { runtimeRequestStatuses: ["pending"] },
        );
        return (
          records.runtimeRequests.some(
            (request) =>
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId,
          ) ||
          records.providerThreads.some(
            (providerThread) =>
              providerThread.providerSessionId === providerSessionId &&
              (providerThread.pendingBackgroundTasks ?? []).length > 0,
          )
        );
      }).pipe(Effect.orElseSucceed(() => true));
      const released = yield* providerSessions.releaseUnlessBusy({
        providerSessionId,
        ownProviderThreadIds: [],
        throughRunOrdinal: 0,
        keepIf: unfinished,
        reason: "manual_shutdown",
        detail: `Signed in to ${input.server}; reopening through CCode's MCP gateway.`,
      });
      if (!released) {
        yield* Effect.logInfo("mcp-sign-in.reopen-deferred", {
          threadId: input.threadId,
          server: input.server,
          reason: "busy",
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("mcp-sign-in.reopen-failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );
  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");

  const resolve = Effect.fn("McpSignIn.resolve")(function* (input: ProviderMcpSignInStartInput) {
    const projection = yield* threadManagement.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from CCode.");
    }
    return { providerThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (input: ProviderMcpSignInStartInput, detail: string) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
        ? Effect.fail(stopped(input.server))
        : Effect.logWarning("mcp-sign-in.failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput) {
      const key = ownerKey(input);
      const target = yield* gatewayTarget(input);
      if (target !== undefined) {
        const started = yield* target.oauth
          .start(target.server, threadSignInScope(input.threadId, target.server, target.projectId))
          .pipe(Effect.result);
        if (started._tag === "Success") {
          owners.set(key, { owner: "t3", projectId: target.projectId });
          return { authorizationUrl: started.success.authorizationUrl, signedInAt: null };
        }
        // T3 refused where the server sends its sign-in: nothing else may sign it in either.
        if (started.failure.untrusted === true || started.failure.stale === true) {
          return yield* fail(input.server, started.failure.detail);
        }
        // T3 can't sign this one in; the agent's own sign-in still can, and then the server
        // stays the agent's rather than the gateway's.
        const native = yield* resolve(input).pipe(Effect.option);
        if (Option.isNone(native)) return yield* fail(input.server, started.failure.detail);
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      const { authorizationUrl } = yield* mcpSignIn.start({
        providerThread,
        server: input.server,
      });
      owners.set(key, { owner: "agent" });
      if (authorizationUrl === null) yield* signedIn(input.server, input);
      return {
        authorizationUrl,
        signedInAt: authorizationUrl === null ? DateTime.formatIso(yield* DateTime.now) : null,
      };
    },
    (effect, input) =>
      startLocks
        .withLock(ownerKey(input), effect)
        .pipe(Effect.catch(toSignInError(input, `Couldn't start the sign-in to ${input.server}.`))),
  );

  /**
   * After T3 signs a server in: a server already routed takes the new grant on its next request,
   * but a provider that failed it at startup has to connect it again, in the same session. One the
   * agent still holds natively needs its session reopened through the gateway.
   */
  /** Whether the thread's recorded route to the server still matches its current config. */
  const routeCurrent = Effect.fn("McpSignIn.routeCurrent")(
    function* (input: ProviderMcpSignInStartInput) {
      if (Option.isNone(gateway) || Option.isNone(settings)) return false;
      const projection = yield* threadManagement.getThreadRecords(input.threadId, [
        "providerThreads",
      ]);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      );
      if (providerThread === undefined) return false;
      const routed = yield* gateway.value.signInTarget(
        input.threadId,
        providerThread.providerInstanceId,
        input.server,
      );
      if (routed === undefined) return false;
      const [current, thread] = yield* Effect.all([
        settings.value.getSettings,
        projections.getThreadShell(input.threadId),
      ]);
      return gatewayStillAllows(current, thread, routed);
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  const connectSignedIn = Effect.fn("McpSignIn.connectSignedIn")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    const routed = Option.isSome(gateway)
      ? yield* gateway.value.routes(input.threadId, input.server)
      : false;
    // A route recorded for the server as it was configured then would reach the old address.
    if (!routed || !(yield* routeCurrent(input))) return yield* reopenThroughGateway(input);
    const live = yield* resolve(input).pipe(Effect.option);
    if (Option.isNone(live)) return;
    const reconnect = live.value.mcpSignIn.reconnect;
    if (reconnect === undefined) return yield* reopenThroughGateway(input);
    yield* reconnect({ providerThread: live.value.providerThread, server: input.server });
  });

  const signInScope = (
    server: ResolvedMcpServer,
    projectId: ProjectId | null,
    accepts: (current: ServerSettingsValue) => Effect.Effect<boolean>,
  ): McpClientOAuth.SignInScope => ({
    projectId,
    commit: (write) => {
      const stale = new McpClientOAuth.McpClientOAuthError({
        server: server.name,
        detail: `Start the sign-in to ${server.name} again.`,
        stale: true,
      });
      if (Option.isNone(settings)) return Effect.fail(stale);
      // Discovery and the exchange run without either lock. Writes use the settings lock first.
      return settings.value
        .withSettingsSnapshot((current) =>
          Effect.flatMap(accepts(current), (accepted) => (accepted ? write : Effect.fail(stale))),
        )
        .pipe(Effect.mapError((error) => (error._tag === "McpClientOAuthError" ? error : stale)));
    },
  });

  const threadSignInScope = (
    threadId: ThreadId,
    server: ResolvedMcpServer,
    projectId: ProjectId | null,
  ) =>
    signInScope(server, projectId, (current) =>
      projections.getThreadShell(threadId).pipe(
        Effect.map(
          (thread) =>
            originProjectId(current, thread?.projectId ?? null, server.name) === projectId &&
            server.transport.type === "http" &&
            gatewayStillAllows(current, thread, { name: server.name, transport: server.transport }),
        ),
        Effect.orElseSucceed(() => false),
      ),
    );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput) {
      const key = ownerKey(input);
      const attempt = owners.get(key);
      if (attempt === undefined) {
        return yield* fail(input.server, `Start the sign-in to ${input.server} again.`);
      }
      const forget = () => {
        if (owners.get(key) === attempt) owners.delete(key);
      };
      if (attempt.owner === "t3") {
        // The provider instance and the server must all still route through T3.
        const target = yield* gatewayTarget(input);
        if (target === undefined || target.projectId !== attempt.projectId) {
          forget();
          return yield* fail(input.server, `Start the sign-in to ${input.server} again.`);
        }
        yield* target.oauth
          .complete(
            target.server,
            input.callbackUrl,
            threadSignInScope(input.threadId, target.server, attempt.projectId),
          )
          .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
        forget();
        yield* signedIn(input.server, input);
        yield* connectSignedIn(input);
        return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      yield* mcpSignIn.complete({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      yield* signedIn(input.server, input);
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't finish the sign-in to ${input.server}.`)),
      ),
  );

  /**
   * The environment's own servers, or one project's own, from current settings with secrets
   * materialized. A project's switch on an inherited server is not a server of its own.
   */
  const configuredServers = Effect.fn("McpSignIn.configuredServers")(function* (
    projectId: ProjectId | undefined,
  ) {
    const none = {
      enabled: false,
      servers: [] as const,
      switchedOn: new Set<string>(),
      summaries: new Map<string, string>(),
    };
    if (Option.isNone(settings)) return none;
    // A failed read is reported: an empty list would look like no servers at all.
    const current = yield* settings.value.getSettings;
    // Every configured server, switched off ones included, so a sign-in they hold can go.
    const switchedOn = new Set(
      resolveAgentTools(current, projectId ?? null).servers.map((server) => server.name),
    );
    const own =
      projectId === undefined
        ? current.mcpServers
        : (current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    const saved = Object.entries(own)
      .flatMap(([name, { transport }]) => (transport === undefined ? [] : [{ name, transport }]))
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const servers = yield* expanded(saved);
    // Summaries come from the saved config: an expanded one can hold a variable's secret value.
    const summaries = new Map(
      saved.map((server) => [server.name, mcpServerTransportSummary(server.transport)] as const),
    );
    return { enabled: gatewayDenial === undefined, servers, switchedOn, summaries };
  });
  const serversFor = ({ server, projectId }: McpGatewayServerInput) =>
    configuredServers(projectId).pipe(
      Effect.mapError(() => fail(server, "Couldn't read this environment's settings.")),
    );
  const notConfigured = ({ server, projectId }: McpGatewayServerInput) =>
    fail(
      server,
      projectId === undefined
        ? `${server} isn't one of this environment's servers.`
        : `${server} isn't one of this project's servers.`,
    );

  const unavailableReason = (
    enabled: boolean,
    switchedOn: ReadonlySet<string>,
    server: ResolvedMcpServer,
  ) =>
    server.transport.type !== "http"
      ? ("runs-locally" as const)
      : !switchedOn.has(server.name)
        ? ("turned-off" as const)
        : parseCredentialDestination(server.transport.url) === undefined
          ? ("insecure-address" as const)
          : enabled
            ? undefined
            : ("labs-off" as const);

  /**
   * Signed in, the server is asked for the icon it advertises, as an agent's request would. The
   * token is fetched outside the icon lookup's time limit, so a refresh isn't cut off.
   */
  const iconOf = Effect.fn("McpSignIn.iconOf")(function* (
    server: ResolvedMcpServer,
    holds: boolean,
  ) {
    if (Option.isNone(icons) || server.transport.type !== "http") return undefined;
    // A refresh it starts must finish and save, or a rotated token could be lost.
    const token =
      holds && Option.isSome(oauth)
        ? yield* oauth.value.accessToken(server).pipe(Effect.uninterruptible)
        : undefined;
    return yield* icons.value.iconFor(
      server.transport.url,
      token === undefined
        ? undefined
        : {
            ...mcpServerVariableRecord(server.transport.headers),
            authorization: `Bearer ${token}`,
          },
    );
  });

  const serverIcons = Effect.gen(function* () {
    const { servers } = yield* configuredServers(undefined);
    const found = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const icon = yield* iconOf(server, holds);
          return icon === undefined ? [] : [[server.name, icon] as const];
        }),
      { concurrency: 4 },
    );
    return { icons: Object.fromEntries(found.flat()) };
  }).pipe(Effect.withSpan("McpSignIn.serverIcons"));

  const gatewayServers = Effect.fn("McpSignIn.gatewayServers")(function* ({
    projectId,
  }: McpGatewayServersInput) {
    const { enabled, servers, switchedOn, summaries } = yield* configuredServers(projectId);
    const listed = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const unavailable = unavailableReason(enabled, switchedOn, server);
          // A grant T3 holds is a sign-in, through any outage, and it must stay possible to sign
          // out of. Only without one is the server asked: a status check may refresh a held
          // grant, and a timeout cutting that short could lose a rotated token.
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const signIn = holds
            ? ("signedIn" as const)
            : Option.isNone(oauth) ||
                unavailable === "runs-locally" ||
                unavailable === "insecure-address"
              ? undefined
              : yield* oauth.value.status(server).pipe(
                  Effect.timeoutOption(GATEWAY_STATUS_WAIT),
                  // Too slow to answer reads the same as no answer.
                  Effect.map(Option.getOrElse(() => "unreachable" as const)),
                );
          const icon = yield* iconOf(server, holds);
          // The icon's token refresh can find the grant revoked and drop it.
          const stillHolds =
            holds && Option.isSome(oauth) ? yield* oauth.value.holdsToken(server) : holds;
          return {
            name: server.name,
            summary: summaries.get(server.name) ?? "",
            ...(server.transport.type === "http" && server.transport.gateway !== undefined
              ? { gatewayManaged: true }
              : {}),
            ...(icon === undefined ? {} : { icon }),
            ...(unavailable === undefined ? {} : { unavailable }),
            signIn:
              signIn === "signedIn" && stillHolds
                ? ("signed-in" as const)
                : signIn === "signedIn" || signIn === "signedOut"
                  ? ("signed-out" as const)
                  : signIn === "unreachable" || signIn === "untrustedCertificate"
                    ? ("unreachable" as const)
                    : ("no-sign-in" as const),
            ...(signIn === "untrustedCertificate"
              ? { unreachableReason: "untrusted-certificate" as const }
              : {}),
          };
        }),
      { concurrency: 4 },
    );
    return { enabled, servers: listed, ...(projectId === undefined ? {} : { projectId }) };
  });

  /** A server T3 may sign in to for the gateway right now. */
  const gatewayServer = Effect.fn("McpSignIn.gatewayServer")(function* (
    input: McpGatewayServerInput,
  ) {
    const name = input.server;
    const { enabled, servers, switchedOn } = yield* serversFor(input);
    const server = servers.find((candidate) => candidate.name === name);
    if (server === undefined) return yield* notConfigured(input);
    const unavailable = unavailableReason(enabled, switchedOn, server);
    if (gatewayDenial !== undefined) return yield* fail(name, gatewayDenial);
    if (unavailable !== undefined || Option.isNone(oauth)) {
      return yield* fail(name, `CCode can't sign ${name} in for the gateway.`);
    }
    return { server, oauth: oauth.value };
  });

  const settingsSignInScope = (server: ResolvedMcpServer, projectId: ProjectId | null) =>
    signInScope(server, projectId, (current) =>
      Effect.succeed(
        originProjectId(current, projectId, server.name) === projectId &&
          server.transport.type === "http" &&
          gatewayStillAllows(
            current,
            { projectId },
            { name: server.name, transport: server.transport },
          ),
      ),
    );

  const gatewaySignInStart = Effect.fn("McpSignIn.gatewaySignInStart")(function* (
    input: McpGatewayServerInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    const { authorizationUrl } = yield* client
      .start(server, settingsSignInScope(server, input.projectId ?? null))
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    return { authorizationUrl };
  });

  const gatewaySignInComplete = Effect.fn("McpSignIn.gatewaySignInComplete")(function* (
    input: McpGatewaySignInCompleteInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    yield* client
      .complete(server, input.callbackUrl, settingsSignInScope(server, input.projectId ?? null))
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    yield* signedIn(input.server, input);
    // Live sessions offered the server connect it now, as after a thread's own sign-in. Each is
    // best effort: one that can't still picks the sign-in up when it next opens.
    if (Option.isSome(gateway)) {
      const threads = yield* gateway.value.threadsOffering(input.server);
      yield* Effect.forEach(
        threads,
        (threadId) =>
          threadManagement.getThreadRecords(threadId, ["providerThreads"]).pipe(
            Effect.flatMap((records) =>
              Effect.forEach(
                records.providerThreads.filter((thread) => thread.providerSessionId != null),
                // Each on its own: one session that can't reconnect doesn't hold the rest back.
                (thread) =>
                  Effect.gen(function* () {
                    // Only a session whose server this grant serves: a project's same-named
                    // server at another address or client is left alone.
                    const candidate = yield* gateway.value.signInTarget(
                      threadId,
                      thread.providerInstanceId,
                      input.server,
                    );
                    if (candidate === undefined || !(yield* client.holdsToken(candidate))) return;
                    yield* connectSignedIn({
                      threadId,
                      providerThreadId: thread.id,
                      server: input.server,
                    });
                  }).pipe(Effect.ignoreCause),
                { discard: true },
              ),
            ),
            Effect.ignoreCause,
          ),
        { discard: true },
      );
    }
    return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
  });

  /**
   * Every config that can share this server's grant. `excludedScope` leaves out the one being
   * removed: a project, or `null` for the environment.
   */
  const sharedGrantConfigs = Effect.fn("McpSignIn.sharedGrantConfigs")(function* (
    current: ServerSettingsValue,
    name: string,
    transport: McpServerTransport,
    excludedScope?: McpGatewaySignOutInput["removingFrom"],
  ) {
    if (transport.type !== "http" || Option.isNone(oauth)) return [];
    const candidates = [
      excludedScope === null ? undefined : current.mcpServers[name],
      ...Object.entries(current.projectSettingsOverrides).map(([id, overrides]) =>
        id === excludedScope ? undefined : overrides.mcpServers?.[name],
      ),
    ].flatMap((entry) =>
      entry?.transport?.type === "http" ? [{ name, transport: entry.transport }] : [],
    );
    if (candidates.length === 0) return [];
    const [target, ...others] = yield* expanded([{ name, transport }, ...candidates]);
    if (target?.transport.type !== "http") return [];
    const upstream = target.transport;
    return others.filter(
      (server) =>
        server.transport.type === "http" &&
        server.transport.url === upstream.url &&
        server.transport.gateway?.native?.grant === upstream.gateway?.native?.grant,
    );
  });

  // The gateway being off doesn't block it: every sign-in needs a way out.
  const gatewaySignOut = Effect.fn("McpSignIn.gatewaySignOut")(function* (
    input: McpGatewaySignOutInput,
  ) {
    const { server: name, removingFrom } = input;
    if (Option.isNone(settings) || Option.isNone(oauth)) {
      return yield* fail(name, "This environment's sign-ins aren't available.");
    }
    const current = yield* settings.value.getSettings.pipe(
      Effect.mapError(() => fail(name, "Couldn't read this environment's settings.")),
    );
    const projectId = (removingFrom === undefined ? input.projectId : removingFrom) ?? null;
    const transport =
      projectId === null
        ? current.mcpServers[name]?.transport
        : current.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport;
    if (transport === undefined) return yield* notConfigured(input);
    const [server] = yield* expanded([{ name, transport }]);
    if (server === undefined) return yield* fail(name, `Couldn't resolve ${name}.`);
    const removal =
      removingFrom === undefined
        ? oauth.value.signOut(server, projectId)
        : oauth.value.pruneGrant(
            server,
            yield* sharedGrantConfigs(current, name, transport, removingFrom),
            projectId,
          );
    yield* removal.pipe(
      Effect.tap((removed) =>
        removed !== undefined && Option.isSome(gateway)
          ? gateway.value.grantRemoved(removed)
          : Effect.void,
      ),
      Effect.uninterruptible,
      Effect.mapError((error) => fail(name, error.detail)),
    );
  });

  /**
   * The underlying failure, kept in diagnostics: the error agents get is a wire error, which
   * carries only its sanitized detail.
   */
  const signOutFailed = (
    server: string,
    stage: "before-save" | "after-save",
    cause: McpClientOAuth.McpClientOAuthError,
  ) => Effect.logWarning("mcp-sign-in.sign-out-failed", { server, stage, cause });

  const beforeServerSaved = Effect.fn("McpSignIn.beforeServerSaved")(function* (input: {
    readonly current: ServerSettingsValue;
    readonly name: string;
    readonly next: McpServerProjectOverride | null;
  }) {
    const transport = input.next?.transport;
    if (Option.isNone(oauth) || transport?.type !== "http") return;
    const [added] = yield* expanded([{ name: input.name, transport }]);
    if (added === undefined) return;
    const retainFor = yield* sharedGrantConfigs(input.current, input.name, transport);
    yield* oauth.value.pruneGrant(added, retainFor).pipe(
      Effect.tapError((error) => signOutFailed(input.name, "before-save", error)),
      Effect.mapError((error) =>
        fail(input.name, `Couldn't clear an old sign-in for this address: ${error.detail}`),
      ),
    );
  });

  const releaseUnusedGrant = Effect.fn("McpSignIn.releaseUnusedGrant")(function* (input: {
    readonly current: ServerSettingsValue;
    readonly name: string;
    readonly projectId: ProjectId | null;
    readonly previous: McpServerProjectOverride | undefined;
    readonly next: McpServerProjectOverride | undefined;
  }) {
    const before = input.previous?.transport;
    const after = input.next?.transport;
    if (Option.isNone(oauth) || before?.type !== "http") return;
    const [previous, replacement] = yield* expanded([
      { name: input.name, transport: before },
      ...(after === undefined ? [] : [{ name: input.name, transport: after }]),
    ]);
    if (previous === undefined) return;
    if (
      input.previous?.enabled === input.next?.enabled &&
      Equal.equals(previous.transport, replacement?.transport)
    )
      return;
    const retainFor = yield* sharedGrantConfigs(input.current, input.name, before);
    const removed = yield* oauth.value.pruneGrant(previous, retainFor, input.projectId).pipe(
      Effect.tapError((error) => signOutFailed(input.name, "after-save", error)),
      Effect.mapError((error) =>
        fail(input.name, `Saved, but CCode couldn't sign out of the old address: ${error.detail}`),
      ),
    );
    if (removed !== undefined && Option.isSome(gateway)) yield* gateway.value.grantRemoved(removed);
  });

  const settingsWriteHooks = Effect.fn("McpSignIn.settingsWriteHooks")(
    (patch: ServerSettingsPatch): Effect.Effect<ServerSettings.SettingsWriteHooks | undefined> =>
      Effect.sync(() => {
        if (
          Option.isNone(oauth) ||
          (patch.mcpServers === undefined && patch.projectSettingsOverrides === undefined)
        ) {
          return undefined;
        }
        const projects = Object.keys(patch.projectSettingsOverrides ?? {}).map((id) =>
          ProjectId.make(id),
        );
        const changes = (previous: ServerSettingsValue, next: ServerSettingsValue) => {
          const scopes = patch.mcpServers === undefined ? projects : [null, ...projects];
          return scopes.flatMap((projectId) => {
            const entries = (value: ServerSettingsValue) =>
              projectId === null
                ? value.mcpServers
                : (value.projectSettingsOverrides[projectId]?.mcpServers ?? {});
            const before = entries(previous);
            const after = entries(next);
            return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((name) =>
              Equal.equals(before[name], after[name])
                ? []
                : [{ projectId, name, previous: before[name], next: after[name] }],
            );
          });
        };
        const toSettingsError = (settingsPath: string) => (error: ProviderMcpSignInError) =>
          new ServerSettingsError({
            settingsPath,
            operation: "remove-secret",
            cause: error.detail,
          });
        return {
          beforeSave: (current, next, settingsPath) =>
            Effect.forEach(
              changes(current, next),
              (entry) => beforeServerSaved({ current, name: entry.name, next: entry.next ?? null }),
              { discard: true },
            ).pipe(Effect.mapError(toSettingsError(settingsPath))),
          afterSave: (previous, current, settingsPath) =>
            Effect.validate(
              changes(previous, current),
              (entry) => releaseUnusedGrant({ current, ...entry }),
              { discard: true },
            ).pipe(Effect.mapError(([first]) => toSettingsError(settingsPath)(first))),
        };
      }),
  );

  const announceSavedServer = Effect.fn("McpSignIn.announceSavedServer")(function* (input: {
    readonly current: ServerSettingsValue;
    readonly threadId: ThreadId | undefined;
    readonly name: string;
    readonly next: McpServerProjectOverride | undefined;
  }) {
    const after = input.next?.transport;
    if (input.threadId === undefined || after?.type !== "http" || Option.isNone(oauth)) return;
    if (gatewayDenial !== undefined) return;
    // The server this thread reaches under that name, a project's own one included: only the one
    // just saved is announced.
    const read = yield* projections.getThreadShell(input.threadId).pipe(Effect.option);
    if (Option.isNone(read)) return;
    const candidate = gatewayCandidate(input.current, read.value, input.name);
    if (candidate?.transport.type !== "http" || candidate.transport.url !== after.url) return;
    const [server] = yield* expanded([candidate]);
    if (
      server?.transport.type !== "http" ||
      parseCredentialDestination(server.transport.url) === undefined ||
      (yield* oauth.value.holdsToken(server))
    ) {
      return;
    }
    const status = yield* oauth.value
      .status(server)
      .pipe(Effect.timeoutOption(GATEWAY_STATUS_WAIT), Effect.map(Option.getOrUndefined));
    if (status === "signedOut") yield* notices.announce(input.threadId, input.name, true);
  });

  const saveServer = Effect.fn("McpSignIn.saveServer")(function* (input: SaveServerInput) {
    if (Option.isNone(settings)) {
      return yield* fail(input.name, "This environment's settings aren't available.");
    }
    const service = settings.value;
    if (input.projectId !== undefined) {
      const project = Option.isNone(projects)
        ? Option.none()
        : yield* projects.value
            .getShell(input.projectId)
            .pipe(Effect.mapError(() => fail(input.name, "Couldn't read the project.")));
      if (Option.isNone(project) || project.value.archivedAt != null) {
        return yield* fail(input.name, "The destination project was not found.");
      }
    }
    const entryOf = (current: ServerSettingsValue) => {
      const entries =
        input.projectId === undefined
          ? current.mcpServers
          : (current.projectSettingsOverrides[input.projectId]?.mcpServers ?? {});
      return Object.hasOwn(entries, input.name) ? entries[input.name] : undefined;
    };
    return yield* Effect.gen(function* () {
      let previous: McpServerProjectOverride | undefined;
      const saved = yield* service.changeMcpServer(
        input.projectId,
        (current) =>
          Effect.gen(function* () {
            previous = entryOf(current);
            yield* beforeServerSaved({ current, name: input.name, next: input.config });
            return {
              name: input.name,
              server: input.config,
              ...(input.projectId === undefined && input.eager !== undefined
                ? { eager: input.eager }
                : {}),
            };
          }),
        (current) =>
          releaseUnusedGrant({
            current,
            name: input.name,
            projectId: input.projectId ?? null,
            previous,
            next: entryOf(current),
          }),
      );
      yield* announceSavedServer({
        current: saved,
        threadId: input.threadId,
        name: input.name,
        next: entryOf(saved),
      });
      return saved;
    }).pipe(Effect.uninterruptible);
  });

  return McpSignIn.of({
    start,
    complete,
    gatewayServers,
    serverIcons,
    gatewaySignInStart,
    gatewaySignInComplete,
    gatewaySignOut,
    saveServer,
    settingsWriteHooks,
  });
});

export const layer = Layer.effect(McpSignIn, make);
