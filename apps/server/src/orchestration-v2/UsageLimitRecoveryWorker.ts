import {
  CommandId,
  MessageId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2Command,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  claudeQuotaWindowMatchesModel,
  exhaustedUsageWindow,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function hasSwitchAccountCapacity(
  source: ServerProvider,
  target: ServerProvider,
  selection: ModelSelection,
  now: number,
): boolean {
  const limits = target.usageLimits;
  const model = target.models.find(
    (entry) => entry.slug === selection.model || entry.aliases?.includes(selection.model),
  )?.slug;
  if (!model || !limits) return false;
  const windows = limits.windows.filter(
    (window) =>
      (!window.resetsAt || Date.parse(window.resetsAt) > now) &&
      (!window.modelIds || window.modelIds.includes(model)) &&
      (!window.providerIds || window.providerIds.includes(model.split("/")[0] ?? "")) &&
      (target.driver !== "claudeAgent" || claudeQuotaWindowMatchesModel(window, model)),
  );
  const fingerprint = limits?.credentialFingerprint;
  const email = target.auth.email?.toLowerCase();
  return (
    target.instanceId !== source.instanceId &&
    target.driver === source.driver &&
    target.enabled &&
    target.installed &&
    target.status === "ready" &&
    target.auth.status === "authenticated" &&
    isProviderAvailable(target) &&
    target.auth.endpoint === source.auth.endpoint &&
    !(fingerprint && fingerprint === source.usageLimits?.credentialFingerprint) &&
    !(
      email &&
      email === source.auth.email?.toLowerCase() &&
      (!source.auth.workspaceId ||
        !target.auth.workspaceId ||
        source.auth.workspaceId === target.auth.workspaceId)
    ) &&
    !limits.needsUsageAccess &&
    !limits.unavailable &&
    !limits.zeroSpendCap &&
    windows.length > 0 &&
    (target.driver === "claudeAgent"
      ? windows.every((window) => window.usedPercent < 100)
      : !exhaustedUsageWindow(target, now, model))
  );
}

export const accountSwitchLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const registry = yield* ProviderRegistry.ProviderRegistry;

    const switchAfterFailure = Effect.fn("UsageLimitRecoveryWorker.switchAfterFailure")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      const failedRunId =
        event.type === "run.updated" && event.payload.status === "failed"
          ? event.payload.id
          : event.type === "turn-item.updated" &&
              event.payload.type === "error" &&
              event.payload.failure.class === "usage_limit"
            ? event.payload.runId
            : null;
      if (failedRunId == null) return;
      const preferences = yield* settings.getSettings;
      if (!preferences.autoSwitchLimitedThreads) return;
      const thread = yield* projections.getThreadShell(event.threadId);
      if (
        thread?.latestRunId !== failedRunId ||
        thread.lastErrorClass !== "usage_limit" ||
        thread.pendingRuntimeRequest !== null ||
        thread.archivedAt !== null ||
        thread.settledOverride === "settled"
      )
        return;
      const run = yield* projections.getRun(thread.id, failedRunId);
      if (
        run?.status !== "failed" ||
        run.usageLimitContinuationOfRunId !== undefined ||
        thread.providerInstanceId !== run.providerInstanceId ||
        thread.modelSelection.model !== run.modelSelection.model
      )
        return;
      if (thread.lineage.relationshipToParent === "subagent" && thread.lineage.parentThreadId) {
        const parent = yield* projections.getThreadShell(thread.lineage.parentThreadId);
        if (!parent || parent.archivedAt !== null || parent.settledOverride === "settled") return;
      }
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      if (thread.snoozedUntil && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) return;
      const providers = yield* registry.getProviders;
      const source = providers.find((provider) => provider.instanceId === run.providerInstanceId);
      if (!source) return;
      const isCandidate = (provider: ServerProvider, checkedAt: number) =>
        resolveProjectProviderInstanceEnabled(preferences, thread.projectId, provider.instanceId) &&
        (thread.lastErrorCode !== CHATGPT_WORKSPACE_USAGE_LIMIT_CODE ||
          (provider.auth.workspaceId !== undefined &&
            source.auth.workspaceId !== undefined &&
            provider.auth.workspaceId !== source.auth.workspaceId)) &&
        hasSwitchAccountCapacity(source, provider, thread.modelSelection, checkedAt);
      let target: ServerProvider | undefined;
      for (const provider of providers) {
        if (!isCandidate(provider, nowMs)) continue;
        yield* registry.refreshUsageLimits(provider.instanceId);
        const current = (yield* registry.getProviders).find(
          (entry) => entry.instanceId === provider.instanceId,
        );
        if (current && isCandidate(current, DateTime.toEpochMillis(yield* DateTime.now))) {
          target = current;
          break;
        }
      }
      if (!target) return;
      const id = `limit-switch:${thread.id}:${run.id}`;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        messageId: MessageId.make(id),
        threadId: thread.id,
        usageLimitContinuationOfRunId: run.id,
        usageLimitSwitchAccountName: target.displayName ?? target.instanceId,
        modelSelection: { ...thread.modelSelection, instanceId: target.instanceId },
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
    });
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        switchAfterFailure(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.account-switch-failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ),
    );
  }),
);

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
