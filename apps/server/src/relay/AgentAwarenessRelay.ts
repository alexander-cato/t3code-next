import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { RunId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import {
  RELAY_RUN_ALERT_MAX_AGE_MS,
  RelayApi,
  RelayAgentActivityPublishRateLimitedError,
  RelayAuthInvalidError,
  type RelayAgentActivityPublishProofPayload,
  type RelayAgentActivityState,
  type RelayRunAlert,
} from "@t3tools/contracts/relay";
import {
  type SubagentRequestAwareness,
  buildAgentAwarenessDeepLink,
  projectThreadAwarenessV2,
  subagentUserWait,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { normalizeRelayIssuer, RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET,
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { EnvironmentSigningKey } from "../cloud/environmentKeys.ts";
import * as ManagedConnectTls from "../cloud/managedConnectTls.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledRunAlerts from "../scheduledTasks/ScheduledRunAlerts.ts";
import { forkParked } from "../serverActivation.ts";

export class AgentAwarenessRelay extends Context.Service<
  AgentAwarenessRelay,
  {
    readonly publishThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
    readonly requestCatchUp: () => Effect.Effect<void>;
    /** Call once the link's credential is gone, before another link is stored. */
    readonly forgetLink: Effect.Effect<void>;
    /** Saved run alerts belong to no account, so another account's link must not store until this succeeds. */
    readonly endSavedRunAlerts: Effect.Effect<void, SqlError.SqlError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/relay/AgentAwarenessRelay") {}

function eventThreadId(event: OrchestrationV2DomainEvent): ThreadId {
  return event.threadId;
}

function shouldPublishAgentAwarenessEvent(
  event: OrchestrationV2DomainEvent,
  foreground: boolean,
): boolean {
  if (event.type === "thread.created" && event.payload.historyOrigin === "v1_import") {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    // Unsettling must not re-alert a dismissed result.
    case "thread.unsettled":
    case "thread.guest-share-updated":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.visit-recorded":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
      return false;
    case "turn-item.updated":
      return (
        turnItemCanChangeUserWait(event.payload) ||
        (!foreground && turnItemUpdateCanEndBackgroundWork(event.payload))
      );
    case "native-subagent-message.updated":
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export const makeAgentAwarenessPublishWorker = Effect.fnUntraced(function* <R>(
  publish: (threadId: ThreadId) => Effect.Effect<void, never, R>,
) {
  const queued = new Set<ThreadId>();
  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(Effect.andThen(publish(threadId))),
  );
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      // Remove queued IDs when processing starts so publication can queue one later update.
      queued.add(threadId);
      return worker.enqueue(threadId);
    }).pipe(Effect.uninterruptible);
  return { enqueue, drain: worker.drain };
});

function agentAwarenessPublishIdentity(
  state: RelayAgentActivityState | null,
  waitRequestId: string | null = null,
  latestRunId: AgentAwarenessThread["latestRunId"] = null,
): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, modelTitle, ...rest } = state;
  // The relay alerts on every result or wait it receives, and picking another model is not a new one.
  const meaningfulState = isHeartbeatPhase(state.phase) ? { ...rest, modelTitle } : rest;
  // A publish pause can hide the running phase between two results, just as
  // a next request reads the same as the last one but is a new wait.
  const id = state.phase === "completed" || state.phase === "failed" ? latestRunId : waitRequestId;
  return JSON.stringify(id === null ? meaningfulState : [meaningfulState, id]);
}

const CLEARED_PUBLISH_IDENTITY = agentAwarenessPublishIdentity(null);

// A published tombstone stays recorded so repeats are skipped, but it is not live state.
function hasLivePublishedState(
  publishedStateByThread: ReadonlyMap<ThreadId, string>,
  threadId: ThreadId,
): boolean {
  const identity = publishedStateByThread.get(threadId);
  return identity !== undefined && identity !== CLEARED_PUBLISH_IDENTITY;
}

function resolveAgentActivityPublishingStartupState(input: {
  readonly relayConfigured: boolean;
  readonly publishEnabled: boolean;
}): "waiting-for-link" | "disabled" | "enabled" {
  if (!input.relayConfigured) {
    return "waiting-for-link";
  }
  return input.publishEnabled ? "enabled" : "disabled";
}

// The relay marks a Live Activity stale 10 minutes after each push, so a long run with no phase
// change must be re-published sooner or iOS shows "Out of date".
const RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;

// Waiting phases are left out: Android keys alerts by phase and time, so a fresh time would re-alert.
function isHeartbeatPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "starting" || phase === "running";
}

function isWaitingPhase(phase: RelayAgentActivityState["phase"] | undefined): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

// Titles and model labels can change without replacing the pending request.
function waitIdentity(
  state: RelayAgentActivityState,
  waitRequestId: string | null,
  latestRunId: AgentAwarenessThread["latestRunId"],
): string {
  return agentAwarenessPublishIdentity(
    { ...state, projectTitle: "", threadTitle: "", modelTitle: "" },
    waitRequestId,
    latestRunId,
  );
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
const RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
const isRelayAuthInvalidError = Schema.is(RelayAuthInvalidError);
const isRelayPublishRateLimitedError = Schema.is(RelayAgentActivityPublishRateLimitedError);
// Older servers must still be able to read every pending clear after rollback.
const PendingRemovalsJson = Schema.fromJsonString(Schema.Array(ThreadId));
const ConfirmedBlocksJson = Schema.fromJsonString(Schema.Array(Schema.Tuple([ThreadId, RunId])));
const encodeConfirmedBlocks = Schema.encodeEffect(ConfirmedBlocksJson);
const encodePendingRemovals = Schema.encodeEffect(PendingRemovalsJson);
// Nothing else re-queues a thread when the network returns, so a lost terminal state is retried until it lands.
const RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS = 60_000;

function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  return detail ? { ...rest, detail } : rest;
}

function relayEnvironmentClient(token: string) {
  return HttpClient.mapRequest(HttpClientRequest.setHeader("authorization", `Bearer ${token}`));
}

function deliveryStats(
  deliveries: ReadonlyArray<{
    readonly ok: boolean;
    readonly queued?: boolean | undefined;
    readonly kind: string;
    readonly apnsStatus?: number | null;
    readonly apnsReason?: string | null;
  }>,
) {
  let queued = 0;
  let successful = 0;
  let failed = 0;
  const failedReasons: string[] = [];
  const kinds = new Set<string>();

  for (const delivery of deliveries) {
    kinds.add(delivery.kind);
    if (delivery.queued) {
      queued += 1;
      continue;
    }
    if (delivery.ok) {
      successful += 1;
      continue;
    }
    failed += 1;
    failedReasons.push(`${delivery.apnsStatus ?? "transport"}:${delivery.apnsReason ?? "unknown"}`);
  }

  return {
    total: deliveries.length,
    queued,
    successful,
    failed,
    kinds: [...kinds],
    failedReasons,
  };
}

const makePublishProof = Effect.fn("makePublishProof")(function* (input: {
  readonly relayIssuer: string;
  readonly environmentId: string;
  readonly threadId: ThreadId;
  readonly state: RelayAgentActivityState | null;
  readonly alert: RelayRunAlert | null;
  readonly jti: string;
}) {
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { minutes: 5 });
  const payload = {
    iss: `t3-env:${input.environmentId}`,
    aud: normalizeRelayIssuer(input.relayIssuer),
    sub: input.environmentId,
    jti: input.jti,
    iat: Math.floor(now.epochMilliseconds / 1_000),
    exp: Math.floor(expiresAt.epochMilliseconds / 1_000),
    environmentId: input.environmentId as RelayAgentActivityPublishProofPayload["environmentId"],
    threadId: input.threadId,
    state: input.state,
    ...(input.alert === null ? {} : { alert: input.alert }),
  } satisfies RelayAgentActivityPublishProofPayload;
  const signingKey = yield* EnvironmentSigningKey;
  return yield* signingKey.sign({ typ: RELAY_ACTIVITY_PUBLISH_TYP, payload });
});

function describeThreadShellForAwareness(
  thread: Option.Option<AgentAwarenessThread>,
): Record<string, unknown> {
  if (Option.isNone(thread)) {
    return { found: false };
  }
  const shell = thread.value;
  return {
    found: true,
    status: shell.status,
    activityRunStatus: shell.activityRunStatus ?? null,
    activeRunId: shell.activeRunId ?? null,
    latestRunId: shell.latestRunId ?? null,
    pendingRuntimeRequestKind: shell.pendingRuntimeRequest?.kind ?? null,
    hasActionableProposedPlan: shell.hasActionableProposedPlan,
  };
}

interface WaitingChild {
  readonly topLevelThreadId: ThreadId;
  alert?: { readonly requestId: string; readonly updatedAt: string };
}

interface SubagentWait extends SubagentRequestAwareness {
  readonly child: WaitingChild;
}

const waitingUser = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null ? subagentUserWait(thread) : null;

const hasSideChatResult = (environmentId: EnvironmentId, thread: AgentAwarenessThread) =>
  thread.lineage.sideChat === true &&
  thread.archivedAt === null &&
  projectThreadAwarenessV2({ environmentId, project: { title: "" }, thread }) !== null;

function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Option.Option<AgentAwarenessThread>;
  readonly project: Option.Option<Project>;
  readonly pendingSubagentRequest: SubagentWait | null;
}): {
  readonly projectId: string | null;
  readonly state: RelayAgentActivityState | null;
  /** The child request behind the state's wait, when the parent isn't waiting itself. */
  readonly subagentWait: SubagentWait | null;
  /** The request the state waits on, the thread's own or its child's. */
  readonly waitRequestId: string | null;
  readonly reason: "snapshot" | "thread-not-found" | "project-not-found";
} {
  if (Option.isNone(input.thread)) {
    return {
      projectId: null,
      state: null,
      subagentWait: null,
      waitRequestId: null,
      reason: "thread-not-found",
    };
  }
  if (Option.isNone(input.project)) {
    return {
      projectId: input.thread.value.projectId,
      state: null,
      subagentWait: null,
      waitRequestId: null,
      reason: "project-not-found",
    };
  }
  const awarenessInput = {
    environmentId: input.environmentId,
    project: input.project.value,
    thread: input.thread.value,
  };
  const state = projectThreadAwarenessV2({
    ...awarenessInput,
    pendingSubagentRequest: input.pendingSubagentRequest,
  });
  const childDrivesWait =
    input.pendingSubagentRequest !== null &&
    state?.phase !== projectThreadAwarenessV2(awarenessInput)?.phase;
  const ownRequest = input.thread.value.pendingRuntimeRequest;
  const subagentWait = childDrivesWait ? input.pendingSubagentRequest : null;
  const directWait =
    subagentWait === null && ownRequest?.kind !== "auth_refresh" ? ownRequest : null;
  // Relay claims include the timestamp. A restart after a rename must recover the same claim.
  const timedState =
    state !== null && isWaitingPhase(state.phase) && directWait !== null
      ? { ...state, updatedAt: DateTime.formatIso(directWait.createdAt) }
      : state;
  return {
    projectId: input.thread.value.projectId,
    state: snoozedCompletion(input.thread.value, state)
      ? null
      : sanitizeRelayAgentActivityState(timedState),
    subagentWait,
    waitRequestId: subagentWait?.requestId ?? directWait?.id ?? null,
    reason: "snapshot",
  };
}

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: { readonly phase: string } | null,
): boolean {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  return snoozedAtCompletion(thread, DateTime.toEpochMillis(thread.latestRunCompletedAt));
}

function snoozedAtCompletion(thread: AgentAwarenessThread, completedAt: number): boolean {
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

function terminalWorkSinceStart(thread: AgentAwarenessThread, startedAt: number): boolean {
  return (
    thread.latestRunCompletedAt != null &&
    DateTime.toEpochMillis(thread.latestRunCompletedAt) > startedAt
  );
}

/** The thread's run alerts that the relay still needs, oldest first. */
function pendingRunAlerts(input: {
  readonly environmentId: EnvironmentId;
  readonly alerts: ReadonlyArray<ScheduledRunAlerts.ScheduledRunAlert>;
  readonly supportsBlockedRuns: boolean;
  readonly thread: Option.Option<AgentAwarenessThread>;
  readonly project: Option.Option<Project>;
  readonly state: RelayAgentActivityState | null;
  readonly nowMs: number;
}): ReadonlyArray<RelayRunAlert> {
  if (Option.isNone(input.thread) || Option.isNone(input.project)) return [];
  const thread = input.thread.value;
  const project = input.project.value;
  // A delegated thread's result reaches the user through its parent.
  if (!isListedThreadLineage(thread.lineage) || thread.delegatedFrom != null) return [];
  return input.alerts.flatMap((alert): ReadonlyArray<RelayRunAlert> => {
    const completedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(alert.completedAt));
    if (alert.acceptedAt !== null) return [];
    if (alert.result === "silent") {
      // It only keeps its own run's state from ringing, however long background work delays that.
      if (alert.runId !== thread.latestRunId || !isTerminalState(input.state)) return [];
    } else if (input.nowMs - completedAt > RELAY_RUN_ALERT_MAX_AGE_MS) {
      return [];
    }
    const title = alert.result === "silent" ? undefined : alert.title?.trim();
    return [
      {
        runId: alert.runId,
        result: alert.result,
        ...(input.supportsBlockedRuns && alert.result === "notify" && alert.permissionDenied
          ? { permissionDenied: true as const }
          : {}),
        ...(title ? { title } : {}),
        completedAt: alert.completedAt,
        threadTitle: thread.title,
        projectTitle: project.title,
        deepLink: buildAgentAwarenessDeepLink({
          environmentId: input.environmentId,
          threadId: thread.id,
        }),
      },
    ];
  });
}

/** A relay that has not shown it delivers run alerts has no use for what the run reported. */
function withoutResultTitle({ title: _title, ...alert }: RelayRunAlert): RelayRunAlert {
  return alert;
}

function isTerminalState(state: RelayAgentActivityState | null): boolean {
  return state?.phase === "completed" || state?.phase === "failed";
}

export function resolveAgentAwarenessRelayActiveThreadIds(input: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: number;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
}): ReadonlyArray<ThreadId> {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads
    .filter((thread) => {
      // Publishing a waiting subagent republishes its top-level thread.
      if (subagentUserWait(thread) !== null) return true;
      const project = projectById.get(thread.projectId);
      if (!project) {
        return false;
      }
      const state = projectThreadAwarenessV2({
        environmentId: input.environmentId,
        project,
        thread,
      });
      return (
        state !== null &&
        (state.phase !== "completed" && state.phase !== "failed"
          ? true
          : terminalWorkSinceStart(thread, input.startedAt))
      );
    })
    .map((thread) => thread.id);
}

export interface AgentAwarenessSource {
  readonly threads: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getAgentAwarenessSnapshot" | "streamReactorEvents"
  >;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById" | "snapshot">;
  readonly runAlerts: ScheduledRunAlerts.ScheduledRunAlerts["Service"];
}

/** @public */
export const makeWithSource = Effect.fn("AgentAwarenessRelay.makeWithSource")(function* ({
  threads,
  projects,
  runAlerts,
}: AgentAwarenessSource) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  const signingKey = yield* EnvironmentSigningKey;
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const catchUpRequests = yield* Queue.dropping<void>(1);
  const catchUpIdle = yield* Latch.make(true);
  const publishedStateByThreadRef = yield* Ref.make(new Map<ThreadId, string>());
  // Threads last published as starting or running, the only ones the heartbeat renews. True once
  // the sweep owes one a re-publish, and until that publish succeeds, so a failed one is retried.
  const heartbeatDueByWorkingThread = new Map<ThreadId, boolean>();
  // A project rename emits no thread event, so the sweep re-reads waiting threads. The thread's time
  // can move without a new wait, so a rename keeps the published time and Android does not re-alert.
  const publishedWaitByThread = new Map<
    ThreadId,
    { readonly identity: string; readonly updatedAt: string }
  >();
  // Android keys alerts by phase and time. Keep each child's first alert time
  // even when a sibling's newer request temporarily takes over the parent row.
  const subagentRequests = new Map<ThreadId, WaitingChild>();
  // Removals and terminal updates the relay has not confirmed. Persisted because a restart loses
  // the hold and retry timers, and nothing else re-sends them; the relay would show a live row
  // as running until its TTL.
  const readList = <A>(key: string, schema: Schema.Codec<ReadonlyArray<A>, string>) =>
    secrets.get(key).pipe(
      Effect.map((bytes) =>
        Option.isSome(bytes)
          ? Option.getOrElse(
              Schema.decodeOption(schema)(new TextDecoder().decode(bytes.value)),
              () => [],
            )
          : [],
      ),
      Effect.orElseSucceed(() => []),
    );
  const pendingRemovals = new Set(
    yield* readList(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, PendingRemovalsJson),
  );
  const savedBlocks = yield* readList(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET, ConfirmedBlocksJson);
  const confirmedBlocks = new Map(savedBlocks.filter(([id]) => pendingRemovals.has(id)));
  const saveConfirmedBlocks = Effect.suspend(() =>
    confirmedBlocks.size === 0
      ? secrets.remove(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET)
      : encodeConfirmedBlocks([...confirmedBlocks]).pipe(
          Effect.flatMap((json) =>
            secrets.set(AGENT_ACTIVITY_CONFIRMED_BLOCKS_SECRET, new TextEncoder().encode(json)),
          ),
        ),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to save confirmed agent activity blocks", { error }),
    ),
  );
  if (savedBlocks.length !== confirmedBlocks.size) yield* saveConfirmedBlocks;
  const setPendingRemoval = Effect.fnUntraced(function* (
    threadId: ThreadId,
    pending: boolean,
    confirmedBlock?: RunId,
  ) {
    if (pendingRemovals.has(threadId) !== pending) {
      if (pending) pendingRemovals.add(threadId);
      else pendingRemovals.delete(threadId);
      yield* encodePendingRemovals([...pendingRemovals]).pipe(
        Effect.flatMap((json) =>
          secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, new TextEncoder().encode(json)),
        ),
        Effect.catch((error) =>
          Effect.logWarning("failed to save pending agent activity removals", { error }),
        ),
      );
    }
    if (!pending) {
      if (confirmedBlocks.delete(threadId)) yield* saveConfirmedBlocks;
    } else if (confirmedBlock !== undefined && confirmedBlocks.get(threadId) !== confirmedBlock) {
      confirmedBlocks.set(threadId, confirmedBlock);
      yield* saveConfirmedBlocks;
    }
  });

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((bytes) =>
          Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : null,
        ),
      );

  const readRelayConfig = Effect.gen(function* () {
    const [url, issuer, environmentCredential] = yield* Effect.all(
      [
        readSecretString(RELAY_URL_SECRET),
        readSecretString(RELAY_ISSUER_SECRET),
        readSecretString(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      ],
      { concurrency: "unbounded" },
    );
    return url && environmentCredential
      ? { url, issuer: issuer ?? url, environmentCredential }
      : null;
  });

  const pinnedTls = yield* ManagedConnectTls.configured.pipe(Effect.orElseSucceed(() => true));
  const readPublishAgentActivityEnabled = pinnedTls
    ? Effect.succeed(false)
    : readSecretString(PUBLISH_AGENT_ACTIVITY_SECRET).pipe(
        Effect.map(isAgentActivityPublishingEnabledValue),
      );

  const makeRelayClient = (relayConfig: {
    readonly url: string;
    readonly environmentCredential: string;
  }) =>
    HttpApiClient.make(RelayApi, {
      baseUrl: relayConfig.url,
      transformClient: relayEnvironmentClient(relayConfig.environmentCredential),
    });

  let cachedRelayClient: Effect.Success<ReturnType<typeof makeRelayClient>> | undefined;
  let publishedRelayConfig: NonNullable<Effect.Success<typeof readRelayConfig>> | undefined;

  // Confirm through the same worker so tombstones cannot race live updates; recovery clears the deadline.
  const publishConfirmDeadlines = new Map<ThreadId, number>();
  // Threads whose confirmation holds a completion, so a thread that settles during the hold still alerts.
  const heldCompletions = new Set<ThreadId>();
  let schedulePublishConfirm: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // Bumped when the link is forgotten, so nothing armed or in flight under it reaches the next.
  let linkGeneration = 0;
  const publishRetries = new Map<
    ThreadId,
    { readonly attempts: number; timer: Fiber.Fiber<void> | undefined }
  >();
  const cancelPublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const retry = publishRetries.get(threadId);
    publishRetries.delete(threadId);
    if (retry?.timer !== undefined) yield* Fiber.interrupt(retry.timer);
  });
  const cancelPublishRetries = Effect.suspend(() =>
    Effect.forEach([...publishRetries.keys()], cancelPublishRetry, { discard: true }),
  );
  let schedulePublishRetry: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // A not_authorized rejection is permanent for this credential; relinking stores a new one.
  let rejectedEnvironmentCredential: string | undefined;
  let enqueueTopLevelPublish: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  // The relay limits publishes per environment, so a 429 pauses every thread. Threads that change
  // during the pause publish their latest state once when it ends.
  let publishPausedUntilMs = 0;
  const pausedThreads = new Set<ThreadId>();
  // Whether this connection's relay delivers run alerts. Learned from its responses.
  let relayTakesRunAlerts = false;
  let relaySupportsBlockedRuns: boolean | undefined;
  let probe: { threads: Set<ThreadId>; idle: Latch.Latch } | undefined;
  // The serial publisher stays available for unrelated threads during a slow health request.
  const probeBlockedRuns = Effect.fnUntraced(function* (threadId: ThreadId, url: string) {
    if (probe) {
      probe.threads.add(threadId);
      return;
    }
    const current = { threads: new Set([threadId]), idle: yield* Latch.make(false) };
    probe = current;
    yield* Effect.gen(function* () {
      const client = yield* HttpApiClient.make(RelayApi, { baseUrl: url });
      const health = yield* client.health.health().pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => undefined),
      );
      if (probe !== current) return;
      if (health?.ok) relaySupportsBlockedRuns = health.supportsBlockedRuns === true;
      for (const id of current.threads) {
        if (probe !== current) return;
        if (relaySupportsBlockedRuns === undefined) yield* schedulePublishRetry(id);
        else yield* enqueueTopLevelPublish(id);
      }
      if (probe === current) probe = undefined;
    }).pipe(Effect.ensuring(current.idle.open), Effect.forkIn(scope));
  });
  const pausePublishing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    retryAfterSeconds: number,
  ) {
    pausedThreads.add(threadId);
    yield* cancelPublishRetry(threadId);
    const now = yield* Clock.currentTimeMillis;
    if (now < publishPausedUntilMs) return;
    publishPausedUntilMs = now + retryAfterSeconds * 1_000;
    yield* Effect.logWarning("CCloud is rate limiting agent activity; pausing publishes", {
      retryAfterSeconds,
    });
    yield* Effect.sleep(retryAfterSeconds * 1_000).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const threads = [...pausedThreads];
          pausedThreads.clear();
          return Effect.forEach(threads, (id) => enqueueTopLevelPublish(id), { discard: true });
        }),
      ),
      Effect.forkIn(scope),
    );
  });
  const resetPublishedConnection = Effect.gen(function* () {
    publishedRelayConfig = undefined;
    cachedRelayClient = undefined;
    relayTakesRunAlerts = false;
    publishConfirmDeadlines.clear();
    heldCompletions.clear();
    heartbeatDueByWorkingThread.clear();
    publishedWaitByThread.clear();
    relaySupportsBlockedRuns = undefined;
    probe = undefined;
    yield* Ref.set(publishedStateByThreadRef, new Map());
  });

  // Everything published or owed belongs to the link, so the next link must not replay it. This
  // never waits on a publish: unlink has to answer within the CLI's deadline. The rate limit is
  // the environment's, so its deadline stays.
  const forgetLink = Effect.suspend(() => {
    linkGeneration += 1;
    pendingRemovals.clear();
    confirmedBlocks.clear();
    pausedThreads.clear();
    return Effect.all(
      [
        cancelPublishRetries,
        resetPublishedConnection,
        saveConfirmedBlocks,
        secrets
          .remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to clear pending agent activity removals", { error }),
            ),
          ),
      ],
      { discard: true },
    );
  }).pipe(Effect.uninterruptible, Effect.withSpan("AgentAwarenessRelay.forgetLink"));

  const publishThreadUnsafe = Effect.fn("publishThreadUnsafe")(function* (threadId: ThreadId) {
    const publishAgentActivity = yield* readPublishAgentActivityEnabled;
    if (!publishAgentActivity) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; publication disabled", {
        threadId,
      });
      return;
    }
    const relayConfig = yield* readRelayConfig;
    if (!relayConfig) {
      yield* cancelPublishRetries;
      yield* resetPublishedConnection;
      yield* Effect.logDebug("agent activity publish skipped; relay link credentials unavailable", {
        threadId,
      });
      return;
    }
    if (relayConfig.environmentCredential === rejectedEnvironmentCredential) {
      yield* cancelPublishRetries;
      yield* Effect.logDebug("agent activity publish skipped; relay rejected this link", {
        threadId,
      });
      return;
    }
    if (
      publishedRelayConfig?.url !== relayConfig.url ||
      publishedRelayConfig.issuer !== relayConfig.issuer ||
      publishedRelayConfig.environmentCredential !== relayConfig.environmentCredential
    ) {
      yield* resetPublishedConnection;
      publishedRelayConfig = relayConfig;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;

    const publishState = Effect.fn("relay.agent_activity.publish")(function* (input: {
      readonly projectId: string | null;
      readonly state: RelayAgentActivityState | null;
      readonly alert?: RelayRunAlert;
      readonly reason: string;
    }) {
      if (cachedRelayClient === undefined) {
        cachedRelayClient = yield* makeRelayClient(relayConfig);
      }
      const relayClient = cachedRelayClient;
      const alert =
        input.alert === undefined || relayTakesRunAlerts
          ? input.alert
          : withoutResultTitle(input.alert);
      const proof = yield* makePublishProof({
        relayIssuer: relayConfig.issuer,
        environmentId,
        threadId,
        state: input.state,
        alert: alert ?? null,
        jti: yield* random.uuidV4(),
      }).pipe(Effect.provideService(EnvironmentSigningKey, signingKey));

      yield* Effect.logInfo("publishing agent activity for thread", {
        environmentId,
        threadId,
        projectId: input.projectId,
        statePhase: input.state?.phase ?? null,
        hasState: input.state !== null,
        alertRunId: input.alert?.runId ?? null,
        reason: input.reason,
      });

      // A run alert can publish a result before confirmation. A lost response must not strand it.
      if (isTerminalState(input.state) || input.state?.blockedRunId !== undefined)
        yield* setPendingRemoval(threadId, true);
      const response = yield* relayClient.server
        .publishAgentActivity({
          params: {
            environmentId,
            threadId,
          },
          payload: {
            state: input.state,
            ...(alert === undefined ? {} : { alert }),
            proof,
          },
        })
        .pipe(Effect.timeout("10 seconds"));

      yield* Effect.logInfo("agent activity publish completed", {
        environmentId,
        threadId,
        ok: response.ok,
        deliveries: deliveryStats(response.deliveries),
      });
      relayTakesRunAlerts = response.acceptedAlertRunId !== undefined;
      return (
        input.alert !== undefined && (response.acceptedAlertRunId ?? null) === input.alert.runId
      );
    });

    // Read only this thread; full shell reads would make each activity event scale with all threads.
    const threadShell = yield* readAwarenessThread(threadId);
    yield* trackSubagentRequest(threadId, threadShell);
    const publishedStateByThread = yield* Ref.get(publishedStateByThreadRef);
    const relayMayHoldRow =
      hasLivePublishedState(publishedStateByThread, threadId) || pendingRemovals.has(threadId);
    if (
      threadShell !== null &&
      !isListedThreadLineage(threadShell.lineage) &&
      !relayMayHoldRow &&
      (!heldCompletions.has(threadId) || threadShell.activeRunId !== null) &&
      !hasSideChatResult(environmentId, threadShell)
    ) {
      // Subagents and unfinished side chats have no relay rows to clear; per-event tombstones would needlessly redeliver user aggregates.
      // A side chat that resumes during the hold drops the result the relay never saw.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      return;
    }
    const savedRunAlerts = yield* runAlerts.forThread(threadId);
    // Run alerts predate blocked runs. Probe without credentials only when a denial needs routing,
    // including the first publication after a restart.
    if (
      relaySupportsBlockedRuns === undefined &&
      (threadShell?.latestRunPermissionDenied ||
        savedRunAlerts.some((alert) => alert.permissionDenied && alert.acceptedAt === null))
    ) {
      if (
        threadShell?.latestRunPermissionDenied &&
        (relayMayHoldRow || terminalWorkSinceStart(threadShell, startedAt))
      ) {
        yield* setPendingRemoval(threadId, true);
      }
      yield* probeBlockedRuns(threadId, relayConfig.url);
      return "probing" as const;
    }
    const supportsBlockedRuns = relaySupportsBlockedRuns === true;
    const thread =
      threadShell === null || threadShell.archivedAt !== null
        ? Option.none<AgentAwarenessThread>()
        : Option.some(
            !supportsBlockedRuns && threadShell.latestRunPermissionDenied
              ? { ...threadShell, latestRunPermissionDenied: false }
              : threadShell,
          );
    const project = Option.isSome(thread)
      ? yield* projects.getById(thread.value.projectId)
      : Option.none<Project>();
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread,
      project,
      pendingSubagentRequest: yield* currentSubagentRequestFor(threadId),
    });
    const publishIdentity = agentAwarenessPublishIdentity(
      snapshot.state,
      snapshot.waitRequestId,
      threadShell?.latestRunId,
    );
    const acceptedResults = new Map(
      savedRunAlerts.flatMap((alert) =>
        alert.acceptedAt === null ? [] : [[alert.runId, alert.result] as const],
      ),
    );
    // Ended now, because a later approval, failure or wake would make the thread look awake then.
    for (const alert of savedRunAlerts) {
      if (
        alert.acceptedAt === null &&
        alert.result === "notify" &&
        Option.isSome(thread) &&
        ((supportsBlockedRuns &&
          alert.permissionDenied &&
          thread.value.lastVisitedAt != null &&
          !DateTime.isGreaterThan(
            DateTime.makeUnsafe(alert.completedAt),
            thread.value.lastVisitedAt,
          )) ||
          snoozedAtCompletion(
            thread.value,
            DateTime.toEpochMillis(DateTime.makeUnsafe(alert.completedAt)),
          ))
      ) {
        yield* runAlerts.markAccepted(alert);
        acceptedResults.set(alert.runId, alert.result);
      }
    }
    const alertsReadAtMs = (yield* DateTime.now).epochMilliseconds;
    const runAlertsFor = (state: RelayAgentActivityState | null) =>
      pendingRunAlerts({
        environmentId,
        alerts: savedRunAlerts,
        supportsBlockedRuns,
        thread,
        project,
        state,
        nowMs: alertsReadAtMs,
      }).filter((alert) => !acceptedResults.has(alert.runId));
    const latestRunId = threadShell?.latestRunId ?? null;
    const blockedRunId =
      supportsBlockedRuns && threadShell?.latestRunPermissionDenied && snapshot.state !== null
        ? latestRunId
        : null;
    const confirmedBlock = blockedRunId !== null && confirmedBlocks.get(threadId) === blockedRunId;
    const blockedCompletion = snapshot.state?.phase === "completed" && blockedRunId !== null;
    // An outstanding block must be revisited after restart, even if it predates startup.
    const keepForVisit = blockedCompletion || confirmedBlock;
    // Keep the completion's snooze and confirmation gates. Only delivery uses the input
    // channel, so "Only when needed" still reports a blocked run.
    const notificationState = (state: RelayAgentActivityState | null) => {
      const accepted = latestRunId === null ? undefined : acceptedResults.get(latestRunId);
      if (state === null) return null;
      // A retry can complete the same run after its setup failure already alerted.
      const alreadyAlerted =
        isTerminalState(state) &&
        accepted !== undefined &&
        (accepted === "failed") === (state.phase === "failed");
      if (state.phase === "completed" && blockedRunId !== null) {
        return {
          ...state,
          phase: "waiting_for_input" as const,
          blockedRunId,
          ...(confirmedBlock || alreadyAlerted ? { suppressAlert: true as const } : {}),
        };
      }
      // A rename advances the thread clock. The result's own time survives a
      // restart and keeps both its delivery identity and its freshness window.
      const result =
        isTerminalState(state) && threadShell?.latestRunCompletedAt != null
          ? { ...state, updatedAt: DateTime.formatIso(threadShell.latestRunCompletedAt) }
          : state;
      return alreadyAlerted ? { ...result, suppressAlert: true as const } : result;
    };
    // False once a relay that predates run alerts takes the state that came with one.
    const sendRunAlerts = Effect.fnUntraced(function* (
      state: RelayAgentActivityState | null,
      reason: string,
    ) {
      const projectId = snapshot.projectId;
      for (const alert of runAlertsFor(state)) {
        const accepted = yield* publishState({
          projectId,
          state: notificationState(state),
          alert,
          reason,
        }).pipe(withRelayClientTracing);
        if (!accepted) {
          // That relay rang from the run's state, so a restart must not send the run again.
          const latest = savedRunAlerts.find(({ runId }) => runId === latestRunId);
          if (latest !== undefined && isTerminalState(state)) {
            yield* runAlerts.markAccepted(latest);
          }
          return false;
        }
        yield* runAlerts.markAccepted(alert);
        acceptedResults.set(alert.runId, alert.result);
      }
      return true;
    });
    const publishStateWithAlerts = Effect.fnUntraced(function* (
      state: RelayAgentActivityState | null,
      reason: string,
    ) {
      if (!(yield* sendRunAlerts(state, reason))) return;
      yield* publishState({
        projectId: snapshot.projectId,
        state: notificationState(state),
        reason,
      }).pipe(withRelayClientTracing);
    });
    // An alert belongs to its run, so it does not wait for the thread's state to settle.
    if (relayTakesRunAlerts) yield* sendRunAlerts(snapshot.state, snapshot.reason);
    if (
      isTerminalState(snapshot.state) &&
      !relayMayHoldRow &&
      runAlertsFor(snapshot.state).every((alert) => alert.result === "silent")
    ) {
      if (Option.isNone(thread) || !terminalWorkSinceStart(thread.value, startedAt)) return;
    }
    const heartbeatDue =
      heartbeatDueByWorkingThread.get(threadId) === true &&
      isHeartbeatPhase(snapshot.state?.phase) &&
      publishedStateByThread.get(threadId) === publishIdentity;
    if (
      publishedStateByThread.get(threadId) === publishIdentity &&
      !heartbeatDue &&
      // After an earlier clear, a held completion still has to alert and a result the relay may
      // hold still has to clear.
      !(snapshot.state === null && (heldCompletions.has(threadId) || pendingRemovals.has(threadId)))
    ) {
      // Clear moot deadlines so later transient nulls cannot skip their deferral window.
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
      yield* setPendingRemoval(threadId, keepForVisit);
      yield* Effect.logDebug("agent activity publish skipped; projected state unchanged", {
        environmentId,
        threadId,
        reason: snapshot.reason,
      });
      return;
    }

    // Confirm tombstones over live state to avoid removing active cards.
    // Confirm completion: a run can end moments before its continuation starts, and the relay
    // alerts on every move into completed.
    const isTerminalOrRemoved =
      snapshot.state === null ||
      snapshot.state.phase === "completed" ||
      snapshot.state.phase === "failed";
    // A running side chat publishes nothing, so its old result clears at once: the relay alerts
    // only on a move into a result, and a quick next run would otherwise stay silent.
    const sideChatResumed =
      Option.isSome(thread) &&
      thread.value.lineage.sideChat === true &&
      thread.value.activeRunId !== null;
    const requiresConfirmation =
      snapshot.state === null ? !sideChatResumed : snapshot.state.phase === "completed";
    if ((isTerminalOrRemoved && relayMayHoldRow) || blockedCompletion)
      yield* setPendingRemoval(threadId, true);
    if (requiresConfirmation) {
      if (snapshot.state?.phase === "completed") heldCompletions.add(threadId);
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const deadline = publishConfirmDeadlines.get(threadId);
      if (deadline === undefined) {
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Effect.logInfo("agent activity publish deferred pending confirmation", {
          environmentId,
          threadId,
          reason: snapshot.reason,
          statePhase: snapshot.state?.phase ?? null,
          shell: describeThreadShellForAwareness(thread),
        });
        yield* schedulePublishConfirm(threadId);
        return;
      }
      if (nowMs < deadline) {
        return;
      }
      yield* Effect.logInfo("agent activity deferred publish confirmed", {
        environmentId,
        threadId,
        reason: snapshot.reason,
        statePhase: snapshot.state?.phase ?? null,
        shell: describeThreadShellForAwareness(thread),
      });
      // Settled during the hold, not resumed: alert the current completion, then clear the card
      // on a new window. Only settlement may hide it; queued or silent runs also project to null.
      const unsettled =
        snapshot.state === null &&
        heldCompletions.has(threadId) &&
        Option.isSome(thread) &&
        thread.value.settledOverride === "settled"
          ? resolveAgentAwarenessRelayPublishSnapshot({
              environmentId,
              thread: Option.some({ ...thread.value, settledOverride: null }),
              project,
              pendingSubagentRequest: null,
            })
          : null;
      if (unsettled?.state?.phase === "completed") {
        const completion = unsettled.state;
        yield* publishStateWithAlerts(completion, unsettled.reason);
        heldCompletions.delete(threadId);
        publishedWaitByThread.delete(threadId);
        publishConfirmDeadlines.set(threadId, nowMs + 5_000);
        yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
          new Map(publishedStates).set(
            threadId,
            agentAwarenessPublishIdentity(completion, null, threadShell?.latestRunId),
          ),
        );
        yield* schedulePublishConfirm(threadId);
        return;
      }
    } else {
      publishConfirmDeadlines.delete(threadId);
      heldCompletions.delete(threadId);
    }

    if (snapshot.reason === "thread-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; thread not found", {
        environmentId,
        threadId,
      });
    } else if (snapshot.reason === "project-not-found") {
      yield* Effect.logDebug("publishing agent activity tombstone; project not found", {
        environmentId,
        threadId,
        projectId: snapshot.projectId,
      });
    }

    const childWait = snapshot.subagentWait;
    const childAlert = childWait?.child.alert;
    const publishedWait = publishedWaitByThread.get(threadId);
    const projectedState =
      snapshot.state !== null &&
      childAlert !== undefined &&
      childAlert.requestId === childWait?.requestId
        ? { ...snapshot.state, updatedAt: childAlert.updatedAt }
        : snapshot.state !== null &&
            publishedWait !== undefined &&
            publishedWait.identity ===
              waitIdentity(snapshot.state, snapshot.waitRequestId, latestRunId)
          ? { ...snapshot.state, updatedAt: publishedWait.updatedAt }
          : snapshot.state;
    // A fresh time makes the relay push again, which renews the activity's stale date.
    const state =
      heartbeatDue && projectedState !== null
        ? { ...projectedState, updatedAt: DateTime.formatIso(yield* DateTime.now) }
        : projectedState;
    yield* publishStateWithAlerts(state, snapshot.reason);
    if (state !== null && childWait !== null) {
      childWait.child.alert = { requestId: childWait.requestId, updatedAt: state.updatedAt };
    }
    publishConfirmDeadlines.delete(threadId);
    heldCompletions.delete(threadId);
    if (isHeartbeatPhase(state?.phase)) {
      heartbeatDueByWorkingThread.set(threadId, false);
    } else {
      heartbeatDueByWorkingThread.delete(threadId);
    }
    if (state !== null && (blockedCompletion || isWaitingPhase(state.phase))) {
      publishedWaitByThread.set(threadId, {
        identity: waitIdentity(state, snapshot.waitRequestId, latestRunId),
        updatedAt: state.updatedAt,
      });
    } else {
      publishedWaitByThread.delete(threadId);
    }
    yield* Ref.update(publishedStateByThreadRef, (publishedStates) =>
      new Map(publishedStates).set(threadId, publishIdentity),
    );
    yield* setPendingRemoval(threadId, keepForVisit, blockedCompletion ? blockedRunId : undefined);
  });

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  // The subagent helpers below are untraced: they run per event inside
  // publishThreadUnsafe, whose span already covers them.
  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const trackSubagentRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const requestId = waitingUser(threadShell)?.id;
    const previous = subagentRequests.get(threadId);
    // An unchanged wait still republishes its parent: a relink catch-up reaches it only here.
    if (threadShell === null || requestId === undefined) {
      if (previous === undefined) return;
      subagentRequests.delete(threadId);
      yield* enqueueTopLevelPublish(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    if (previous === undefined) subagentRequests.set(threadId, { topLevelThreadId });
    yield* enqueueTopLevelPublish(topLevelThreadId);
  });

  // The map can miss a child's update while publishing is off or the relay is
  // unlinked, so each waiting child is re-read before its parent is published.
  const currentSubagentRequestFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: SubagentWait | null = null;
    for (const [childId, entry] of subagentRequests) {
      if (entry.topLevelThreadId !== topLevelThreadId) continue;
      const child = yield* readAwarenessThread(childId);
      const wait = waitingUser(child);
      if (child === null || wait === null) {
        subagentRequests.delete(childId);
        continue;
      }
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          child: entry,
          requestId: wait.id,
          updatedAt: child.updatedAt,
          waitsForInput: wait.waitsForInput,
        };
      }
    }
    return pending;
  });

  const processThreadPublish = Effect.fnUntraced(function* (threadId: ThreadId) {
    const generation = linkGeneration;
    const retry = publishRetries.get(threadId);
    if (retry?.timer !== undefined) {
      const timer = retry.timer;
      retry.timer = undefined;
      yield* Fiber.interrupt(timer);
    }
    if ((yield* Clock.currentTimeMillis) < publishPausedUntilMs) {
      pausedThreads.add(threadId);
      return yield* cancelPublishRetry(threadId);
    }
    yield* publishThreadUnsafe(threadId).pipe(
      Effect.tap((result) => (result === "probing" ? Effect.void : cancelPublishRetry(threadId))),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause) || generation !== linkGeneration) return Effect.void;
        const error = Cause.findErrorOption(cause);
        const rejectedCredential = publishedRelayConfig?.environmentCredential;
        if (
          rejectedCredential !== undefined &&
          Option.isSome(error) &&
          isRelayAuthInvalidError(error.value) &&
          error.value.reason === "not_authorized"
        ) {
          rejectedEnvironmentCredential = rejectedCredential;
          return Effect.logWarning(
            "CCloud rejected this environment's link; agent activity publishing stops until it is linked again",
          ).pipe(Effect.andThen(cancelPublishRetries));
        }
        if (Option.isSome(error) && isRelayPublishRateLimitedError(error.value)) {
          return pausePublishing(threadId, error.value.retryAfterSeconds);
        }
        return Effect.logWarning("agent activity publish failed", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.andThen(schedulePublishRetry(threadId)));
      }),
      Effect.withSpan("AgentAwarenessRelay.publishThread"),
    );
    // The link was forgotten while this publish ran, so what it recorded belongs to no link.
    if (generation !== linkGeneration) yield* forgetLink;
  });

  const worker = yield* makeAgentAwarenessPublishWorker(processThreadPublish);
  const enqueueThreadPublish = (threadId: ThreadId) =>
    cancelPublishRetry(threadId).pipe(Effect.andThen(worker.enqueue(threadId)));
  enqueueTopLevelPublish = enqueueThreadPublish;
  const drain = (id?: ThreadId) =>
    worker.drain.pipe(
      Effect.andThen(
        Effect.suspend(() =>
          probe && (id === undefined || probe.threads.has(id)) ? probe.idle.await : Effect.void,
        ),
      ),
      Effect.andThen(worker.drain),
    );
  const publishThread: AgentAwarenessRelay["Service"]["publishThread"] = (threadId) =>
    enqueueThreadPublish(threadId).pipe(Effect.andThen(drain(threadId)));

  schedulePublishRetry = Effect.fnUntraced(function* (threadId: ThreadId) {
    const attempts = publishRetries.get(threadId)?.attempts ?? 0;
    const delayMs =
      RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS[attempts] ?? RELAY_AGENT_ACTIVITY_STEADY_RETRY_DELAY_MS;
    if (attempts === RELAY_AGENT_ACTIVITY_RETRY_DELAYS_MS.length) {
      yield* Effect.logWarning(
        "agent activity publish retry budget exhausted; retrying every minute",
        {
          threadId,
        },
      );
    }
    const retry = {
      attempts: attempts + 1,
      timer: undefined as Fiber.Fiber<void> | undefined,
    };
    publishRetries.set(threadId, retry);
    const timer = yield* Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (publishRetries.get(threadId) !== retry) return Effect.void;
          retry.timer = undefined;
          return worker.enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
    if (publishRetries.get(threadId) !== retry) {
      yield* Fiber.interrupt(timer);
    } else {
      retry.timer = timer;
    }
  });

  const publishActiveThreadsUnsafe = Effect.gen(function* () {
    const relayUrl = yield* readSecretString(RELAY_URL_SECRET).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!relayUrl) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const publishAgentActivity = yield* readPublishAgentActivityEnabled.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!publishAgentActivity) {
      yield* Effect.logDebug("agent activity snapshot skipped; publication disabled");
      return "disabled" as const;
    }
    const relayConfig = yield* readRelayConfig.pipe(Effect.orElseSucceed(() => null));
    if (!relayConfig) {
      yield* Effect.logDebug("agent activity snapshot skipped; relay link credentials unavailable");
      return "unlinked" as const;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const projectSnapshot = yield* projects.snapshot;
    const activitySnapshot = yield* threads.getAgentAwarenessSnapshot(undefined, {
      completedAfter: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
    });
    const activeThreadIds = new Set([
      ...resolveAgentAwarenessRelayActiveThreadIds({
        environmentId,
        startedAt,
        projects: projectSnapshot.projects,
        threads: activitySnapshot.threads,
      }),
      ...pendingRemovals,
      ...(yield* runAlerts.pendingThreadIds),
    ]);
    if (activeThreadIds.size === 0) {
      yield* Effect.logDebug("agent activity snapshot has no publishable threads");
      return "published" as const;
    }
    yield* Effect.logInfo("publishing active agent activity snapshot", {
      count: activeThreadIds.size,
    });
    yield* Effect.forEach(activeThreadIds, enqueueThreadPublish, { discard: true });
    yield* worker.drain;
    return "published" as const;
  });

  // Many environments never link, so while unlinked the retry backs off from 5
  // s to 60 s. A linked environment keeps the 5 s retry, because `t3 connect
  // publish` can turn publishing on from another process. Keep this untraced:
  // an unlinked environment can retry for the lifetime of the process.
  const publishActiveThreadsWhenConfigured = Effect.fnUntraced(function* (
    logEnabledWhenReady: boolean,
  ) {
    let unlinkedRetryDelayMs = 5_000;
    while (true) {
      const result = yield* catchUpIdle.close.pipe(
        Effect.andThen(publishActiveThreadsUnsafe),
        Effect.orElseSucceed(() => "failed" as const),
        Effect.tap((outcome) => {
          if (outcome !== "published" || !logEnabledWhenReady) return Effect.void;
          return readRelayConfig.pipe(
            Effect.orElseSucceed(() => null),
            Effect.flatMap((relayConfig) =>
              Effect.logInfo("agent activity publishing enabled after link reconciliation", {
                relayUrl: relayConfig?.url,
              }),
            ),
          );
        }),
        Effect.ensuring(catchUpIdle.open),
      );
      if (result === "published") {
        logEnabledWhenReady = false;
        unlinkedRetryDelayMs = 5_000;
        yield* Queue.take(catchUpRequests);
        continue;
      }
      const retryDelayMs = result === "unlinked" ? unlinkedRetryDelayMs : 5_000;
      yield* Effect.race(Effect.sleep(retryDelayMs), Queue.take(catchUpRequests));
      if (result === "unlinked") {
        unlinkedRetryDelayMs = Math.min(unlinkedRetryDelayMs * 2, 60_000);
      }
    }
  });

  schedulePublishConfirm = (threadId) => {
    const generation = linkGeneration;
    return Effect.forkIn(
      Effect.sleep("5 seconds").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            generation === linkGeneration ? worker.enqueue(threadId) : Effect.void,
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("deferred agent activity confirmation failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);
  };

  const start: AgentAwarenessRelay["Service"]["start"] = Effect.fn("AgentAwarenessRelay.start")(
    function* () {
      const [relayConfig, publishEnabled] = yield* Effect.all([
        readRelayConfig.pipe(Effect.orElseSucceed(() => null)),
        readPublishAgentActivityEnabled.pipe(Effect.orElseSucceed(() => false)),
      ]);
      const startupState = resolveAgentActivityPublishingStartupState({
        relayConfigured: relayConfig !== null,
        publishEnabled,
      });
      switch (startupState) {
        case "waiting-for-link":
          yield* Effect.logInfo(
            "agent activity publishing standby; waiting for CCloud link reconciliation",
          );
          break;
        case "disabled":
          yield* Effect.logInfo("agent activity publishing disabled by CCloud configuration");
          break;
        case "enabled":
          yield* Effect.logInfo("agent activity publishing enabled", {
            relayUrl: relayConfig?.url,
          });
          break;
      }
      yield* forkParked(
        Effect.sleep("1 second").pipe(
          Effect.andThen(publishActiveThreadsWhenConfigured(startupState !== "enabled")),
        ),
      );
      yield* forkParked(
        Effect.forever(
          Effect.sleep(RELAY_AGENT_ACTIVITY_HEARTBEAT_INTERVAL_MS).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                // Marked before any enqueue yields, so a thread that finishes meanwhile stays gone.
                const threadIds = [...heartbeatDueByWorkingThread.keys()];
                for (const threadId of threadIds) heartbeatDueByWorkingThread.set(threadId, true);
                return Effect.forEach(
                  [...threadIds, ...publishedWaitByThread.keys()],
                  enqueueThreadPublish,
                  {
                    discard: true,
                  },
                );
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("agent activity heartbeat sweep failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      );
      const isForegroundItem = makeForegroundWorkTracker();
      yield* forkParked(
        Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) => {
          const threadId = eventThreadId(event);
          const visitedWait =
            (event.type === "thread.visited" || event.type === "thread.visit-recorded") &&
            publishedWaitByThread.has(threadId);
          if (!shouldPublishAgentAwarenessEvent(event, isForegroundItem(event)) && !visitedWait) {
            return Effect.void;
          }
          return Effect.logDebug("agent activity publishing queued thread publish", {
            eventType: event.type,
            threadId,
          }).pipe(Effect.andThen(enqueueThreadPublish(threadId)));
        }),
      );
    },
  );

  return AgentAwarenessRelay.of({
    publishThread,
    drain: catchUpIdle.await.pipe(Effect.andThen(drain())),
    requestCatchUp: Effect.fn("AgentAwarenessRelay.requestCatchUp")(function () {
      return Queue.offer(catchUpRequests, undefined).pipe(Effect.asVoid);
    }),
    forgetLink,
    endSavedRunAlerts: runAlerts.markAllAccepted,
    start,
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const runAlerts = yield* ScheduledRunAlerts.ScheduledRunAlerts;
  return yield* makeWithSource({ threads, projects, runAlerts });
});

export const layer = Layer.effect(AgentAwarenessRelay, make).pipe(
  Layer.provide(ScheduledRunAlerts.layer),
);
