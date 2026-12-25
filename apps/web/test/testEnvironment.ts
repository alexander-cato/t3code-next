// Environments that run in the test process. The app's own connection runtime connects to them
// through `connectionDriverAtom`, so everything above the wire is real. Each test connects its own
// environment, and a file can connect several.
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  EnvironmentRegistry,
  type ConnectionDriver,
  type EnvironmentConnectionLease,
} from "@t3tools/client-runtime/connection";
import type {
  EnvironmentRpcFailure,
  EnvironmentRpcInput,
  EnvironmentRpcStreamFailure,
  EnvironmentRpcStreamValue,
  EnvironmentRpcSuccess,
  EnvironmentRpcTag,
  EnvironmentStreamRpcTag,
  EnvironmentUnaryRpcTag,
  WsRpcProtocolClient,
} from "@t3tools/client-runtime/rpc";
import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerConfig } from "@t3tools/contracts/server";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";

import { APP_VERSION } from "../src/branding";
import { connectionAtomRuntime, connectionDriverAtom } from "../src/connection/runtime";
import { appAtomRegistry } from "../src/rpc/atomRegistry";
import { serverEnvironment } from "../src/state/server";
import { environmentSession } from "../src/state/session";
import { environmentShell } from "../src/state/shell";

const AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const CODEX = ProviderInstanceId.make("codex");

/** Answers one RPC method the way its server handler does. */
export type RpcAnswer<TTag extends EnvironmentRpcTag> = TTag extends EnvironmentUnaryRpcTag
  ? (
      input: EnvironmentRpcInput<TTag>,
    ) => Effect.Effect<EnvironmentRpcSuccess<TTag>, EnvironmentRpcFailure<TTag>>
  : TTag extends EnvironmentStreamRpcTag
    ? (
        input: EnvironmentRpcInput<TTag>,
      ) => Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>
    : never;
/** What the environment answers, by RPC method. Others stay pending, like a busy server. */
export type TestEnvironmentAnswers = { readonly [TTag in EnvironmentRpcTag]?: RpcAnswer<TTag> };

export interface TestEnvironmentOptions {
  readonly capabilities?: Partial<ServerConfig["environment"]["capabilities"]>;
  /** What this client may do there. Defaults to a standard client. */
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly answers?: TestEnvironmentAnswers;
}

export interface TestEnvironment extends AsyncDisposable {
  readonly environmentId: EnvironmentId;
  /** Sends the environment's current threads to the app. */
  readonly publishThreads: (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => void;
}

/** Server state that a subscription sends now and on each change. `null` has nothing to send yet. */
export function liveValue<A>(initial: A | null) {
  const ref = Effect.runSync(SubscriptionRef.make(initial));
  return {
    get: () => SubscriptionRef.getUnsafe(ref),
    set: (value: A) => Effect.runSync(SubscriptionRef.set(ref, value)),
    changes: SubscriptionRef.changes(ref).pipe(
      Stream.filter((value): value is NonNullable<typeof value> => value !== null),
    ),
  };
}

/** An answer the environment is still working on, until `settle` says how it ends. */
export function pendingAnswer<A, E = never>() {
  const { promise, resolve } = Promise.withResolvers<Effect.Effect<A, E>>();
  return { answer: Effect.flatten(Effect.promise(() => promise)), settle: resolve };
}

/** A thread as the environment lists it: idle and empty unless `overrides` say otherwise. */
export function threadShell(
  overrides: Partial<OrchestrationV2ThreadShell> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  },
): OrchestrationV2ThreadShell {
  return {
    title: "Thread",
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: overrides.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

/** The detail behind a thread's shell, with nothing in it but `parts`. */
export function threadProjection(
  shell: OrchestrationV2ThreadShell,
  parts: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: shell.createdAt,
      updatedAt: shell.updatedAt,
      archivedAt: null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: shell.updatedAt,
    ...parts,
  };
}

const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["bearer-access-token"],
  sessionCookieName: "t3_session",
};
const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
const serverConfig = (
  environmentId: EnvironmentId,
  capabilities: TestEnvironmentOptions["capabilities"],
) =>
  decodeServerConfig({
    environment: {
      environmentId,
      label: environmentId,
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: APP_VERSION,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: { repositoryIdentity: true, ...capabilities },
    },
    auth,
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {},
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  });

const baseUrl = (environmentId: EnvironmentId) => `https://${environmentId}.test`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Host {
  readonly session: EnvironmentConnectionLease["session"];
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}
const hosts = new Map<EnvironmentId, Host>();

const driver: ConnectionDriver["Service"] = {
  connect: (entry) => {
    const { environmentId, label } = entry.target;
    const host = hosts.get(environmentId);
    if (host === undefined) return Effect.never;
    return Effect.succeed({
      prepared: {
        environmentId,
        label,
        httpBaseUrl: baseUrl(environmentId),
        socketUrl: baseUrl(environmentId).replace(/^http/, "ws"),
        httpAuthorization: null,
        target: entry.target,
      },
      session: host.session,
      refusedRouteIds: [],
    });
  },
  preflight: () => Effect.succeed("ready"),
  checkHost: () => Effect.succeed("answered"),
};

const networkFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
  const host = [...hosts].find(([environmentId]) => url.origin === baseUrl(environmentId))?.[1];
  if (host !== undefined) {
    return url.pathname === "/api/auth/session"
      ? json({
          authenticated: true,
          auth,
          scopes: host.scopes,
          sessionMethod: "bearer-access-token",
          expiresAt: "2099-01-01T00:00:00.000Z",
        })
      : // Snapshot endpoints fall back to the socket.
        json({}, 404);
  }
  // The dev server is not an environment. A refusal would have the app ask again every few seconds.
  return url.origin === window.location.origin && /^\/(api|oauth|\.well-known)\//.test(url.pathname)
    ? new Promise<Response>((_, reject) => {
        const signal = input instanceof Request ? input.signal : init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })
    : networkFetch(input, init);
};

appAtomRegistry.set(connectionDriverAtom, driver);
appAtomRegistry.mount(connectionAtomRuntime);

async function environmentRegistry() {
  return vi.waitFor(() => {
    const runtime = AsyncResult.getOrThrow(appAtomRegistry.get(connectionAtomRuntime));
    return Context.get(runtime, EnvironmentRegistry.EnvironmentRegistry);
  });
}

let connected = 0;

/** Connects the app to a new environment until disposed, once its threads have arrived. */
export async function connectTestEnvironment({
  capabilities,
  scopes = AuthStandardClientScopes,
  projects = [],
  threads = [],
  answers = {},
}: TestEnvironmentOptions = {}): Promise<TestEnvironment> {
  const environmentId = EnvironmentId.make(`test-environment-${++connected}`);
  const config = serverConfig(environmentId, capabilities);
  let snapshotSequence = 0;
  const shellItem = (
    current: ReadonlyArray<OrchestrationV2ThreadShell>,
  ): OrchestrationV2ShellStreamItem => ({
    kind: "snapshot",
    snapshot: {
      schemaVersion: 1,
      snapshotSequence: ++snapshotSequence,
      projects: [...projects],
      threads: [...current],
      archivedThreads: [],
    },
  });
  const shell = liveValue(shellItem(threads));
  const subscribeServerConfig = () =>
    Stream.make({ version: 1 as const, type: "snapshot" as const, config }).pipe(
      Stream.concat(Stream.never),
    );
  const defaults: TestEnvironmentAnswers = {
    [WS_METHODS.subscribeServerConfig]: subscribeServerConfig,
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
      shell.changes.pipe(
        Stream.flatMap((item) => Stream.make(item, { kind: "synchronized" as const })),
      ),
  };
  const client: Record<string, unknown> = {};
  for (const [method, rpc] of WsRpcGroup.requests) {
    client[method] = RpcSchema.isStreamSchema(rpc.successSchema)
      ? () => Stream.never
      : () => Effect.never;
  }
  Object.assign(client, defaults, answers);
  hosts.set(environmentId, {
    scopes,
    session: {
      client: client as unknown as WsRpcProtocolClient,
      initialConfig: Effect.succeed(config),
      subscribeServerConfig,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    },
  });

  await using stack = new AsyncDisposableStack();
  const registry = await environmentRegistry();
  const connectionId = `bearer:${environmentId}`;
  stack.defer(async () => {
    await Effect.runPromise(Effect.ignore(registry.remove(environmentId)));
    hosts.delete(environmentId);
  });
  await Effect.runPromise(
    registry.register(
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({ environmentId, label: environmentId, connectionId }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: environmentId,
          httpBaseUrl: baseUrl(environmentId),
          wsBaseUrl: baseUrl(environmentId).replace(/^http/, "ws"),
        }),
        credential: new BearerConnectionCredential({ token: "test" }),
      }),
    ),
  );
  const sessionState = environmentSession.sessionStateAtom(environmentId);
  const shellStatus = environmentShell.statusAtom(environmentId);
  const liveConfig = serverEnvironment.configValueAtom(environmentId);
  stack.defer(appAtomRegistry.mount(sessionState));
  stack.defer(appAtomRegistry.mount(shellStatus));
  stack.defer(appAtomRegistry.mount(liveConfig));
  await vi.waitFor(() => {
    if (
      !AsyncResult.isSuccess(appAtomRegistry.get(sessionState)) ||
      appAtomRegistry.get(shellStatus) !== "live" ||
      appAtomRegistry.get(liveConfig) === null
    ) {
      throw new Error(`${environmentId} has not connected`);
    }
  });
  const connection = stack.move();
  return {
    environmentId,
    publishThreads: (next) => shell.set(shellItem(next)),
    [Symbol.asyncDispose]: () => connection.disposeAsync(),
  };
}
