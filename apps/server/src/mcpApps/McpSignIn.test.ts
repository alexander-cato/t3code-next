import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  type ResolvedMcpServer,
  type ServerSettingsPatch,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-a");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };
const logs = {
  enabled: true,
  transport: { type: "http" as const, url: "https://logs.example/mcp", headers: [] },
};

const harness = (options: {
  readonly enabled: boolean;
  readonly projectId?: ProjectId;
  readonly discoverOAuth?: Effect.Effect<void>;
  readonly exchangeOAuth?: Effect.Effect<void>;
  /** T3's discovery finds no OAuth sign-in for the server. */
  readonly t3CantSignIn?: boolean;
  /** T3 refused where the server sends its sign-in. */
  readonly untrusted?: boolean;
  /** Settings no longer have the server the route was recorded for. */
  readonly removed?: boolean;
  /** The thread's session already reaches the server through the gateway. */
  readonly routed?: boolean;
  /** The server was added after the session was prepared, so it has no route yet. */
  readonly unrouted?: boolean;
  /** The provider can't connect a server again in its live session. */
  readonly noReconnect?: boolean;
  readonly busy?: boolean;
  /** Another thread still works on the shared provider session. */
  readonly othersWorking?: boolean;
}) => {
  const calls = {
    t3Completed: [] as Array<string>,
    t3Started: [] as Array<ProjectId | null>,
    native: [] as Array<string>,
    released: 0,
    reconnected: [] as Array<string>,
  };
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    mcpGatewayEnabled: options.enabled,
    mcpServers: options.removed ? {} : { logs },
    projectSettingsOverrides:
      options.projectId === undefined
        ? {}
        : {
            [options.projectId]: { mcpServers: { logs } },
          },
  });
  const layer = McpSignIn.layer.pipe(
    Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        routes: () => Effect.succeed(options.routed === true),
        signInTarget: (_thread, providerInstanceId, name) =>
          Effect.succeed(
            name === "logs" && providerInstanceId === claude && options.unrouted !== true
              ? {
                  name: McpServerName.make("logs"),
                  transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                }
              : undefined,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        start: (server, scope) =>
          options.t3CantSignIn || options.untrusted
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: options.untrusted
                    ? "logs sends its sign-in to a server it doesn't trust."
                    : "logs doesn't offer an OAuth sign-in.",
                  ...(options.untrusted ? { untrusted: true } : {}),
                }),
              )
            : (options.discoverOAuth ?? Effect.void).pipe(
                Effect.andThen(
                  scope?.commit(Effect.sync(() => void calls.t3Started.push(scope.projectId))) ??
                    Effect.void,
                ),
                Effect.as({ authorizationUrl: "https://logs.example/authorize" }),
              ),
        complete: (_server, callbackUrl, scope) => {
          const write = Effect.sync(() => void calls.t3Completed.push(callbackUrl));
          return (options.exchangeOAuth ?? Effect.void).pipe(
            Effect.andThen(scope?.commit(write) ?? write),
          );
        },
      }),
    ),
    Layer.provideMerge(settingsLayer),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({
            projectId: options.projectId ?? null,
            toolOverrides: undefined,
          } as never),
        getThreadRecords: () =>
          Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            providerThreads: [
              { id: providerThreadId, providerSessionId, providerInstanceId: claude },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            mcpSignIn: {
              start: () =>
                Effect.sync(() => {
                  calls.native.push("start");
                  return { authorizationUrl: "https://agent.example/authorize" };
                }),
              complete: () => Effect.sync(() => void calls.native.push("complete")),
              ...(options.noReconnect
                ? {}
                : {
                    reconnect: ({ server }: { server: string }) =>
                      Effect.sync(() => void calls.reconnected.push(server)),
                  }),
            },
          } as never),
        isLive: () => Effect.succeed(true),
        otherWorkingThreads: () =>
          Effect.succeed(options.othersWorking ? [ThreadId.make("thread-b")] : []),
        releaseUnlessBusy: (release) =>
          Effect.gen(function* () {
            if (options.busy === true || (yield* release.keepIf ?? Effect.succeed(false))) {
              return false;
            }
            calls.released += 1;
            return true;
          }),
      }),
    ),
  );
  return {
    calls,
    runtime: Effect.all({
      service: McpSignIn.McpSignIn,
      settings: ServerSettings.ServerSettingsService,
    }).pipe(Effect.provide(layer)),
    signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)),
  };
};

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

it.effect("signs a gateway server in through T3, then reopens the idle agent through it", () =>
  Effect.gen(function* () {
    // Routed when the session started, or added after it and so not routed yet.
    for (const unrouted of [false, true]) {
      const { calls, signIn } = harness({ enabled: true, unrouted });
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
      assert.deepStrictEqual(calls.native, []);
      assert.strictEqual(calls.released, 1);
    }
  }),
);

it.effect("keeps the agent's own sign-in when Labs is off or T3 can't sign the server in", () =>
  Effect.gen(function* () {
    for (const options of [{ enabled: false }, { enabled: true, t3CantSignIn: true }]) {
      const { calls, signIn } = harness(options);
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.native, ["start", "complete"]);
      assert.deepStrictEqual(calls.t3Completed, []);
      assert.strictEqual(calls.released, 0);
    }
  }),
);

it.effect("finishes a sign-in only with the owner that started it", () =>
  Effect.gen(function* () {
    // Without a T3 start, a pasted address goes to the agent, never to T3's OAuth.
    const unstarted = harness({ enabled: true });
    yield* (yield* unstarted.signIn).complete({ ...input, callbackUrl });
    assert.deepStrictEqual(unstarted.calls.t3Completed, []);
    assert.deepStrictEqual(unstarted.calls.native, ["complete"]);
  }),
);

it.effect("never falls back to the agent when T3 refused to trust the sign-in server", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, untrusted: true });
    const error = yield* Effect.flip((yield* signIn).start(input));
    assert.include(error.detail, "doesn't trust");
    assert.deepStrictEqual(calls.native, []);
  }),
);

it.effect("checks the server against current settings, and spares a session already routed", () =>
  Effect.gen(function* () {
    // Removed since the route was recorded: T3 no longer signs it in; the agent's own card does.
    const removed = harness({ enabled: true, removed: true });
    const started = yield* (yield* removed.signIn).start(input);
    assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");

    // A lost grant on a routed server: the same live session connects it again.
    const routed = harness({ enabled: true, routed: true });
    const service = yield* routed.signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(routed.calls.t3Completed, [callbackUrl]);
    assert.deepStrictEqual(routed.calls.reconnected, ["logs"]);
    assert.strictEqual(routed.calls.released, 0);

    // A provider that can't reconnect in place reopens the session instead.
    const reopening = harness({ enabled: true, routed: true, noReconnect: true });
    const other = yield* reopening.signIn;
    yield* other.start(input);
    yield* other.complete({ ...input, callbackUrl });
    assert.strictEqual(reopening.calls.released, 1);
  }),
);

it.effect("keeps a provider session another thread still works on", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, othersWorking: true });
    const service = yield* signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
    assert.strictEqual(calls.released, 0);
  }),
);

it.effect("binds thread sign-in to the row that supplied it through discovery and exchange", () =>
  Effect.gen(function* () {
    for (const phase of ["discovery", "exchange"] as const) {
      const projectId = ProjectId.make("project-a");
      const inFlight = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pause = Deferred.succeed(inFlight, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const { runtime, calls } = harness({
        enabled: true,
        projectId,
        ...(phase === "discovery" ? { discoverOAuth: pause } : { exchangeOAuth: pause }),
      });
      const { service, settings } = yield* runtime;
      if (phase === "exchange") yield* service.start(input);
      const operation =
        phase === "discovery"
          ? service.start(input).pipe(Effect.asVoid)
          : service.complete({ ...input, callbackUrl }).pipe(Effect.asVoid);
      const signIn = yield* operation.pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(inFlight);
      yield* settings.updateProjectMcpServer(projectId, input.server, null);
      yield* Deferred.succeed(resume, undefined);
      assert.include((yield* Fiber.join(signIn)).detail, "Start the sign-in");
      assert.deepStrictEqual(calls.t3Started, phase === "discovery" ? [] : [projectId]);
      assert.deepStrictEqual(calls.t3Completed, []);
      assert.deepStrictEqual(calls.native, []);
    }
  }),
);

/** Settings → Tools: the environment's servers, with an OAuth double that remembers sign-ins. */
const toolsHarness = (
  enabled: boolean,
  options: {
    readonly exchangeOAuth?: Effect.Effect<void>;
    readonly signOutFails?: boolean;
    readonly afterSignOut?: Effect.Effect<void>;
    readonly pruneFailsFor?: string;
    readonly discoverOAuth?: Effect.Effect<void>;
    readonly extraServers?: Readonly<Record<string, McpServerConfig>>;
    readonly projectSettingsOverrides?: NonNullable<
      Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0]
    >["projectSettingsOverrides"];
  } = {},
) => {
  // `old` is switched off in settings but still holds T3's sign-in.
  const keyOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? server.transport.url : ""}`;
  const clientOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : "";
  const signedIn = new Map([["old\nhttps://old.example/mcp", ""]]);
  const hasGrant = (server: ResolvedMcpServer) => signedIn.get(keyOf(server)) === clientOf(server);
  const pending = new Map<string, { client: string; projectId: ProjectId | null }>();
  const cancelAttempt = (key: string, projectId: ProjectId | null) => {
    if (pending.get(key)?.projectId === projectId) pending.delete(key);
  };
  const calls = {
    removedGrants: [] as Array<(server: ResolvedMcpServer) => boolean>,
    notices: [] as Array<string>,
    signedOut: [] as Array<string>,
  };
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    mcpGatewayEnabled: enabled,
    ...(options.projectSettingsOverrides === undefined
      ? {}
      : { projectSettingsOverrides: options.projectSettingsOverrides }),
    mcpServers: {
      logs: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://logs.example/mcp",
          headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
          oauth: {
            clientId: "client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
      docs: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
      old: {
        enabled: false,
        transport: { type: "http", url: "https://old.example/mcp", headers: [] },
      },
      plain: {
        enabled: true,
        transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
      },
      ...options.extraServers,
      files: {
        enabled: true,
        transport: {
          type: "stdio",
          command: "files-mcp",
          args: [],
          env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
        },
      },
    },
  });
  const layer = McpSignIn.layer.pipe(
    Layer.provide(
      Layer.mock(Projects.ProjectService)({
        getShell: (id) =>
          Effect.succeedSome({
            id,
            title: "Fixture",
            workspaceRoot: "/fixture",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(McpSignInNotices.McpSignInNotices)({
        announce: (_thread, server, requested) =>
          Effect.sync(() => void calls.notices.push(`${server}${requested ? " (requested)" : ""}`)),
      }),
    ),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        grantRemoved: (matches) => Effect.sync(() => void calls.removedGrants.push(matches)),
        threadsOffering: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        // `old`'s token endpoint is down: its status can't be read, but the grant is kept.
        status: (server) =>
          Effect.succeed(
            server.name === "docs" || server.name === "old"
              ? undefined
              : hasGrant(server)
                ? ("signedIn" as const)
                : ("signedOut" as const),
          ),
        holdsToken: (server) => Effect.succeed(hasGrant(server)),
        start: (server, scope) => {
          const write = Effect.sync(
            () =>
              void pending.set(keyOf(server), {
                client: clientOf(server),
                projectId: scope?.projectId ?? null,
              }),
          );
          return (options.discoverOAuth ?? Effect.void).pipe(
            Effect.andThen(scope?.commit(write) ?? write),
            Effect.as({ authorizationUrl: "https://logs.example/authorize" }),
          );
        },
        complete: (server, _callbackUrl, scope) => {
          const write = Effect.suspend(() => {
            const key = keyOf(server);
            const attempt = pending.get(key);
            if (
              attempt?.client !== clientOf(server) ||
              attempt.projectId !== (scope?.projectId ?? null)
            ) {
              return Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: "No pending sign-in.",
                }),
              );
            }
            pending.delete(key);
            signedIn.set(key, clientOf(server));
            return Effect.void;
          });
          return (options.exchangeOAuth ?? Effect.void).pipe(
            Effect.andThen(scope?.commit(write) ?? write),
          );
        },
        signOut: (server, projectId = null) =>
          options.signOutFails
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: `Couldn't sign out of ${server.name}.`,
                }),
              )
            : Effect.sync(() => {
                const key = keyOf(server);
                cancelAttempt(key, projectId);
                if (hasGrant(server)) {
                  signedIn.delete(key);
                  calls.signedOut.push(server.name);
                  return (candidate: ResolvedMcpServer) =>
                    keyOf(candidate) === key && clientOf(candidate) === clientOf(server);
                }
              }).pipe(Effect.tap(() => options.afterSignOut ?? Effect.void)),
        pruneGrant: (server, retainFor, retiredProject) =>
          Effect.suspend(() => {
            const key = keyOf(server);
            if (retiredProject !== undefined) cancelAttempt(key, retiredProject);
            if (retiredProject !== undefined && options.pruneFailsFor === server.name) {
              return Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: "Couldn't remove grant.",
                }),
              );
            }
            const client = signedIn.get(key);
            if (client !== undefined && !retainFor.some(hasGrant)) {
              signedIn.delete(key);
              calls.signedOut.push(server.name);
              return Effect.succeed(
                (candidate: ResolvedMcpServer) =>
                  keyOf(candidate) === key && clientOf(candidate) === client,
              );
            }
            return Effect.undefined;
          }),
      }),
    ),
    Layer.provideMerge(settingsLayer),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              {
                id: "run-a",
                status: "running",
                providerThreadId,
                rootNodeId: null,
                providerInstanceId: claude,
              },
            ],
          } as never),
      }),
    ),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
  );
  return {
    calls,
    runtime: Effect.all({
      service: McpSignIn.McpSignIn,
      settings: ServerSettings.ServerSettingsService,
    }).pipe(Effect.provide(layer)),
    signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)),
  };
};

it.effect("lists the environment's servers for the gateway without a secret", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const listed = yield* service.gatewayServers();
    assert.deepStrictEqual(listed, {
      enabled: true,
      servers: [
        { name: "docs", summary: "https://docs.example/mcp", signIn: "no-sign-in" },
        { name: "files", summary: "files-mcp", unavailable: "runs-locally", signIn: "no-sign-in" },
        { name: "logs", summary: "https://logs.example/mcp", signIn: "signed-out" },
        {
          name: "old",
          summary: "https://old.example/mcp",
          unavailable: "turned-off",
          signIn: "signed-in",
        },
        {
          name: "plain",
          summary: "http://plain.example/mcp",
          unavailable: "insecure-address",
          signIn: "no-sign-in",
        },
      ],
    });
    for (const secret of ["header-secret", "client-secret", "env-secret", "X-Api-Key"]) {
      assert.notInclude(JSON.stringify(listed), secret);
    }
  }),
);

it.effect("signs a server in and out from Settings, and only while T3 can serve it", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const logs = { server: McpServerName.make("logs") };
    yield* service.gatewaySignInStart(logs);
    yield* service.gatewaySignInComplete({ ...logs, callbackUrl });
    const signedIn = (yield* service.gatewayServers()).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedIn?.signIn, "signed-in");

    // Signing out ends open relays, so routed agents ask for a sign-in again.
    yield* service.gatewaySignOut(logs);
    const signedOut = (yield* service.gatewayServers()).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedOut?.signIn, "signed-out");
    // Only that server's relays end.
    assert.lengthOf(calls.removedGrants, 1);

    // Nothing to sign in for a command server, plain HTTP off this machine, or with Labs off.
    for (const name of ["files", "plain"]) {
      const error = yield* Effect.flip(
        service.gatewaySignInStart({ server: McpServerName.make(name) }),
      );
      assert.include(error.detail, "can't sign");
    }
    const off = yield* toolsHarness(false).signIn;
    assert.include((yield* Effect.flip(off.gatewaySignInStart(logs))).detail, "Turn on Labs");
    assert.strictEqual(
      (yield* off.gatewayServers()).servers.find((s) => s.name === "logs")?.unavailable,
      "labs-off",
    );
  }),
);

it.effect("signs a switched-off server out, and says when signing out fails", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const old = { server: McpServerName.make("old") };
    assert.include((yield* Effect.flip(service.gatewaySignInStart(old))).detail, "can't sign");
    yield* service.gatewaySignOut(old);
    const listed = (yield* service.gatewayServers()).servers.find((s) => s.name === "old");
    assert.notStrictEqual(listed?.signIn, "signed-in");

    const failing = yield* toolsHarness(true, { signOutFails: true }).signIn;
    const error = yield* Effect.flip(failing.gatewaySignOut(old));
    assert.include(error.detail, "Couldn't sign out");
  }),
);

it.effect("asks an agent's thread to sign in to a server it adds, and forgets one it removes", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const name = McpServerName.make("added");
    const added = {
      enabled: true,
      transport: { type: "http" as const, url: "https://added.example/mcp", headers: [] },
    };
    yield* service.saveServer({ threadId, name, config: added });
    // `docs` takes no sign-in, so saving it again asks its thread nothing.
    yield* service.saveServer({
      threadId,
      name: McpServerName.make("docs"),
      config: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
    });
    assert.deepStrictEqual(calls.notices, ["added (requested)"]);

    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId, name, config: null });
    assert.lengthOf(calls.removedGrants, 1);
    assert.isTrue(calls.removedGrants[0]!({ name, transport: added.transport }));
    // Added back, it starts signed out: no grant outlives its server.
    yield* service.saveServer({ threadId: undefined, name, config: added });
    const readded = (yield* service.gatewayServers()).servers.find((s) => s.name === "added");
    assert.strictEqual(readded?.signIn, "signed-out");
  }),
);

it.effect("lists a server's saved address, never one its variables expanded", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true, {
      extraServers: {
        keyed: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}",
            headers: [],
          },
        },
      },
    }).signIn;
    const listed = yield* service
      .gatewayServers()
      .pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_MCP_KEY: "key-secret" }));
    const keyed = listed.servers.find((server) => server.name === "keyed");
    assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}");
    assert.notInclude(JSON.stringify(listed), "key-secret");
  }),
);

it.effect("only clears the OAuth grant when the last scope using it removes its server", () =>
  Effect.gen(function* () {
    const name = McpServerName.make("shared");
    const projectId = ProjectId.make("project-a");
    const shared = {
      enabled: true,
      transport: { type: "http" as const, url: "https://shared.example/mcp", headers: [] },
    };
    const started = yield* Deferred.make<void>();
    const finishDiscovery = yield* Deferred.make<void>();
    const { signIn, calls } = toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            shared: {
              ...shared,
              transport: {
                ...shared.transport,
                oauth: { clientId: "project-client" },
              },
            },
          },
        },
      },
      discoverOAuth: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finishDiscovery)),
      ),
    });
    const service = yield* signIn;
    const signingIn = yield* service.gatewaySignInStart({ server: name }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* service.saveServer({ threadId: undefined, projectId, name, config: null });
    assert.isEmpty(calls.signedOut);
    yield* Deferred.succeed(finishDiscovery, undefined);
    yield* Fiber.join(signingIn);
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    const [entry] = (yield* service.gatewayServers()).servers.filter(
      (server) => server.name === name,
    );
    assert.equal(entry?.signIn, "signed-in");
    yield* service.saveServer({ threadId: undefined, name, config: null });
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const [readded] = (yield* service.gatewayServers()).servers.filter(
      (server) => server.name === name,
    );
    assert.equal(readded?.signIn, "signed-out");
  }),
);

it.effect("refuses a callback for a project row removed during token exchange", () =>
  Effect.gen(function* () {
    const name = McpServerName.make("shared");
    const projectId = ProjectId.make("project-a");
    const shared = {
      enabled: true,
      transport: { type: "http" as const, url: "https://shared.example/mcp", headers: [] },
    };
    const exchanging = yield* Deferred.make<void>();
    const finishExchange = yield* Deferred.make<void>();
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: { [projectId]: { mcpServers: { shared } } },
      exchangeOAuth: Deferred.succeed(exchanging, undefined).pipe(
        Effect.andThen(Deferred.await(finishExchange)),
      ),
    }).signIn;
    yield* service.gatewaySignInStart({ server: name, projectId });
    const exchange = yield* service
      .gatewaySignInComplete({ server: name, projectId, callbackUrl })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(exchanging);
    yield* service.saveServer({ threadId: undefined, projectId, name, config: null });
    yield* Deferred.succeed(finishExchange, undefined);
    assert.include((yield* Fiber.join(exchange)).detail, "Start the sign-in");
  }),
);

it.effect("does not restore a removed project's callback when the same row is added again", () =>
  Effect.gen(function* () {
    const name = McpServerName.make("shared");
    const projectId = ProjectId.make("project-a");
    const shared = {
      enabled: true,
      transport: { type: "http" as const, url: "https://shared.example/mcp", headers: [] },
    };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: { [projectId]: { mcpServers: { shared } } },
    }).signIn;
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.gatewaySignInStart({ server: name, projectId });
    yield* service.saveServer({ threadId: undefined, projectId, name, config: null });
    yield* service.saveServer({ threadId: undefined, projectId, name, config: shared });
    const refused = yield* service
      .gatewaySignInComplete({ server: name, projectId, callbackUrl })
      .pipe(Effect.flip);
    assert.include(refused.detail, "pending sign-in");
    const listed = yield* service.gatewayServers();
    assert.strictEqual(listed.servers.find((entry) => entry.name === name)?.signIn, "signed-in");
  }),
);

it.effect("retires a changed registration and isolates sign-out of a stale project row", () =>
  Effect.gen(function* () {
    const name = McpServerName.make("shared");
    const projectId = ProjectId.make("project-a");
    const config = (clientId: string) => ({
      enabled: true,
      transport: {
        type: "http" as const,
        url: "https://shared.example/mcp",
        headers: [],
        oauth: { clientId },
      },
    });
    const service = yield* toolsHarness(true, { extraServers: { shared: config("original") } })
      .signIn;
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: config("new") });
    yield* service.saveServer({ threadId: undefined, projectId, name, config: config("original") });
    const listed = (yield* service.gatewayServers(projectId)).servers.find(
      (entry) => entry.name === name,
    );
    assert.strictEqual(listed?.signIn, "signed-out");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.gatewaySignOut({ server: name, projectId });
    const surviving = (yield* service.gatewayServers()).servers.find(
      (entry) => entry.name === name,
    );
    assert.strictEqual(surviving?.signIn, "signed-in");
  }),
);

it.effect("applies the same grant cleanup to bulk server settings edits", () =>
  Effect.gen(function* () {
    const name = McpServerName.make("shared");
    const projectId = ProjectId.make("project-a");
    const config = (clientId: string) => ({
      enabled: true,
      transport: {
        type: "http" as const,
        url: "https://shared.example/mcp",
        headers: [],
        oauth: { clientId },
      },
    });
    const original = config("original");
    const projectEntry = { mcpServers: { shared: original } };
    const { runtime } = toolsHarness(true, {
      extraServers: { shared: original },
      projectSettingsOverrides: { [projectId]: projectEntry },
    });
    const { service, settings } = yield* runtime;
    const save = (patch: ServerSettingsPatch) =>
      service
        .settingsWriteHooks(patch)
        .pipe(Effect.flatMap((hooks) => settings.updateSettings(patch, hooks)));
    yield* service.gatewaySignInStart({ server: name, projectId });
    yield* save({ projectSettingsOverrides: { [projectId]: null } });
    yield* save({ projectSettingsOverrides: { [projectId]: projectEntry } });
    assert.include(
      (yield* Effect.flip(service.gatewaySignInComplete({ server: name, projectId, callbackUrl })))
        .detail,
      "pending sign-in",
    );

    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* save({
      mcpServers: { shared: config("next") },
      projectSettingsOverrides: { [projectId]: null },
    });
    yield* save({ mcpServers: { shared: original } });
    const restored = (yield* service.gatewayServers()).servers.find((entry) => entry.name === name);
    assert.strictEqual(restored?.signIn, "signed-out");
  }),
);

it.effect("cleans up later rows when a bulk settings edit fails to remove one grant", () =>
  Effect.gen(function* () {
    const config = {
      enabled: true,
      transport: { type: "http" as const, url: "https://shared.example/mcp", headers: [] },
    };
    const { runtime, calls } = toolsHarness(true, {
      extraServers: { first: config, second: config },
      pruneFailsFor: "first",
    });
    const { service, settings } = yield* runtime;
    for (const name of ["first", "second"]) {
      const input = { server: McpServerName.make(name) };
      yield* service.gatewaySignInStart(input);
      yield* service.gatewaySignInComplete({ ...input, callbackUrl });
    }
    const patch = { mcpServers: { first: null, second: null } };
    const hooks = yield* service.settingsWriteHooks(patch);
    const failed = yield* Effect.flip(settings.updateSettings(patch, hooks));
    assert.strictEqual(failed.operation, "remove-secret");
    assert.deepStrictEqual(calls.signedOut, ["second"]);
    assert.isUndefined((yield* settings.getSettings).mcpServers.second);
  }),
);

it.effect("ends relays even when the sign-out request is interrupted after grant deletion", () =>
  Effect.gen(function* () {
    const removed = yield* Deferred.make<void>();
    const continueSignOut = yield* Deferred.make<void>();
    const { signIn, calls } = toolsHarness(true, {
      afterSignOut: Deferred.succeed(removed, undefined).pipe(
        Effect.andThen(Deferred.await(continueSignOut)),
      ),
    });
    const service = yield* signIn;
    const input = { server: McpServerName.make("logs") };
    yield* service.gatewaySignInStart(input);
    yield* service.gatewaySignInComplete({ ...input, callbackUrl });
    const interrupted = yield* service.gatewaySignOut(input).pipe(Effect.forkChild);
    yield* Deferred.await(removed);
    yield* Effect.sync(() => interrupted.interruptUnsafe());
    yield* Deferred.succeed(continueSignOut, undefined);
    yield* Fiber.await(interrupted);
    assert.lengthOf(calls.removedGrants, 1);
  }),
);

it.effect("keeps a sign-in a project's own server at the same address still uses", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: { mcpServers: { shared } },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    // Added back, the environment's server finds the project's grant still there.
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers()).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-in");
  }),
);

it.effect(
  "keeps a sign-in a project's server shares through a variable naming the same address",
  () =>
    Effect.gen(function* () {
      const url = "https://shared.example/mcp";
      const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
      const service = yield* toolsHarness(true, {
        extraServers: { shared },
        projectSettingsOverrides: {
          [ProjectId.make("project-a")]: {
            mcpServers: {
              shared: {
                enabled: true,
                transport: { type: "http", url: "${T3_TEST_SHARED_URL}", headers: [] },
              },
            },
          },
        },
      }).signIn;
      const name = McpServerName.make("shared");
      yield* Effect.gen(function* () {
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers()).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-in");
      }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_SHARED_URL: url }));
    }),
);

it.effect("keeps the sign-in when a server's address is saved as the variable naming it", () =>
  Effect.gen(function* () {
    const url = "https://named.example/mcp";
    const literal = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, { extraServers: { named: literal } }).signIn;
    const name = McpServerName.make("named");
    yield* Effect.gen(function* () {
      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({
        threadId: undefined,
        name,
        config: {
          enabled: true,
          transport: { type: "http", url: "${T3_TEST_NAMED_URL}", headers: [] },
        },
      });
      const listed = (yield* service.gatewayServers()).servers.find((s) => s.name === "named");
      assert.strictEqual(listed?.signIn, "signed-in");
    }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_NAMED_URL: url }));
  }),
);

it.effect("signs out a grant a project's server at the same address can't use", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          mcpServers: {
            // Its own registered client: the environment's automatic grant isn't its to use.
            shared: {
              enabled: true,
              transport: { ...shared.transport, oauth: { clientId: "project-client" } },
            },
          },
        },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers()).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-out");
  }),
);
