import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderInstanceId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";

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

/**
 * Reports the MCP servers a Claude process couldn't start. Claude keeps one sign-in per config
 * home for a user-wide server, but a process goes on asking for it until it reconnects, so one
 * that missed a sign-in made elsewhere reconnects that server once, between turns.
 */
export const makeClaudeMcpStartup = (options: {
  readonly instanceId: ProviderInstanceId;
  readonly sessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly t3Server: string;
  readonly isTurnedOff: (server: string) => Effect.Effect<boolean>;
  readonly gatewaySignInRequired: (threadId: ThreadId, server: string) => Effect.Effect<boolean>;
}) => {
  const { instanceId, sessions } = options;
  let signInCount = 0;
  const lastSignIn = new Map<string, number>();
  const processes = new WeakMap<
    Query,
    {
      readonly openedAt: number;
      readonly reconnectedAt: Map<string, number>;
      /** Servers whose connection already counted as a sign-in. */
      readonly connected: Set<string>;
    }
  >();
  const processOf = (query: Query) => {
    const known = processes.get(query);
    if (known !== undefined) return known;
    const opened = {
      openedAt: signInCount,
      reconnectedAt: new Map<string, number>(),
      connected: new Set<string>(),
    };
    processes.set(query, opened);
    return opened;
  };
  const signedIn = (server: string) => {
    signInCount += 1;
    lastSignIn.set(server, signInCount);
  };
  const sharedFailures = sessions.startupFailures.pipe(
    Effect.map(
      (failures) =>
        new Set(
          failures.flatMap((failure) =>
            failure.instanceId === instanceId &&
            failure.definedBy === "agent" &&
            failure.projectId === null
              ? [failure.name]
              : [],
          ),
        ),
    ),
  );
  const readStatuses = (query: Query) =>
    query.mcpServerStatus.pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.succeed<ReadonlyArray<McpServerStatus>>([]),
      }),
      Effect.orElseSucceed((): ReadonlyArray<McpServerStatus> => []),
    );

  /** Whether the turn's result should read the settled status of the servers init listed. */
  const needsCheck = Effect.fn("ClaudeMcpStartup.needsCheck")(function* (
    query: Query,
    servers: ReadonlyArray<{ readonly name: string; readonly status: string }>,
  ) {
    processOf(query);
    // Init doesn't say where a server is defined, so only the status can clear a shared notice.
    const shared = yield* sharedFailures;
    return servers.some(
      (server) =>
        (server.status === "pending" ||
          server.status === "needs-auth" ||
          // A server T3 relays fails when T3 must sign it in again.
          server.status === "failed" ||
          (server.status === "connected" && shared.has(server.name))) &&
        // claude.ai connectors the user never connected need a sign-in too.
        !server.name.startsWith("claude.ai "),
    );
  });

  const reconnectSignedIn = Effect.fn("ClaudeMcpStartup.reconnectSignedIn")(function* (
    query: Query,
    statuses: ReadonlyArray<McpServerStatus>,
  ) {
    const process = processOf(query);
    const missed = yield* Effect.filter(
      statuses.filter(
        (status) =>
          status.status === "needs-auth" &&
          originOf(status) === "user" &&
          (lastSignIn.get(status.name) ?? 0) >
            (process.reconnectedAt.get(status.name) ?? process.openedAt),
      ),
      ({ name }) => Effect.map(options.isTurnedOff(name), (off) => !off),
    );
    if (missed.length === 0) return statuses;
    for (const { name } of missed) process.reconnectedAt.set(name, signInCount);
    yield* Effect.forEach(
      missed,
      ({ name }) =>
        query.reconnectMcpServer(name).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
    const settled = yield* readStatuses(query);
    return settled.length === 0 ? statuses : settled;
  });

  /** Returns whether a server was still connecting, so a later result has to look again. */
  const report = Effect.fn("ClaudeMcpStartup.report")(function* (
    query: Query,
    { threadId, providerThreadId }: { threadId: ThreadId; providerThreadId: ProviderThreadId },
  ) {
    const statuses = yield* reconnectSignedIn(query, yield* readStatuses(query));
    const { connected } = processOf(query);
    for (const status of statuses) {
      if (status.scope === "claudeai" || status.name === options.t3Server) continue;
      const origin = originOf(status);
      if (status.status === "connected") {
        // The user may have signed in outside CCode, or in a browser page that finished it.
        if (
          origin === "user" &&
          !connected.has(status.name) &&
          (yield* sharedFailures).has(status.name)
        ) {
          signedIn(status.name);
        }
        connected.add(status.name);
        yield* sessions.reportStartup(threadId, instanceId, status.name, null, origin);
        continue;
      }
      if (status.status !== "needs-auth" && status.status !== "failed") continue;
      connected.delete(status.name);
      const signIn =
        status.status === "needs-auth" ||
        (yield* options.gatewaySignInRequired(threadId, status.name));
      yield* sessions.reportStartup(
        threadId,
        instanceId,
        status.name,
        { canDisable: true, ...(signIn ? { signIn: { threadId, providerThreadId } } : {}) },
        origin,
      );
    }
    return statuses.some((status) => status.status === "pending");
  });

  return { needsCheck, report, signedIn };
};
