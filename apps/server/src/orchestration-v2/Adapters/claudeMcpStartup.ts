import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderInstanceId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ClaudeAgentSdkQuerySession } from "./ClaudeAdapterSupport.ts";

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

/** A process's status of a server, dated on the count that orders every process's evidence. */
interface Observation {
  readonly status: string;
  /** When a connection was made at the earliest, or a failure was found at the latest. */
  readonly at: number;
  /** When a connection was made at the latest. */
  readonly madeBy: number;
  readonly seenAt: number;
  /** Connected at some point since the process last started connecting. */
  readonly held: boolean;
}

/**
 * Reports the MCP servers a Claude process couldn't start. Processes share one sign-in to a
 * user-wide server, but each keeps its last status: one that missed a sign-in reconnects once,
 * and only a connection made after the latest failure says the sign-in works again.
 */
export const makeClaudeMcpStartup = (options: {
  readonly instanceId: ProviderInstanceId;
  readonly sessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly t3Server: string;
  readonly isTurnedOff: (server: string) => Effect.Effect<boolean>;
  readonly gatewaySignInRequired: (threadId: ThreadId, server: string) => Effect.Effect<boolean>;
}) => {
  const { instanceId, sessions } = options;
  let count = 0;
  const signedInAt = new Map<string, number>();
  const failedAt = new Map<string, number>();
  const processes = new WeakMap<
    Query,
    {
      readonly openedAt: number;
      readonly observed: Map<string, Observation>;
      readonly reconnectedAt: Map<string, number>;
    }
  >();
  const processOf = (query: Query) => {
    const known = processes.get(query);
    if (known !== undefined) return known;
    const opened = {
      openedAt: ++count,
      observed: new Map<string, Observation>(),
      reconnectedAt: new Map<string, number>(),
    };
    processes.set(query, opened);
    return opened;
  };
  const observe = (
    query: Query,
    { name, status }: { readonly name: string; readonly status: string },
  ): Observation => {
    const { openedAt, observed } = processOf(query);
    const last = observed.get(name);
    const seenAt = ++count;
    const connected = status === "connected";
    const next: Observation =
      last === undefined
        ? { status, at: openedAt, madeBy: openedAt, seenAt, held: connected }
        : last.status === status
          ? { ...last, seenAt }
          : {
              status,
              // An attempt's failure dates from its start; a lost connection, from now.
              at: connected ? last.seenAt : last.status === "pending" ? last.at : seenAt,
              madeBy: seenAt,
              seenAt,
              held: connected || last.held,
            };
    observed.set(name, next);
    return next;
  };
  const restart = (query: Query, name: string) => {
    const at = ++count;
    processOf(query).observed.set(name, {
      status: "pending",
      at,
      madeBy: at,
      seenAt: at,
      held: false,
    });
    return at;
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

  /** A browser on this machine can finish this sign-in without CCode hearing of it. */
  const signInStarted = (query: Query, server: string) => {
    observe(query, { name: server, status: "needs-auth" });
  };

  /** After a sign-in through this process: one to a user-wide server serves every project. */
  const signedIn = Effect.fn("ClaudeMcpStartup.signedIn")(function* (query: Query, server: string) {
    const at = restart(query, server);
    const status = (yield* readStatuses(query)).find(({ name }) => name === server);
    if (status === undefined) return;
    observe(query, status);
    if (originOf(status) !== "user") return;
    signedInAt.set(server, at);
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
    const observed = servers.map((server) => ({ ...server, ...observe(query, server) }));
    return observed.some(
      (server) =>
        (server.status === "pending" ||
          server.status === "needs-auth" ||
          // A server T3 relays fails when T3 must sign it in again.
          server.status === "failed" ||
          (server.status === "connected" &&
            shared.has(server.name) &&
            server.madeBy > (failedAt.get(server.name) ?? 0))) &&
        // claude.ai connectors the user never connected need a sign-in too.
        !server.name.startsWith("claude.ai "),
    );
  });

  /**
   * Whether one reconnect could settle what this process can't know: that a sign-in came after
   * its failure, or that the connection it lost is the only thing wrong.
   */
  const mayReconnect = (query: Query, status: McpServerStatus) => {
    if (status.status !== "needs-auth" || originOf(status) !== "user") return false;
    const { at, held } = observe(query, status);
    const signedIn = signedInAt.get(status.name) ?? 0;
    const tried = processOf(query).reconnectedAt.get(status.name);
    return at < signedIn || (held && (tried === undefined || tried < signedIn));
  };

  /** Tries those reconnects and reads what came of them. */
  const reconnectSignedIn = Effect.fn("ClaudeMcpStartup.reconnectSignedIn")(function* (
    query: Query,
    statuses: ReadonlyArray<McpServerStatus>,
    wait: number,
  ) {
    const missed = yield* Effect.filter(
      statuses.filter((status) => mayReconnect(query, status)),
      ({ name }) => Effect.map(options.isTurnedOff(name), (off) => !off),
    );
    if (missed.length === 0) return statuses;
    for (const { name } of missed) {
      processOf(query).reconnectedAt.set(name, restart(query, name));
    }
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
      const { at, madeBy } = observe(query, status);
      const signedIn = signedInAt.get(name) ?? 0;
      if (status.status === "connected") {
        if (origin === "user") {
          const failed = failedAt.get(name) ?? 0;
          if (madeBy <= failed) continue;
          // The user signed in outside CCode, or in a browser page that finished it.
          if (failed > signedIn) signedInAt.set(name, madeBy);
          // Made before or after the failure: the process that failed finds out by reconnecting.
          if (at <= failed) continue;
        }
        yield* sessions.reportStartup(threadId, instanceId, name, null, origin);
        continue;
      }
      if (status.status !== "needs-auth" && status.status !== "failed") continue;
      // Left disconnected since a sign-in this process missed, which says nothing about it.
      if (status.status === "needs-auth" && origin === "user" && at < signedIn) continue;
      const signIn =
        status.status === "needs-auth" || (yield* options.gatewaySignInRequired(threadId, name));
      if (origin === "user" && signIn) failedAt.set(name, Math.max(failedAt.get(name) ?? 0, at));
      yield* sessions.reportStartup(
        threadId,
        instanceId,
        name,
        { canDisable: true, ...(signIn ? { signIn: { threadId, providerThreadId } } : {}) },
        origin,
      );
    }
    return statuses.some((status) => status.status === "pending");
  });

  return { needsCheck, report, signInStarted, signedIn };
};
