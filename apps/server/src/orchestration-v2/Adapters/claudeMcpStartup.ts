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

/** A process's last known status of a server, on the count that orders every process's evidence. */
interface Observation {
  readonly status: McpServerStatus["status"];
  /** When the process got this status, as far as it is known: never later for a connection. */
  readonly at: number;
  readonly seenAt: number;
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
    { readonly openedAt: number; readonly observed: Map<string, Observation> }
  >();
  const processOf = (query: Query) => {
    const known = processes.get(query);
    if (known !== undefined) return known;
    const opened = { openedAt: ++count, observed: new Map<string, Observation>() };
    processes.set(query, opened);
    return opened;
  };
  /** Records a status and returns when the process got it. */
  const observe = (query: Query, { name, status }: Pick<McpServerStatus, "name" | "status">) => {
    const { openedAt, observed } = processOf(query);
    const previous = observed.get(name);
    const seenAt = ++count;
    const at =
      previous === undefined
        ? openedAt
        : previous.status === status
          ? previous.at
          : status === "connected"
            ? previous.seenAt
            : seenAt;
    observed.set(name, { status, at, seenAt });
    return at;
  };
  const restart = (query: Query, name: string) => {
    const at = ++count;
    processOf(query).observed.set(name, { status: "pending", at, seenAt: at });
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

  /** After a sign-in through this process: one to a user-wide server serves every project. */
  const signedIn = Effect.fn("ClaudeMcpStartup.signedIn")(function* (query: Query, server: string) {
    const at = restart(query, server);
    const status = (yield* readStatuses(query)).find(({ name }) => name === server);
    if (status === undefined || originOf(status) !== "user") return;
    signedInAt.set(server, at);
    yield* sessions.clearStartupFailures((failure) => isShared(failure) && failure.name === server);
  });

  /** Whether the turn's result should read the settled status of the servers init listed. */
  const needsCheck = Effect.fn("ClaudeMcpStartup.needsCheck")(function* (
    query: Query,
    servers: ReadonlyArray<{ readonly name: string; readonly status: string }>,
  ) {
    const { openedAt, observed } = processOf(query);
    // Init doesn't say where a server is defined, so only the status can clear a shared notice.
    const shared = new Set(
      (yield* sessions.startupFailures).filter(isShared).map(({ name }) => name),
    );
    const mayRecover = (server: string) => {
      const last = observed.get(server);
      return (
        (last !== undefined && last.status !== "connected") ||
        (last?.at ?? openedAt) > (failedAt.get(server) ?? 0)
      );
    };
    return servers.some(
      (server) =>
        (server.status === "pending" ||
          server.status === "needs-auth" ||
          // A server T3 relays fails when T3 must sign it in again.
          server.status === "failed" ||
          (server.status === "connected" && shared.has(server.name) && mayRecover(server.name))) &&
        // claude.ai connectors the user never connected need a sign-in too.
        !server.name.startsWith("claude.ai "),
    );
  });

  const missedSignIn = (query: Query, status: McpServerStatus) =>
    status.status === "needs-auth" &&
    originOf(status) === "user" &&
    observe(query, status) < (signedInAt.get(status.name) ?? 0);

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
    for (const { name } of missed) restart(query, name);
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
      const at = observe(query, status);
      if (status.status === "connected") {
        if (origin === "user") {
          const failed = failedAt.get(name) ?? 0;
          if (at <= failed) continue;
          // The user signed in outside CCode, or in a browser page that finished it.
          if (failed > (signedInAt.get(name) ?? 0)) signedInAt.set(name, at);
        }
        yield* sessions.reportStartup(threadId, instanceId, name, null, origin);
        continue;
      }
      if (status.status !== "needs-auth" && status.status !== "failed") continue;
      // Left disconnected since a sign-in this process missed, which says nothing about it.
      if (missedSignIn(query, status)) continue;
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

  return { needsCheck, report, signedIn };
};
