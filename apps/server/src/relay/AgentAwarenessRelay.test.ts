import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RelayAgentActivityState, RelayRunAlert } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET,
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as ScheduledRunAlerts from "../scheduledTasks/ScheduledRunAlerts.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({
  state: Schema.NullOr(RelayAgentActivityState),
  alert: Schema.optional(RelayRunAlert),
});
const decodePendingRemovals = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ThreadId)),
);
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (
      attempt: number,
      alert: RelayRunAlert | undefined,
    ) => Response | Promise<Response>;
    /** Shared between relays like the database they stand for. */
    readonly runAlerts?: Array<ScheduledRunAlerts.ScheduledRunAlert>;
    readonly linked?: boolean;
    readonly supportsBlockedRuns?: boolean;
    readonly health?: () => Promise<Response>;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
  } = {},
) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3code-agent-awareness-relay-test-",
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  const layerConfig = Layer.succeedContext(configContext);
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const baseSecrets =
    options.sharedSecrets ??
    (yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(layerSecretStore)));
  if (options.sharedSecrets === undefined && options.linked !== false) {
    yield* baseSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* baseSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
  }
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
    get: (name) =>
      Effect.sync(() => {
        secretReads.push(name);
      }).pipe(Effect.andThen(baseSecrets.get(name))),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    streamReactorEvents: () => options.domainEvents ?? Stream.empty,
  };
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
    readonly alert: RelayRunAlert | undefined;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      if (String(input).endsWith("/health")) {
        assert.isNull(new Headers(init?.headers).get("authorization"));
        if (options.health) return options.health();
        return Promise.resolve(
          Response.json({
            ok: true,
            service: "relay",
            ...(options.supportsBlockedRuns === false ? {} : { supportsBlockedRuns: true }),
          }),
        );
      }
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      publications.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
        alert: payload.alert,
      });
      try {
        return Promise.resolve(
          options.respond?.(publications.length, payload.alert) ??
            Response.json({ ok: true, deliveries: [] }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  };
  const savedAlerts = options.runAlerts ?? [];
  const runAlerts: ScheduledRunAlerts.ScheduledRunAlerts["Service"] = {
    forThread: (threadId) =>
      Effect.sync(() => savedAlerts.filter((alert) => alert.threadId === threadId)),
    pendingThreadIds: Effect.sync(() =>
      savedAlerts.flatMap((alert) =>
        alert.acceptedAt === null && alert.result !== "silent" ? [alert.threadId] : [],
      ),
    ),
    markAccepted: ({ runId, completedAt }) =>
      Effect.sync(() => {
        savedAlerts.forEach((alert, index) => {
          if (alert.runId === runId && alert.completedAt === completedAt) {
            savedAlerts[index] = { ...alert, acceptedAt: NOW };
          }
        });
      }),
    markAllAccepted: Effect.sync(() => {
      savedAlerts.forEach((alert, index) => {
        savedAlerts[index] = { ...alert, acceptedAt: alert.acceptedAt ?? NOW };
      });
    }),
  };
  const layerSecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, secrets);
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects, runAlerts }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentKeys.layer,
        ServerEnvironment.layerIdentity,
        FetchHttpClient.layer,
      ).pipe(
        Layer.provideMerge(layerSecrets),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(layerPlatform),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect.each(["command", "user_input"] as const)(
    "publishes a second top-level %s wait that replaces the first",
    (kind) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const waitOn = (id: string, at: string) => {
          const time = DateTime.makeUnsafe(at);
          return Ref.set(
            currentShell,
            shell({
              updatedAt: time,
              pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt: time },
            }),
          );
        };
        yield* waitOn("request-a", NOW);
        yield* relay.publishThread(THREAD_ID);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* waitOn("request-b", "2026-09-04T12:01:00.000Z");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.updatedAt, "2026-09-04T12:01:00.000Z");
      }),
  );

  it.effect.each([
    { kind: "command", lostAck: false },
    { kind: "command", lostAck: true },
    { kind: "user_input", lostAck: true },
  ] as const)(
    "keeps a renamed $kind wait's alert time across restart (lost acknowledgment $lostAck)",
    ({ kind, lostAck }) =>
      Effect.gen(function* () {
        const { secrets } = yield* makeTestRelay();
        const createdAt = DateTime.makeUnsafe(NOW);
        const first = shell({
          pendingRuntimeRequest: { id: RuntimeRequestId.make("first"), kind, createdAt },
          updatedAt: DateTime.add(createdAt, { seconds: 1 }),
        });
        const renamed = {
          ...first,
          title: "Renamed",
          updatedAt: DateTime.add(createdAt, { seconds: 2 }),
        };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeTestRelay({
              sharedSecrets: secrets,
              respond: () => {
                if (lostAck) throw new Error("Lost acknowledgment");
                return Response.json({ ok: true, deliveries: [] });
              },
            });
            yield* Ref.set(before.currentShell, first);
            yield* before.relay.publishThread(THREAD_ID);
            yield* Ref.set(before.currentShell, renamed);
            if (!lostAck) yield* before.relay.publishThread(THREAD_ID);
            assert.deepEqual(
              before.publications.map(({ state }) => state?.updatedAt),
              lostAck ? [NOW] : [NOW, NOW],
            );
          }),
        );

        const { relay, currentShell, publications } = yield* makeTestRelay({
          sharedSecrets: secrets,
          catchUpThreads: [renamed],
        });
        yield* Ref.set(currentShell, renamed);
        yield* relay.start();
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 1);
        assert.include(publications[0]?.state, {
          phase: kind === "command" ? "waiting_for_approval" : "waiting_for_input",
          threadTitle: "Renamed",
          updatedAt: NOW,
        });
        assert.isUndefined(publications[0]?.state?.suppressAlert);

        const next = DateTime.add(createdAt, { seconds: 3 });
        yield* Ref.set(currentShell, {
          ...renamed,
          pendingRuntimeRequest: { id: RuntimeRequestId.make("next"), kind, createdAt: next },
          updatedAt: DateTime.add(next, { seconds: 1 }),
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.updatedAt, DateTime.formatIso(next));
        assert.isUndefined(publications[1]?.state?.suppressAlert);
      }),
  );

  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      // A second child's approval temporarily takes over the parent's alert.
      const later = DateTime.makeUnsafe("2026-09-04T12:02:00.000Z");
      const sibling = waitingChild({
        id: SECOND_THREAD_ID,
        updatedAt: later,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("sibling-request"),
          kind: "command",
          createdAt: later,
        },
      });
      yield* setShell(sibling);
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[3]?.state?.updatedAt, DateTime.formatIso(later));
      yield* setShell({ ...sibling, activityRunStatus: null, pendingRuntimeRequest: null });
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[4]?.state?.phase, "waiting_for_approval");
      assert.equal(publications[4]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 6);
      assert.equal(publications[5]?.state?.phase, "completed");
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.isTrue(publications[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect("reads a tool completion only when it can end background work", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const send = (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        );
      const now = yield* DateTime.now;
      const runId = RunId.make("run:foreground");
      const base = { threadId: THREAD_ID, occurredAt: now };
      const tool = {
        ...base,
        id: EventId.make("event:command"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("command"),
          type: "command_execution",
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          input: "pwd",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const run = {
        ...base,
        id: EventId.make("event:running"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: shell().modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* send(tool);
      assert.lengthOf(shellReads, 1);
      yield* send(run);
      yield* send(tool);
      assert.lengthOf(shellReads, 2);
      yield* send({ ...run, payload: { ...run.payload, status: "completed", completedAt: now } });
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* send(tool);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "keeps the %s run's original alert time across a thread rename until a later result",
    (status) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        yield* relay.publishThread(THREAD_ID);
        const publish = Effect.fnUntraced(function* (
          id: string,
          completedAt: DateTime.Utc,
          title: string,
        ) {
          yield* Ref.set(
            currentShell,
            shell({
              status,
              latestRunId: RunId.make(id),
              latestRunCompletedAt: completedAt,
              title,
              updatedAt: yield* DateTime.now,
            }),
          );
          yield* relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
        });
        const first = yield* DateTime.now;
        yield* publish("first", first, "Original");
        yield* publish("first", first, "Renamed");
        const next = yield* DateTime.now;
        yield* publish("second", next, "Renamed");
        assert.deepEqual(
          publications.slice(1).map(({ state }) => [state?.threadTitle, state?.updatedAt]),
          [
            ["Original", DateTime.formatIso(first)],
            ["Renamed", DateTime.formatIso(first)],
            ["Renamed", DateTime.formatIso(next)],
          ],
        );
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A model pick moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : {
                ...thread,
                modelSelection: { ...thread.modelSelection, model: "new-model" },
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z"),
              },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : {
                ...thread,
                title: "Renamed thread",
                updatedAt: DateTime.makeUnsafe("2026-09-04T12:17:00.000Z"),
              },
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[before + 1]?.state?.threadTitle, "Renamed thread");
        assert.equal(publications[before + 1]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect("publishes a tombstone when a completed thread is settled through a domain event", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      yield* relay.publishThread(THREAD_ID);
      const terminal = shell({ status: "completed" });
      yield* Ref.set(currentShell, terminal);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");

      const now = yield* DateTime.now;
      const settled = {
        ...terminal,
        settledOverride: "settled" as const,
        settledAt: now,
        lastVisitedAt: null,
      };
      yield* Ref.set(currentShell, settled);
      yield* Queue.offer(events, {
        id: EventId.make("event:settled"),
        type: "thread.settled",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: settled,
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state, null);
    }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect("publishes a side chat's result but not its running state", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const sideChat = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
        shell({
          lineage: {
            rootThreadId: SECOND_THREAD_ID,
            parentThreadId: SECOND_THREAD_ID,
            relationshipToParent: "fork",
            sideChat: true,
          },
          ...overrides,
        });
      const latestRunCompletedAt = DateTime.makeUnsafe(NOW);
      const publish = Effect.fnUntraced(function* (next: OrchestrationV2ThreadShell) {
        yield* Ref.set(currentShell, next);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const completed = sideChat({ status: "completed", latestRunCompletedAt });
      const resumed = sideChat({ activeRunId: RunId.make("next-run") });
      const resumeDuringHold = Effect.gen(function* () {
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* publish(resumed);
      });
      yield* publish(sideChat());
      // The relay never saw a result that is still held, so its next run has nothing to clear.
      yield* resumeDuringHold;
      assert.equal(publications.length, 0);
      yield* publish(completed);
      // Its next run clears the result at once, so even a quick one alerts again.
      yield* Ref.set(currentShell, resumed);
      yield* relay.publishThread(THREAD_ID);
      yield* resumeDuringHold;
      yield* publish(sideChat({ status: "failed", latestRunCompletedAt }));
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["completed", null, "failed"],
      );
    }),
  );

  it.effect("still publishes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
    }),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "alerts once per %s run when the thread's model changes",
    (status) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const publish = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
          yield* Ref.set(currentShell, thread);
          yield* relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
        });
        yield* relay.publishThread(THREAD_ID);
        const finished = shell({ status, latestRunId: RunId.make("first") });
        yield* publish(finished);
        const switched = {
          ...finished,
          modelSelection: { ...finished.modelSelection, model: "new-model" },
        };
        yield* publish(switched);
        const results = () => publications.filter((p) => p.state?.phase === status);
        assert.equal(results().length, 1);

        // The next run can finish before the relay observes its running phase.
        yield* publish({ ...switched, latestRunId: RunId.make("second") });
        assert.equal(results().length, 2);
        assert.equal(results()[1]?.state?.modelTitle, "new-model");
      }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      const completed = (id: string, at: DateTime.Utc) =>
        shell({
          status: "completed",
          latestRunId: RunId.make(id),
          latestRunCompletedAt: at,
          updatedAt: at,
        });
      const first = DateTime.makeUnsafe(NOW);
      yield* Ref.set(currentShell, completed("first", first));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[0]?.state?.phase, "completed");

      rateLimited = true;
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("next") }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      // The relay never saw the next run start. Its completion still needs to reach the relay.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      const next = DateTime.add(first, { seconds: 35 });
      yield* Ref.set(currentShell, completed("next", next));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.include(publications[2]?.state, {
        phase: "completed",
        updatedAt: DateTime.formatIso(next),
      });
    }),
  );
});

it.effect("sends a deleted thread's failed removal after a restart", () =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-agent-awareness-restart-test-",
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    // The first server's scope closes like a process exit, dropping its timers.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, null);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.deepEqual(
          before.publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
    );

    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, null);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state),
      [null],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, null);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  }),
);

it.effect.each([
  { removal: "rate limited", status: 429 },
  { removal: "failed", status: 503 },
  { removal: "unconfirmed", status: null },
] as const)("does not send an unlinked link's $removal removal to the next link", ({ status }) =>
  Effect.gen(function* () {
    let relayAccepts = true;
    const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
      respond: () =>
        relayAccepts
          ? Response.json({ ok: true, deliveries: [] })
          : status === 429
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status },
              )
            : new Response("unavailable", { status: 503 }),
    });
    yield* relay.publishThread(THREAD_ID);
    relayAccepts = false;
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    if (status !== null) {
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
    }
    assert.deepEqual(
      publications.map((publication) => publication.state?.phase ?? null),
      status === null ? ["running"] : ["running", null],
    );

    yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    yield* relay.forgetLink;
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    relayAccepts = true;
    yield* relay.start();
    // Past the catch-up, the rate limit, every retry delay and the confirmation that follows.
    for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
      yield* TestClock.adjust(step);
      yield* relay.drain;
    }
    assert.equal(publications.length, status === null ? 1 : 2);
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
  }),
);

it.effect.each([429, 503] as const)(
  "forgets the link without waiting for a publish the relay answers later with %i",
  (status) =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (attempt !== 2) return Response.json({ ok: true, deliveries: [] });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      answer(
        status === 429
          ? Response.json(
              {
                _tag: "RelayAgentActivityPublishRateLimitedError",
                code: "agent_activity_publish_rate_limited",
                retryAfterSeconds: 60,
                traceId: "trace",
              },
              { status },
            )
          : new Response("unavailable", { status }),
      );
      yield* relay.drain;
      yield* relay.start();
      for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      assert.equal(publications.length, 2);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    }),
);

const runTerminalRestartCase = (
  phase: "completed" | "failed" | "waiting_for_input",
  restart: "confirmed" | "holding" | "child" = "confirmed",
) =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: `t3code-agent-awareness-${phase}-restart-test-`,
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    const completedAt = yield* DateTime.now;
    const denied = phase === "waiting_for_input";
    const terminalShell = shell({
      status: phase === "waiting_for_input" ? "completed" : phase,
      latestRunPermissionDenied: denied,
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: completedAt,
      updatedAt: completedAt,
    });
    const parent = yield* Ref.make(shell());
    const child = yield* Ref.make(waitingChild());
    const readShell = (id: ThreadId) => Ref.get(id === CHILD_THREAD_ID ? child : parent);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets, readShell });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = denied;
        yield* Ref.set(parent, terminalShell);
        yield* before.relay.publishThread(THREAD_ID);
        if (restart === "holding") {
          assert.deepEqual(
            before.publications.map((p) => p.state?.phase),
            ["running"],
          );
          return;
        }
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.equal(before.publications[0]?.state?.phase, "running");
        assert.equal(before.publications.at(-1)?.state?.phase, phase);
        if (restart === "child") {
          assert.isUndefined(before.publications.at(-1)?.state?.suppressAlert);
          yield* before.relay.publishThread(CHILD_THREAD_ID);
          assert.equal(before.publications.at(-1)?.state?.phase, "waiting_for_approval");
        }
      }),
    );

    // Ensure the restarted relay initializes with startedAt > completedAt so startup
    // cannot rely on terminalWorkSinceStart and must reconcile from persisted state.
    yield* TestClock.adjust("1 second");
    relayReachable = true;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const pulls = yield* Queue.unbounded<void>();
    const after = yield* makeTestRelay({
      respond,
      sharedSecrets,
      readShell,
      catchUpThreads: restart === "child" ? [waitingChild()] : [],
      domainEvents: Stream.fromEffectRepeat(
        Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
      ),
    });

    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    if (restart === "child") {
      assert.deepEqual(
        after.publications.map((p) => p.state?.phase),
        ["waiting_for_approval"],
      );
      yield* Ref.set(child, waitingChild({ pendingRuntimeRequest: null, activityRunStatus: null }));
      yield* after.relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* after.relay.drain;
    }
    assert.deepEqual(
      after.publications.map((publication) => publication.state?.phase ?? null),
      restart === "child" ? ["waiting_for_approval", phase] : [phase],
    );

    if (denied) {
      assert.equal(
        after.publications.at(-1)?.state?.suppressAlert,
        restart === "holding" ? undefined : true,
      );
      assert.equal(after.publications.at(-1)?.state?.blockedRunId, terminalShell.latestRunId);
      yield* after.relay.publishThread(THREAD_ID);
      yield* Ref.set(parent, { ...terminalShell, lastVisitedAt: completedAt });
      yield* Queue.take(pulls);
      yield* Queue.offer(events, {
        id: EventId.make("event:visit-blocked"),
        type: "thread.visit-recorded",
        threadId: THREAD_ID,
        occurredAt: completedAt,
        payload: { lastVisitedAt: completedAt },
      });
      yield* Queue.take(pulls);
      yield* after.relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* after.relay.drain;
      assert.isNull(after.publications.at(-1)?.state);
      assert.isTrue(
        Option.isNone(yield* sharedSecrets.get(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET)),
      );
      assert.equal(
        after.publications.filter((p) => p.state?.blockedRunId && !p.state.suppressAlert).length,
        restart === "holding" ? 1 : 0,
      );
    }
    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, terminalShell);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  });

it.effect("delivers a denial once after restarting during the confirmation hold", () =>
  runTerminalRestartCase("waiting_for_input", "holding"),
);

it.effect("keeps a confirmed denial quiet across a restart during child approval", () =>
  runTerminalRestartCase("waiting_for_input", "child"),
);

it.effect("restores a blocked row quietly across restart and clears it on visit", () =>
  runTerminalRestartCase("waiting_for_input"),
);

it.effect("sends an unconfirmed completed update after a restart", () =>
  runTerminalRestartCase("completed"),
);

it.effect("sends an unconfirmed failed update after a restart", () =>
  runTerminalRestartCase("failed"),
);

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);

describe("scheduled run alerts", () => {
  const acceptsAlerts = (_attempt: number, alert: RelayRunAlert | undefined) =>
    Response.json({ ok: true, deliveries: [], acceptedAlertRunId: alert?.runId ?? null });
  const runAlert = (
    id: string,
    result: "notify" | "failed" | "silent",
    completedAt: DateTime.Utc,
  ): ScheduledRunAlerts.ScheduledRunAlert => ({
    runId: RunId.make(id),
    threadId: THREAD_ID,
    result,
    title: result === "failed" ? null : "Two checks failed",
    completedAt: DateTime.formatIso(completedAt),
    acceptedAt: null,
  });
  const ended = (
    id: string,
    at: DateTime.Utc,
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) =>
    shell({
      status: "completed",
      latestRunId: RunId.make(id),
      latestRunCompletedAt: at,
      updatedAt: at,
      ...overrides,
    });
  const approval = (createdAt: DateTime.Utc) => ({
    id: RuntimeRequestId.make("request-1"),
    kind: "command" as const,
    createdAt,
  });
  /** What each request would do to a phone: its run alert, or its state and whether it rings. */
  const sent = (
    publications: ReadonlyArray<{
      readonly state: RelayAgentActivityState | null;
      readonly alert: RelayRunAlert | undefined;
    }>,
  ) =>
    publications.map(({ state, alert }) =>
      alert
        ? `${alert.result} ${alert.runId}`
        : `${state?.phase ?? "removed"}${state?.suppressAlert ? " quietly" : ""}`,
    );

  it.effect.each([
    { relay: "delivers run alerts", known: true, supported: true, title: "Two checks failed" },
    { relay: "predates run alerts", known: true, supported: false, title: undefined },
    { relay: "has not answered yet", known: false, supported: true, title: undefined },
  ])("sends the result title only if the relay is known to use it: $relay", (options) =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        ...(options.supported ? { respond: acceptsAlerts } : {}),
        runAlerts,
      });
      if (options.known) yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      runAlerts.push(runAlert("run-1", "notify", now));
      // The next run is already working, so an older relay gets the alert with a changed state.
      yield* Ref.set(
        currentShell,
        shell({ latestRunId: RunId.make("run-2"), pendingRuntimeRequest: approval(now) }),
      );
      yield* relay.publishThread(THREAD_ID);
      const alerts = publications.flatMap(({ alert }) => alert ?? []);
      assert.deepEqual(
        alerts.map((alert) => [alert.runId, alert.title]),
        [["run-1", options.title]],
      );
    }),
  );

  it.effect.each([true, false])(
    "keeps legacy denial routing with run alert support %s",
    (takesAlerts) =>
      Effect.gen(function* () {
        const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
        const { relay, currentShell, publications } = yield* makeTestRelay({
          supportsBlockedRuns: false,
          ...(takesAlerts ? { respond: acceptsAlerts } : {}),
          runAlerts,
        });
        yield* relay.publishThread(THREAD_ID);
        const now = yield* DateTime.now;
        runAlerts.push({ ...runAlert("denied", "notify", now), permissionDenied: true });
        yield* Ref.set(currentShell, ended("denied", now, { latestRunPermissionDenied: true }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          sent(publications),
          takesAlerts
            ? ["running", "notify denied", "completed quietly"]
            : ["running", "notify denied"],
        );
        assert.isUndefined(publications[1]?.alert?.permissionDenied);
        for (const { state } of publications.slice(1)) {
          assert.equal(state?.phase, "completed");
          assert.isUndefined(state?.blockedRunId);
        }
        yield* Ref.set(
          currentShell,
          ended("owned", yield* DateTime.now, {
            latestRunPermissionDenied: true,
            quietCompletion: true,
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(sent(publications).at(-1), "completed quietly");
      }),
  );

  it.effect("keeps pending clears readable on rollback while a denial is confirmed", () =>
    Effect.gen(function* () {
      const { secrets } = yield* makeTestRelay();
      yield* secrets.set(
        AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
        new TextEncoder().encode(JSON.stringify([SECOND_THREAD_ID])),
      );
      const { relay, currentShell } = yield* makeTestRelay({ sharedSecrets: secrets });
      yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      const denied = ended("blocked", now, { latestRunPermissionDenied: true });
      yield* Ref.set(currentShell, denied);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      const pending = Effect.gen(function* () {
        const bytes = Option.getOrThrow(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET));
        return decodePendingRemovals(new TextDecoder().decode(bytes));
      });
      assert.deepEqual(yield* pending, [SECOND_THREAD_ID, THREAD_ID]);
      assert.isTrue(Option.isSome(yield* secrets.get(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET)));
      yield* Ref.set(currentShell, { ...denied, lastVisitedAt: now });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(yield* pending, [SECOND_THREAD_ID]);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET)));
    }),
  );

  it.effect(
    "retries uncertain capability without consuming a scheduled denial or blocking other threads",
    () =>
      Effect.gen(function* () {
        const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
        const parent = yield* Ref.make(shell());
        let answer = (_response: Response) => {};
        let reached = () => {};
        const held = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let probes = 0;
        const { relay, publications } = yield* makeTestRelay({
          respond: acceptsAlerts,
          runAlerts,
          readShell: (id) => (id === THREAD_ID ? Ref.get(parent) : Effect.succeed(shell({ id }))),
          health: () => {
            if (++probes > 1)
              return Promise.resolve(
                Response.json({ ok: true, service: "relay", supportsBlockedRuns: true }),
              );
            reached();
            return new Promise<Response>((resolve) => {
              answer = resolve;
            });
          },
        });
        yield* relay.publishThread(THREAD_ID);
        const now = yield* DateTime.now;
        runAlerts.push({ ...runAlert("denied", "notify", now), permissionDenied: true });
        yield* Ref.set(parent, ended("denied", now, { latestRunPermissionDenied: true }));
        const publishing = yield* Effect.forkChild(relay.publishThread(THREAD_ID));
        yield* Effect.promise(() => held);
        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(publications.at(-1)?.state?.threadId, SECOND_THREAD_ID);
        answer(new Response("unavailable", { status: 503 }));
        yield* Fiber.join(publishing);
        assert.isNull(runAlerts[0]?.acceptedAt);
        assert.deepEqual(sent(publications), ["running", "running"]);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(probes, 2);
        assert.isTrue(publications[2]?.alert?.permissionDenied);
        assert.deepEqual(sent(publications), [
          "running",
          "running",
          "notify denied",
          "waiting_for_input quietly",
        ]);
      }),
  );

  it.effect("routes a scheduled denial through its run alert only", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      runAlerts.push({ ...runAlert("blocked", "notify", now), permissionDenied: true });
      yield* Ref.set(currentShell, ended("blocked", now, { latestRunPermissionDenied: true }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* relay.publishThread(THREAD_ID);
      assert.isTrue(publications[1]?.alert?.permissionDenied);
      assert.deepEqual(sent(publications), [
        "running",
        "notify blocked",
        "waiting_for_input quietly",
      ]);
    }),
  );

  it.effect("confirms a blocked managed run once on the input channel until visited", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      const blocked = ended("blocked", now, {
        quietCompletion: true,
        latestRunPermissionDenied: true,
        pendingBackgroundTasks: [{ taskId: "build", kind: "command", awaited: true }],
      });
      const publish = Effect.fnUntraced(function* (value: OrchestrationV2ThreadShell) {
        yield* Ref.set(currentShell, value);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      yield* publish(blocked);
      yield* publish({ ...blocked, updatedAt: yield* DateTime.now });
      const visited = { ...blocked, lastVisitedAt: now };
      yield* publish(visited);
      yield* publish({ ...visited, pendingBackgroundTasks: [] });
      yield* publish(ended("routine", yield* DateTime.now, { quietCompletion: true }));
      assert.deepEqual(sent(publications), [
        "running",
        "waiting_for_input",
        "running",
        "removed",
        "completed quietly",
      ]);
    }),
  );

  it.effect("sends a run's alert at once, while queued or background work keeps running", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      runAlerts.push(runAlert("run-1", "notify", now), runAlert("run-2", "failed", now));
      yield* relay.publishThread(THREAD_ID);
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(sent(publications), ["running", "notify run-1", "failed run-2"]);
      assert.deepInclude(publications[1]?.alert, {
        title: "Two checks failed",
        threadTitle: "Thread",
        projectTitle: "Project",
      });

      // The child ends without another run, so the thread now shows the run that already rang.
      yield* Ref.set(currentShell, ended("run-1", now));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(sent(publications).slice(3), ["completed quietly"]);
    }),
  );

  it.effect("keeps a silent run quiet, also when its thread settles during the hold", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const now = yield* DateTime.now;
      runAlerts.push(runAlert("run-1", "silent", now));
      yield* Ref.set(currentShell, ended("run-1", now));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, ended("run-1", now, { settledOverride: "settled" }));
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(sent(publications), [
        "running",
        "silent run-1",
        "completed quietly",
        "removed",
      ]);
    }),
  );

  it.effect("keeps a silent run quiet when background work outlasts the alert window", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const completedAt = yield* DateTime.now;
      runAlerts.push(runAlert("run-1", "silent", completedAt));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("16 minutes");
      yield* Ref.set(currentShell, ended("run-1", completedAt, { updatedAt: yield* DateTime.now }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        sent(publications).filter((entry) => entry !== "running"),
        ["silent run-1", "completed quietly"],
      );
      assert.isUndefined(publications.find(({ alert }) => alert)?.alert?.title);
    }),
  );

  it.effect("leaves a relay that predates run alerts ringing on the thread's state", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({ runAlerts });
      const finish = Effect.fnUntraced(function* (id: string, result: "notify" | "silent") {
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        const now = yield* DateTime.now;
        runAlerts.push(runAlert(id, result, now));
        // Nothing is due yet, and this relay would only take the waiting state again.
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, ended(id, now));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      yield* finish("run-1", "silent");
      yield* finish("run-2", "notify");
      assert.deepEqual(
        publications.map(({ state }) => [state?.phase, state?.suppressAlert]),
        [
          ["running", undefined],
          ["completed", undefined],
          ["running", undefined],
          ["completed", undefined],
        ],
      );

      // A restart must not send the finished run to that relay again.
      const after = yield* makeTestRelay({ runAlerts });
      yield* Ref.set(after.currentShell, yield* Ref.get(currentShell));
      yield* after.relay.start();
      yield* TestClock.adjust("1 second");
      yield* after.relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* after.relay.drain;
      assert.deepEqual(sent(after.publications), []);
    }),
  );

  it.effect("does not send an alert ended before the next link, only later ones", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: (attempt, alert) => {
          if (attempt !== 2) return acceptsAlerts(attempt, alert);
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      runAlerts.push(runAlert("run-1", "notify", yield* DateTime.now));
      const publishing = yield* Effect.forkChild(relay.publishThread(THREAD_ID));
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* relay.endSavedRunAlerts;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      // The next link's own run ends while the old link's request is still open.
      runAlerts.push(runAlert("run-2", "notify", yield* DateTime.now));
      answer(new Response("unavailable", { status: 503 }));
      yield* Fiber.join(publishing);
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        sent(publications).filter((entry) => entry !== "running"),
        ["notify run-1", "notify run-2"],
      );
    }),
  );

  it.effect("rings for a retried setup's own ending, reported or not", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const end = Effect.fnUntraced(function* (status: "failed" | "completed") {
        yield* Ref.set(currentShell, ended("run-1", yield* DateTime.now, { status }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const retry = Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("run-1") }));
        yield* relay.publishThread(THREAD_ID);
      });
      runAlerts[0] = runAlert("run-1", "failed", yield* DateTime.now);
      yield* end("failed");
      yield* retry;
      yield* end("completed");
      yield* retry;
      runAlerts[0] = runAlert("run-1", "notify", yield* DateTime.now);
      yield* end("completed");
      assert.deepEqual(
        sent(publications).filter((entry) => entry !== "running"),
        ["failed run-1", "failed quietly", "completed", "notify run-1", "completed quietly"],
      );
    }),
  );

  it.effect("keeps a snoozed run's result muted when the next run needs approval", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: acceptsAlerts,
        runAlerts,
      });
      yield* relay.publishThread(THREAD_ID);
      const snoozedAt = yield* DateTime.now;
      const snooze = { snoozedAt, snoozedUntil: DateTime.add(snoozedAt, { hours: 1 }) };
      yield* TestClock.adjust("1 second");
      const completedAt = yield* DateTime.now;
      runAlerts.push(runAlert("run-1", "notify", completedAt));
      yield* Ref.set(currentShell, ended("run-1", completedAt, snooze));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;

      const askedAt = yield* DateTime.now;
      yield* Ref.set(
        currentShell,
        shell({
          ...snooze,
          latestRunId: RunId.make("run-2"),
          pendingRuntimeRequest: approval(askedAt),
          updatedAt: askedAt,
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(sent(publications).at(-1), "waiting_for_approval");
      assert.deepEqual(
        publications.filter(({ alert }) => alert),
        [],
      );
    }),
  );

  it.effect("retries an alert after a lost response and a restart, then stops", () =>
    Effect.gen(function* () {
      const runAlerts: Array<ScheduledRunAlerts.ScheduledRunAlert> = [];
      const completedAt = yield* DateTime.now;
      runAlerts.push(
        runAlert("run-1", "notify", completedAt),
        runAlert("run-0", "failed", DateTime.subtract(completedAt, { minutes: 16 })),
      );
      const done = ended("run-1", completedAt);
      yield* TestClock.adjust("1 second");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeTestRelay({
            respond: () => {
              throw new Error("connection closed");
            },
            runAlerts,
          });
          yield* Ref.set(before.currentShell, done);
          yield* before.relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("5 seconds");
          yield* before.relay.drain;
          assert.deepEqual(sent(before.publications), ["notify run-1"]);
        }),
      );

      const after = yield* makeTestRelay({ respond: acceptsAlerts, runAlerts });
      yield* Ref.set(after.currentShell, done);
      yield* after.relay.start();
      yield* TestClock.adjust("1 second");
      yield* after.relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* after.relay.drain;
      assert.deepEqual(sent(after.publications), ["notify run-1", "completed quietly"]);

      const again = yield* makeTestRelay({ respond: acceptsAlerts, runAlerts });
      yield* Ref.set(again.currentShell, done);
      yield* again.relay.start();
      yield* TestClock.adjust("1 second");
      yield* again.relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* again.relay.drain;
      assert.deepEqual(sent(again.publications), []);
    }),
  );
});
