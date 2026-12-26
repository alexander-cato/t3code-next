import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";

import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ClaudeAgentSdkQuerySession } from "./ClaudeAdapterSupport.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";

type Query = Pick<ClaudeAgentSdkQuerySession, "mcpServerStatus" | "reconnectMcpServer">;

const USER_SCOPES = new Set(["user", "managed", "enterprise"]);
const PROJECT_SCOPES = new Set(["project", "local"]);

const originOf = ({ scope }: McpServerStatus) =>
  scope === undefined
    ? undefined
    : USER_SCOPES.has(scope)
      ? ("user" as const)
      : PROJECT_SCOPES.has(scope)
        ? ("project" as const)
        : undefined;

/** What a result's report may hold its turn for, reconnects included. */
const REPORT_WAIT_MS = 2_000;

/** One process's connection to a server, dated on a count shared by every process. */
interface Connection {
  openedAt: number;
  /** When it was last known to need a sign-in; a connection seen after that was reopened. */
  brokenAt: number | undefined;
}

/**
 * Reports the MCP servers a Claude process couldn't start. Processes share one sign-in to a
 * user-wide server, but each keeps the connection it opened. So a notice clears only on a sign-in
 * or a connection newer than the latest failure, and a connection that fails but is older than
 * the last good one reconnects once before it counts as a failure.
 */
export const makeClaudeMcpStartup = (options: {
  readonly instanceId: ProviderInstanceId;
  readonly sessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly t3Server: string;
  readonly currentSettings?: Effect.Effect<
    import("@t3tools/contracts/settings").ServerSettings | undefined
  >;
  readonly isTurnedOff: (server: string) => Effect.Effect<boolean>;
  readonly gatewaySignInRequired: (threadId: ThreadId, server: string) => Effect.Effect<boolean>;
}) => {
  const { instanceId, sessions } = options;
  let count = 0;
  /** Per server: the newest sign-in or connection known to have worked, and the newest failure. */
  const goodAt = new Map<string, number>();
  const failedAt = new Map<string, number>();
  const processes = new WeakMap<
    Query,
    { readonly openedAt: number; readonly connections: Map<string, Connection> }
  >();
  const processOf = (query: Query) => {
    const known = processes.get(query);
    if (known !== undefined) return known;
    const opened = { openedAt: ++count, connections: new Map<string, Connection>() };
    processes.set(query, opened);
    return opened;
  };
  const connectionOf = (query: Query, name: string) => {
    const { openedAt, connections } = processOf(query);
    const known = connections.get(name);
    if (known !== undefined) return known;
    const connection: Connection = { openedAt, brokenAt: undefined };
    connections.set(name, connection);
    return connection;
  };
  const reopen = (query: Query, name: string) => {
    const connection = connectionOf(query, name);
    connection.openedAt = ++count;
    connection.brokenAt = undefined;
  };
  const isOutdated = (query: Query, name: string) =>
    connectionOf(query, name).openedAt < (goodAt.get(name) ?? 0);
  /** Notes a working connection and returns whether it is newer than the latest failure. */
  const sawConnected = (query: Query, name: string) => {
    const connection = connectionOf(query, name);
    if (connection.brokenAt !== undefined) {
      connection.openedAt = connection.brokenAt;
      connection.brokenAt = undefined;
      // It reopened at some point since, so every other process may try again.
      goodAt.set(name, ++count);
    } else if (connection.openedAt > (goodAt.get(name) ?? 0)) {
      goodAt.set(name, connection.openedAt);
    }
    return connection.openedAt > (failedAt.get(name) ?? 0);
  };
  const sawFailure = (query: Query, name: string) => {
    const connection = connectionOf(query, name);
    if (connection.brokenAt === undefined) failedAt.set(name, ++count);
    connection.brokenAt = ++count;
  };
  const isShared = (failure: { instanceId: string; definedBy: string; projectId: unknown }) =>
    failure.instanceId === instanceId &&
    failure.definedBy === "agent" &&
    failure.projectId === null;
  const readStatuses = (query: Query, wait = REPORT_WAIT_MS) =>
    query.mcpServerStatus.pipe(
      Effect.timeoutOrElse({
        duration: wait,
        orElse: () => Effect.succeed<ReadonlyArray<McpServerStatus>>([]),
      }),
      Effect.orElseSucceed((): ReadonlyArray<McpServerStatus> => []),
    );

  /**
   * Before a sign-in, which a browser on this machine can finish without CCode hearing of it:
   * dates the need for one, so a connection seen afterwards counts as reopened.
   */
  const signInStarting = Effect.fn("ClaudeMcpStartup.signInStarting")(function* (
    query: Query,
    server: string,
  ) {
    const status = (yield* readStatuses(query)).find(({ name }) => name === server);
    if (status?.status === "needs-auth" && originOf(status) === "user") sawFailure(query, server);
  });

  /** After a sign-in through this process: one to a user-wide server serves every project. */
  const signedIn = Effect.fn("ClaudeMcpStartup.signedIn")(function* (query: Query, server: string) {
    reopen(query, server);
    const status = (yield* readStatuses(query)).find(({ name }) => name === server);
    if (status === undefined || originOf(status) !== "user") return;
    goodAt.set(server, connectionOf(query, server).openedAt);
    yield* sessions.clearStartupFailures((failure) => isShared(failure) && failure.name === server);
  });

  /** Whether the turn's result should read the settled status of the servers init listed. */
  const needsCheck = Effect.fn("ClaudeMcpStartup.needsCheck")(function* (
    query: Query,
    servers: ReadonlyArray<{ readonly name: string; readonly status: string }>,
  ) {
    processOf(query);
    // Init doesn't say where a server is defined, so only the status can clear a shared notice.
    const shared = new Set(
      (yield* sessions.startupFailures).filter(isShared).map(({ name }) => name),
    );
    const recovered = new Set(
      servers
        .filter(({ name, status }) => status === "connected" && sawConnected(query, name))
        .map(({ name }) => name),
    );
    return servers.some(
      ({ name, status }) =>
        (status === "pending" ||
          status === "needs-auth" ||
          // A server T3 relays fails when T3 must sign it in again.
          status === "failed" ||
          (recovered.has(name) && shared.has(name))) &&
        // claude.ai connectors the user never connected need a sign-in too.
        !name.startsWith("claude.ai "),
    );
  });

  const missedSignIn = (query: Query, status: McpServerStatus) =>
    status.status === "needs-auth" && originOf(status) === "user" && isOutdated(query, status.name);

  /** Reconnects each server whose sign-in this process missed, and reads what came of it. */
  const reconnectSignedIn = Effect.fn("ClaudeMcpStartup.reconnectSignedIn")(function* (
    query: Query,
    statuses: ReadonlyArray<McpServerStatus>,
    wait: number,
  ) {
    const missed = yield* Effect.filter(
      statuses.filter((status) => missedSignIn(query, status)),
      ({ name }) => Effect.map(options.isTurnedOff(name), (off) => !off),
    );
    if (missed.length === 0) return statuses;
    for (const { name } of missed) reopen(query, name);
    const settled = yield* Effect.forEach(
      missed,
      ({ name }) => query.reconnectMcpServer(name).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.andThen(readStatuses(query, wait)), Effect.timeoutOption(wait));
    if (Option.isSome(settled) && settled.value.length > 0) return settled.value;
    // Claude goes on connecting; the next result reads how it ended.
    const names = new Set(missed.map(({ name }) => name));
    return statuses.map((status) =>
      names.has(status.name) ? { ...status, status: "pending" as const } : status,
    );
  });

  /** Returns whether a server was still connecting, so a later result has to look again. */
  const report = Effect.fn("ClaudeMcpStartup.report")(function* (
    query: Query,
    { threadId, providerThreadId }: { threadId: ThreadId; providerThreadId: ProviderThreadId },
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const first = yield* readStatuses(query);
    const left = REPORT_WAIT_MS - ((yield* Clock.currentTimeMillis) - startedAt);
    const statuses = yield* reconnectSignedIn(query, first, Math.max(left, 0));
    for (const status of statuses) {
      if (status.scope === "claudeai" || status.name === options.t3Server) continue;
      const { name } = status;
      const origin = originOf(status);
      if (status.status === "connected") {
        if (origin === "user" && !sawConnected(query, name)) continue;
        yield* sessions.reportStartup(threadId, instanceId, name, null, undefined, origin);
        continue;
      }
      if (status.status !== "needs-auth" && status.status !== "failed") continue;
      // Left disconnected since a sign-in this process missed, which says nothing about it.
      if (missedSignIn(query, status)) continue;
      const signIn =
        status.status === "needs-auth" || (yield* options.gatewaySignInRequired(threadId, name));
      if (origin === "user" && signIn) sawFailure(query, name);
      yield* sessions.reportStartup(
        threadId,
        instanceId,
        name,
        { canDisable: true, ...(signIn ? { signIn: { threadId, providerThreadId } } : {}) },
        yield* options.currentSettings ?? Effect.succeed(undefined),
        origin,
      );
    }
    return statuses.some((status) => status.status === "pending");
  });

  return { needsCheck, report, signInStarting, signedIn };
};
