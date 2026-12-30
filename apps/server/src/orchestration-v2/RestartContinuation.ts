// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recovery identities require a synchronous SHA-256 digest.
import * as NodeCrypto from "node:crypto";
import { monitorDigest } from "./EffectOutbox.ts";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  MessageId,
  type RunId,
  type ThreadId,
  type EventId,
  type ProviderThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  RecoveryChildLaunch,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";

import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { isPromptCacheWarm } from "./IdleCompaction.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationFailedBeforePrompt,
  confirmedOpeningWithoutTurn,
  restartDeliveryAllowsWake,
  unconfirmedOpeningPrompt,
  isAwaitedWork,
  isRestartContinuationSource,
  cancelledBeforeStart,
  isRestartNoteSource,
  latestStartedRun,
  neverStarted,
  restartCancelledBackgroundWorkNote,
  restartContinuationBlocked,
  restartContinuationBlockReason,
  matchesRestartPromptBinding,
  restartContinuationNote,
} from "./RestartBackgroundNote.ts";

const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const MAX_CONTINUATION_CHAIN = 3;
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;

/** A Stop from the user, or from the parent that delegated the task, that a restart cut short. */
export const restartStopRequested = Effect.fn("RestartContinuation.restartStopRequested")(
  function* <E>(
    getThreadRecords: <K extends ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>,
    thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
    source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
  ) {
    const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: [source.id],
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
    });
    if (turnItems.some((item) => item.runId === source.id && item.type === "run_interrupt_request"))
      return true;
    const { lineage, forkedFrom } = thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null ||
      taskId === undefined
    )
      return false;
    const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    })).subagents.find((candidate) => candidate.id === taskId);
    if (task?.cancelledRunId === source.id) return true;
    // A settled task no longer owns later work in its thread.
    if (
      task === undefined ||
      task.runId === null ||
      task.result !== null ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return false;
    return (
      (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [task.runId],
      })).turnItems.length > 0
    );
  },
);

/** App-owned delegations continue in their own threads and report back. */
function hasOpenAwaitedWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems">,
  providerThread: ProjectionRuntimeRecoveryState["providerThreads"][number],
): boolean {
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    const work = cancelledTurnItemWork(item);
    return (
      work !== undefined &&
      isAwaitedWork(work) &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).some((task) =>
        isAwaitedWork(cancelledRosterTaskWork(task)),
      ))
  );
}

export function rosterKey(task: OrchestrationV2PendingBackgroundTask) {
  return JSON.stringify([
    "task",
    task.taskId,
    task.itemId,
    task.runId,
    task.nativeItemId,
    task.kind,
    task.sourceThreadId,
    task.parentTaskId,
    task.awaited,
    task.needsUserAction,
    task.kind === "subagent" && [task.providerInstanceId, task.childThreadId],
    ...(task.launchDigest || task.outcomePending ? [task.launchDigest, task.outcomePending] : []),
  ]);
}

type MonitorCleanup = import("./EffectOutbox.ts").MonitorCleanup;

function monitorItemKey(item: OrchestrationV2TurnItem, projection: ProjectionRuntimeRecoveryState) {
  const ref = (value: OrchestrationV2TurnItem["nativeItemRef"]) =>
    value && [value.driver, value.nativeId, value.strength, value.fingerprint, value.ordinal];
  const child =
    item.type === "subagent"
      ? projection.subagents.find((task) => task.id === item.subagentId)
      : undefined;
  const physical = projection.providerThreads.find((thread) => thread.id === item.providerThreadId);
  return JSON.stringify([
    item.threadId,
    item.runId,
    item.id,
    item.type,
    item.nodeId,
    item.providerThreadId,
    item.providerTurnId,
    item.startedAt == null,
    DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
    item.type === "command_execution" && [item.completionWake, item.monitor],
    ref(item.nativeItemRef),
    physical?.providerSessionId,
    physical?.providerInstanceId,
    physical?.appThreadId,
    physical?.ownerNodeId,
    ref(physical?.nativeThreadRef ?? null),
    item.type === "subagent" && [
      item.subagentId,
      item.driver,
      item.origin,
      item.childThreadId,
      item.providerInstanceId,
    ],
    child && [
      child.threadId,
      child.runId,
      child.id,
      child.origin,
      child.driver,
      child.providerInstanceId,
      child.providerThreadId,
      child.childThreadId,
      child.startedAt == null,
      (child.startedAt ?? child.updatedAt) &&
        DateTime.toEpochMillis(child.startedAt ?? child.updatedAt),
      ref(child.nativeTaskRef),
    ],
  ]);
}

// Include both endpoints in each key. Neither endpoint can survive as an
// independent loss when the other disappears, changes, or is multiply linked.
// Claude records the physical binding on the item and a nullable binding on the task.
export function verifiedClaudeParent(
  projection: ProjectionRuntimeRecoveryState,
  item: OrchestrationV2TurnItem,
  root: ProviderThreadId,
) {
  if (
    item.type !== "subagent" ||
    item.driver !== "claudeAgent" ||
    item.origin !== "provider_native" ||
    item.nodeId !== item.subagentId ||
    item.threadId !== projection.thread.id ||
    item.providerThreadId !== root ||
    item.childThreadId == null ||
    item.startedAt == null ||
    item.nativeItemRef?.driver !== item.driver ||
    item.nativeItemRef.strength !== "strong" ||
    !item.nativeItemRef.nativeId
  )
    return false;
  const run = projection.runs.find((row) => row.id === item.runId);
  const physical = projection.providerThreads.find((row) => row.id === root);
  const task = projection.subagents?.find((row) => row.id === item.subagentId);
  const node = projection.nodes.find((row) => row.id === item.subagentId);
  if (
    node &&
    (node.kind !== "subagent" ||
      node.runId !== item.runId ||
      node.threadId !== item.threadId ||
      node.providerThreadId !== root ||
      !Equal.equals(node.nativeItemRef, item.nativeItemRef) ||
      !Equal.equals(node.startedAt, item.startedAt))
  )
    return false;
  const carrier = latestStartedRun(projection.runs, root);
  return (
    run?.providerThreadId === root &&
    run.threadId === item.threadId &&
    projection.thread.activeProviderThreadId === root &&
    projection.thread.providerInstanceId === item.providerInstanceId &&
    !projection.runs.some(
      (other) =>
        other.status !== "queued" &&
        !neverStarted(other) &&
        other.providerThreadId !== root &&
        runRanAfter(other, run),
    ) &&
    (carrier?.id === run.id || projection.continuousClaudeOwners?.has(run.id) === true) &&
    run.providerInstanceId === item.providerInstanceId &&
    physical?.appThreadId === item.threadId &&
    physical.ownerNodeId === null &&
    physical.driver === item.driver &&
    physical.providerInstanceId === item.providerInstanceId &&
    physical.nativeThreadRef?.driver === item.driver &&
    physical.nativeThreadRef.strength === "strong" &&
    !!physical.nativeThreadRef.nativeId &&
    physical.providerSessionId !== null &&
    task?.threadId === item.threadId &&
    task.runId === run.id &&
    task.origin === item.origin &&
    task.providerInstanceId === item.providerInstanceId &&
    task.driver === item.driver &&
    (task.providerThreadId === null || task.providerThreadId === root) &&
    task.childThreadId === item.childThreadId &&
    Equal.equals(task.startedAt, item.startedAt) &&
    Equal.equals(task.nativeTaskRef, item.nativeItemRef)
  );
}

function verifiedLaunch(
  projection: ProjectionRuntimeRecoveryState,
  parent: OrchestrationV2TurnItem,
  shell: OrchestrationV2PendingBackgroundTask,
  rootId: ProviderThreadId,
) {
  if (
    parent.type !== "subagent" ||
    !verifiedClaudeParent(projection, parent, rootId) ||
    shell.parentTaskId !== parent.nativeItemRef?.nativeId ||
    parent.childThreadId !== shell.sourceThreadId ||
    !shell.nativeItemId ||
    (shell.runId !== undefined &&
      shell.runId !== parent.runId &&
      shell.runId !== latestStartedRun(projection.runs, rootId)?.id)
  )
    return;
  const matches = projection.childLaunches?.filter(
    ({ item }) => item.threadId === shell.sourceThreadId && item.id === shell.itemId,
  );
  if (matches?.length !== 1 || matches[0]?.hasUnlistedTool) return;
  const { thread, root, node, item } = matches[0]!;
  if (
    thread.id !== parent.childThreadId ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.creationSource !== "provider" ||
    thread.activeProviderThreadId !== null ||
    thread.providerInstanceId !== parent.providerInstanceId ||
    thread.lineage.parentThreadId !== projection.thread.id ||
    thread.lineage.relationshipToParent !== "subagent" ||
    thread.forkedFrom?.type !== "node" ||
    thread.forkedFrom.nodeId !== parent.subagentId ||
    root.threadId !== thread.id ||
    root.kind !== "root_turn" ||
    root.runId !== null ||
    root.rootNodeId !== root.id ||
    root.parentNodeId !== null ||
    !isOrchestrationV2WorkActive(root.status) ||
    root.providerThreadId !== null ||
    root.providerTurnId !== null ||
    !Equal.equals(root.nativeItemRef, parent.nativeItemRef) ||
    !Equal.equals(root.startedAt, parent.startedAt) ||
    node.threadId !== thread.id ||
    node.kind !== "tool_call" ||
    node.runId !== null ||
    node.rootNodeId !== root.id ||
    node.parentNodeId !== root.id ||
    node.providerThreadId !== null ||
    (item.type !== "command_execution" && item.type !== "dynamic_tool") ||
    item.runId !== null ||
    item.providerThreadId !== null ||
    item.providerTurnId !== null ||
    node.providerTurnId !== null ||
    item.nodeId !== node.id ||
    item.nativeItemRef?.driver !== parent.driver ||
    item.nativeItemRef.strength !== "strong" ||
    item.nativeItemRef.nativeId !== shell.nativeItemId ||
    !Equal.equals(item.nativeItemRef, node.nativeItemRef) ||
    item.startedAt == null ||
    !Equal.equals(item.startedAt, node.startedAt) ||
    !parent.startedAt ||
    DateTime.isLessThan(item.startedAt, parent.startedAt) ||
    !(isOrchestrationV2WorkActive(item.status) || item.status === "completed") ||
    isOrchestrationV2WorkActive(item.status) !== isOrchestrationV2WorkActive(node.status)
  )
    return;
  if (item.type === "dynamic_tool") {
    if (
      item.toolName !== "Monitor" ||
      shell.kind !== "monitor" ||
      !shell.command ||
      !shell.launchDigest ||
      typeof item.input !== "object" ||
      !item.input ||
      Array.isArray(item.input) ||
      !("command" in item.input) ||
      typeof item.input.command !== "string" ||
      !item.input.command.trim() ||
      item.input.command.trim() !== shell.command
    )
      return;
  } else if (shell.command !== undefined && item.input !== shell.command) return;
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([DateTime.toEpochMillis(item.startedAt), item.input]))
    .digest("hex");
  if (shell.launchDigest !== undefined && shell.launchDigest !== digest) return;
  return { ...matches[0]!, digest };
}

function monitorEvidence(
  projection: ProjectionRuntimeRecoveryState,
  run: { readonly id: RunId | undefined },
  root: NonNullable<OrchestrationV2Run["providerThreadId"]>,
) {
  const tasks =
    projection.providerThreads.find((thread) => thread.id === root)?.pendingBackgroundTasks ?? [];
  const items: ReadonlyArray<OrchestrationV2TurnItem> = projection.turnItems.filter(
    (item) =>
      (item.status === "pending" || item.status === "running" || item.status === "waiting") &&
      (item.type === "command_execution" ||
        item.type === "dynamic_tool" ||
        (item.type === "subagent" && item.origin !== "app_owned")) &&
      (item.runId === run.id || awaitingProviderThreadId(item, projection.runs) === root),
  );
  const byTask = new Map(tasks.map((task) => [task, new Set<OrchestrationV2TurnItem>()]));
  const byItem = new Map(
    items.map((item) => [item, new Set<OrchestrationV2PendingBackgroundTask>()]),
  );
  for (const task of tasks) {
    for (const item of items) {
      const nativeId = item.nativeItemRef?.nativeId;
      if (
        task.itemId === item.id ||
        (nativeId != null && (task.taskId === nativeId || task.nativeItemId === nativeId))
      ) {
        byTask.get(task)!.add(item);
        byItem.get(item)!.add(task);
      }
    }
  }
  type Vertex = OrchestrationV2TurnItem | OrchestrationV2PendingBackgroundTask;
  const raw = new Map<Vertex, string>();
  const links = new Map<Vertex, Set<Vertex>>();
  const connect = (a: Vertex, b: Vertex) => {
    links.get(a)!.add(b);
    links.get(b)!.add(a);
  };
  for (const item of items) {
    raw.set(item, monitorItemKey(item, projection));
    links.set(item, new Set());
  }
  for (const task of tasks) {
    raw.set(task, rosterKey(task));
    links.set(task, new Set());
    for (const item of byTask.get(task)!) connect(task, item);
  }
  const ambiguous = new Set<Vertex>();
  const orphanIds = new Set<string>();
  const children = new Map<OrchestrationV2PendingBackgroundTask, RecoveryChildLaunch>();
  for (const item of items) {
    if (
      item.type === "subagent" &&
      item.origin === "provider_native" &&
      item.driver === "claudeAgent" &&
      !verifiedClaudeParent(projection, item, root)
    )
      ambiguous.add(item);
  }
  const launches = new Set<OrchestrationV2TurnItem["id"]>();
  const aliases = new Set<OrchestrationV2PendingBackgroundTask>();
  for (const shell of tasks) {
    const parent = shell.parentTaskId;
    if (shell.needsUserAction || shell.outcomePending) ambiguous.add(shell);
    if (shell.sourceThreadId && shell.sourceThreadId !== projection.thread.id) {
      // Even a malformed sibling can own the same child root.
      if (!parent) ambiguous.add(shell);
      for (const peer of tasks) {
        if (peer === shell) continue;
        if (
          peer.sourceThreadId === shell.sourceThreadId ||
          (parent && peer.parentTaskId === parent)
        ) {
          connect(shell, peer);
          if (
            peer.taskId === shell.taskId ||
            (shell.itemId && peer.itemId === shell.itemId) ||
            (shell.nativeItemId && peer.nativeItemId === shell.nativeItemId)
          )
            ambiguous.add(shell);
        }
      }
      if (!parent) {
        for (const item of items) {
          if (item.type === "subagent" && item.childThreadId === shell.sourceThreadId)
            connect(item, shell);
        }
      }
    }
    if (parent === undefined) continue;
    const parents: Vertex[] = tasks.filter(
      (task) =>
        task.kind === "subagent" && (task.taskId === parent || task.nativeItemId === parent),
    );
    for (const item of items) {
      if (item.type !== "subagent") continue;
      const child = projection.subagents?.find((task) => task.id === item.subagentId);
      const physical = projection.providerThreads.find(
        (thread) => thread.id === item.providerThreadId,
      );
      if (
        (shell.sourceThreadId !== undefined && item.childThreadId === shell.sourceThreadId) ||
        item.nativeItemRef?.nativeId === parent ||
        child?.nativeTaskRef?.nativeId === parent ||
        (physical && physical.id !== root && physical.nativeThreadRef?.nativeId === parent)
      )
        parents.push(item);
    }
    // A standalone shell may be the provider's only evidence of the parent.
    // Once linked, losing either endpoint changes the surviving endpoint's key.
    for (const target of parents) connect(shell, target);
    const orphans = (projection.subagents ?? []).filter(
      (task) =>
        task.origin === "provider_native" &&
        ((shell.sourceThreadId !== undefined && task.childThreadId === shell.sourceThreadId) ||
          task.nativeTaskRef?.nativeId === parent ||
          (task.providerThreadId !== root &&
            projection.providerThreads.some(
              (physical) =>
                physical.id === task.providerThreadId &&
                physical.nativeThreadRef?.nativeId === parent,
            ))) &&
        !items.some((item) => item.type === "subagent" && item.subagentId === task.id),
    );
    for (const task of orphans) orphanIds.add(task.id);
    const linked = [...byTask.get(shell)!];
    if (
      parents.some(
        (item) =>
          "type" in item &&
          item.type === "subagent" &&
          item.driver === "claudeAgent" &&
          item.childThreadId &&
          item.childThreadId !== shell.sourceThreadId,
      )
    )
      ambiguous.add(shell);
    if (shell.sourceThreadId && shell.sourceThreadId !== projection.thread.id) {
      const target = parents.length === 1 ? parents[0] : undefined;
      const launch =
        target && "type" in target && linked.length === 0
          ? verifiedLaunch(projection, target, shell, root)
          : undefined;
      if (!launch) {
        ambiguous.add(shell);
      } else {
        children.set(shell, launch);
        raw.set(
          shell,
          JSON.stringify([
            rosterKey(shell),
            monitorItemKey(launch.item, projection),
            launch.node.id,
            launch.root.id,
            launch.thread.id,
            launch.digest,
          ]),
        );
      }
    }
    if (
      orphans.length > 0 ||
      parents.length > 1 ||
      parents.includes(shell) ||
      linked.length > 1 ||
      linked.some(
        (item) =>
          byItem.get(item)!.size !== 1 || (shell.itemId !== undefined && shell.itemId !== item.id),
      )
    ) {
      ambiguous.add(shell);
    } else {
      if (parents.length === 1) aliases.add(shell);
      // Keep the launch in itemKeys for retirement, but resume only its parent.
      for (const item of linked) {
        if (item.type === "command_execution") launches.add(item.id);
      }
    }
  }
  const key = (vertex: Vertex) =>
    JSON.stringify([
      raw.get(vertex),
      [...links.get(vertex)!].map((other) => raw.get(other)).sort(),
    ]);
  const itemKeys = new Map(items.map((item) => [item, key(item)]));
  const rosterKeys = new Map(tasks.map((task) => [task, key(task)]));
  return {
    byItem,
    byTask,
    itemKeys,
    rosterKeys,
    links,
    ambiguous,
    orphanIds,
    aliases,
    launches,
    children,
  };
}

// A cancelled source can still have a promoted notification in flight. Looking it
// up does not authorize reserving another wake for a cancelled run.
export function latestMonitorRun(projection: ProjectionRuntimeRecoveryState) {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (
    !run ||
    (run.status !== "completed" && run.status !== "waiting" && run.status !== "cancelled")
  )
    return;
  return run;
}

export function monitorSnapshot(projection: ProjectionRuntimeRecoveryState, cutoff: DateTime.Utc) {
  const run = latestMonitorRun(projection);
  if (!run) return;
  const thread = projection.providerThreads.find(
    (t) =>
      t.id === run.providerThreadId &&
      t.appThreadId === projection.thread.id &&
      t.ownerNodeId === null &&
      t.providerInstanceId === run.providerInstanceId,
  );
  if (
    !thread?.providerSessionId ||
    thread.nativeThreadRef?.strength !== "strong" ||
    thread.nativeThreadRef.driver !== thread.driver ||
    !thread.nativeThreadRef.nativeId
  )
    return;
  const evidence = monitorEvidence(projection, run, thread.id);
  const itemKeys: string[] = [];
  const workKeys: string[] = [];
  for (const [task, key] of evidence.rosterKeys) {
    if (!evidence.aliases.has(task) && isAwaitedWork(cancelledRosterTaskWork(task)))
      workKeys.push(key);
  }
  for (const [item, key] of evidence.itemKeys) {
    const work = cancelledTurnItemWork(item);
    if (
      !work ||
      awaitingProviderThreadId(item, projection.runs) !== thread.id ||
      (item.providerThreadId === null && item.runId !== run.id) ||
      DateTime.isGreaterThan(item.startedAt ?? item.updatedAt, cutoff)
    )
      continue;
    itemKeys.push(key);
    if (!evidence.launches.has(item.id) && isAwaitedWork(work)) workKeys.push(key);
  }
  const cleanup = {
    sourceOrdinal: run.ordinal,
    providerThreadId: thread.id,
    providerSessionId: thread.providerSessionId,
    nativeThreadId: thread.nativeThreadRef.nativeId,
    attemptId: run.activeAttemptId,
    workKeys,
    rosterKeys: [...evidence.rosterKeys.values()],
    itemKeys,
    cutoff: DateTime.toEpochMillis(cutoff),
    driver: thread.driver,
    instance: thread.providerInstanceId,
    waiting: run.status === "waiting",
  };
  return {
    run,
    cleanup: { ...cleanup, digest: monitorDigest(projection.thread.id, run.id, cleanup) },
  };
}

export function monitorCleanup(
  projection: ProjectionRuntimeRecoveryState,
  cutoff: DateTime.Utc,
  includeEmpty = false,
) {
  const snapshot = monitorSnapshot(projection, cutoff);
  if (snapshot?.run.status === "cancelled" || (!includeEmpty && !snapshot?.cleanup.workKeys.length))
    return;
  return snapshot;
}

export function matchesMonitorOwner(saved: MonitorCleanup, current: MonitorCleanup) {
  return (
    (saved.sourceOrdinal === undefined || saved.sourceOrdinal === current.sourceOrdinal) &&
    saved.providerSessionId === current.providerSessionId &&
    saved.providerThreadId === current.providerThreadId &&
    saved.nativeThreadId === current.nativeThreadId &&
    saved.attemptId === current.attemptId &&
    saved.driver === current.driver &&
    saved.instance === current.instance
  );
}

export function authorizedMonitorCleanup(
  current: ProjectionRuntimeRecoveryState,
  snapshot: ReturnType<typeof monitorSnapshot>,
  saved: MonitorCleanup | undefined,
  now: DateTime.Utc,
) {
  if (
    !saved ||
    !snapshot ||
    !saved.driver ||
    !saved.instance ||
    saved.waiting === undefined ||
    saved.cutoff === undefined ||
    saved.cutoff > DateTime.toEpochMillis(now) ||
    !saved.itemKeys ||
    !saved.rosterKeys ||
    !saved.workKeys.length ||
    !matchesMonitorOwner(saved, snapshot.cleanup) ||
    saved.digest !== monitorDigest(current.thread.id, snapshot.run.id, saved)
  )
    return;
  const { run } = snapshot;
  if (run.status !== "completed" && !(run.status === "waiting" && saved.waiting)) return;
  if (
    current.thread.providerInstanceId !== run.providerInstanceId ||
    (current.thread.activeProviderThreadId != null &&
      current.thread.activeProviderThreadId !== run.providerThreadId) ||
    current.providerThreads.some(
      (thread) =>
        thread.id === run.providerThreadId &&
        (thread.status === "archived" || thread.status === "closed"),
    )
  )
    return;
  return saved;
}

export function scopeMonitorLoss(
  current: ProjectionRuntimeRecoveryState,
  run: { readonly id: RunId | undefined },
  root: NonNullable<OrchestrationV2Run["providerThreadId"]>,
  saved: MonitorCleanup | undefined,
  retained?: import("./EffectOutbox.ts").MonitorBoundary | "ambiguous",
  observedAt?: DateTime.Utc,
  queryLoss?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  const { byItem, byTask, itemKeys, rosterKeys, links, ambiguous, orphanIds, children } =
    monitorEvidence(current, run, root);
  const originalItems = new Set(saved?.itemKeys);
  const originalTasks = new Set(saved?.rosterKeys);
  const successors = new Set(
    current.runs
      .filter(
        (candidate) =>
          retained &&
          retained !== "ambiguous" &&
          retained.ordinal !== null &&
          Number.isSafeInteger(retained.ordinal) &&
          retained.ordinal > 0 &&
          candidate.id !== retained.sourceRunId &&
          candidate.ordinal > retained.ordinal &&
          (retained.reservedAtMs === undefined ||
            (candidate.startedAt != null &&
              DateTime.toEpochMillis(candidate.startedAt) > retained.reservedAtMs)) &&
          candidate.providerThreadId === root &&
          candidate.threadId === current.thread.id &&
          candidate.status !== "queued" &&
          candidate.status !== "rolled_back" &&
          !neverStarted(candidate),
      )
      .map((candidate) => candidate.id),
  );
  const successor = (id: RunId | null | undefined) => id != null && successors.has(id);
  const held = new Set(ambiguous);
  for (const [task, key] of rosterKeys) {
    const matches = byTask.get(task)!;
    const child = children.get(task);
    if (queryLoss) {
      const matchesLoss = (
        lost: OrchestrationV2PendingBackgroundTask,
        member: OrchestrationV2PendingBackgroundTask,
      ) =>
        rosterKey(!lost.runId && member.runId ? { ...lost, runId: member.runId } : lost) ===
          rosterKey(member) && lost.command === member.command;
      if (
        !queryLoss.some((lost) => matchesLoss(lost, task)) ||
        (task.parentTaskId &&
          queryLoss.some(
            (lost) =>
              (lost.parentTaskId === task.parentTaskId ||
                (task.sourceThreadId && lost.sourceThreadId === task.sourceThreadId)) &&
              ![...rosterKeys.keys()].some((member) => matchesLoss(lost, member)),
          ))
      )
        held.add(task);
    }
    if (child && observedAt && DateTime.isGreaterThan(child.item.startedAt!, observedAt))
      held.add(task);
    if (retained === "ambiguous") continue;
    if (
      retained
        ? !successor(task.runId)
        : !originalTasks.has(key) ||
          matches.size > 1 ||
          (child
            ? saved?.cutoff === undefined ||
              DateTime.toEpochMillis(child.item.startedAt!) > saved.cutoff
            : task.itemId !== undefined && ![...matches].some((item) => item.id === task.itemId))
    )
      held.add(task);
  }
  for (const [item, key] of itemKeys) {
    if (
      observedAt &&
      item.type === "subagent" &&
      item.driver === "claudeAgent" &&
      DateTime.isGreaterThan(item.startedAt ?? item.updatedAt, observedAt)
    )
      held.add(item);
    if (retained === "ambiguous") continue;
    if (
      retained
        ? !successor(item.runId)
        : !originalItems.has(key) ||
          byItem.get(item)!.size > 1 ||
          saved?.cutoff === undefined ||
          DateTime.toEpochMillis(item.startedAt ?? item.updatedAt) > saved.cutoff
    )
      held.add(item);
  }
  // Set iteration visits newly added peers across both launch and parent edges.
  for (const vertex of held) {
    for (const peer of links.get(vertex)!) held.add(peer);
  }
  if (retained === "ambiguous" && held.size === 0)
    return { projection: current, protectedTasks: [] };
  const heldTasks = [...rosterKeys.keys()].filter((task) => held.has(task));
  const heldItems = [...itemKeys.keys()].filter((item) => held.has(item));
  const heldNodes = new Set(orphanIds);
  const heldTurns = new Set<string>();
  for (const item of heldItems) {
    if (item.nodeId !== null) heldNodes.add(item.nodeId);
    if (item.providerTurnId != null) heldTurns.add(item.providerTurnId);
    if (item.type === "subagent") heldNodes.add(item.subagentId);
  }
  const turnItems = current.turnItems.filter((item) => !held.has(item));
  for (const task of current.subagents ?? []) {
    if (
      task.origin === "provider_native" &&
      !successor(task.runId) &&
      (task.runId === run.id || task.providerThreadId === root) &&
      !turnItems.some((item) => item.type === "subagent" && item.subagentId === task.id)
    )
      heldNodes.add(task.id);
  }
  const projection: ProjectionRuntimeRecoveryState = {
    ...current,
    turnItems,
    nodes: current.nodes.filter((node) => !heldNodes.has(node.id)),
    providerTurns: current.providerTurns.filter((turn) => !heldTurns.has(turn.id)),
    subagents: (current.subagents ?? []).filter(
      (task) => task.origin !== "provider_native" || !heldNodes.has(task.id),
    ),
    providerThreads: current.providerThreads.map((thread) =>
      thread.id === root
        ? {
            ...thread,
            pendingBackgroundTasks: [...rosterKeys.keys()].filter((task) => !held.has(task)),
          }
        : thread,
    ),
  };
  return { projection, protectedTasks: heldTasks };
}

// Settled rows can still protect unresolved work. Only the caller's separately
// validated current reservation can grant authority to retire or wake anything.
export const protectRetainedMonitorWork = Effect.fn(
  "RestartContinuation.protectRetainedMonitorWork",
)(function* (
  current: ProjectionRuntimeRecoveryState,
  outbox: Pick<import("./EffectOutbox.ts").EffectOutboxV2Shape, "listMonitorBoundaries">,
  getThreadRecords: import("./ProjectionStore.ts").ProjectionStoreV2Shape["getThreadRecords"],
  except?: RunId,
) {
  let projection = current;
  if (current.continuousClaudeOwners?.size) {
    const owners = new Set(current.continuousClaudeOwners);
    for (const run of current.runs) {
      if (
        owners.has(run.id) &&
        (yield* restartStopRequested(getThreadRecords, current.thread, run))
      )
        owners.delete(run.id);
    }
    projection = { ...current, continuousClaudeOwners: owners };
  }
  const protectedTasks = new Map<
    ProviderThreadId,
    ReadonlyArray<OrchestrationV2PendingBackgroundTask>
  >();
  const retain = (root: ProviderThreadId, scoped: ReturnType<typeof scopeMonitorLoss>) => {
    projection = scoped.projection;
    protectedTasks.set(root, [...(protectedTasks.get(root) ?? []), ...scoped.protectedTasks]);
  };
  if (
    current.providerThreads.some((thread) => thread.pendingBackgroundTasks?.length) ||
    current.subagents?.some((task) => task.origin === "provider_native") ||
    current.turnItems.some(
      (item) =>
        item.type === "command_execution" ||
        item.type === "dynamic_tool" ||
        item.type === "subagent",
    )
  ) {
    for (const boundary of yield* outbox.listMonitorBoundaries(current.thread.id)) {
      if (except === boundary.sourceRunId) continue;
      const possible =
        boundary.historyRoots && !boundary.executionRoot
          ? current.providerThreads.map((thread) => thread.id)
          : (boundary.historyRoots ?? []);
      for (const root of new Set([boundary.root, boundary.ownerRoot, ...possible])) {
        if (root == null) continue;
        const authority =
          root === (boundary.executionRoot ?? boundary.ownerRoot)
            ? boundary
            : { ...boundary, ordinal: null };
        retain(
          root,
          scopeMonitorLoss(projection, { id: boundary.sourceRunId }, root, undefined, authority),
        );
      }
    }
    // First observation can itself be ambiguous, even without a reservation.
    for (const thread of projection.providerThreads) {
      if (
        !thread.pendingBackgroundTasks?.some((task) => task.parentTaskId !== undefined) &&
        thread.driver !== "claudeAgent"
      )
        continue;
      const run = latestStartedRun(projection.runs, thread.id);
      retain(
        thread.id,
        scopeMonitorLoss(
          projection,
          { id: run?.id },
          thread.id,
          undefined,
          "ambiguous",
          yield* DateTime.now,
        ),
      );
    }
  }
  return { projection, protectedTasks };
});

export function parentShellAliases(projection: ProjectionRuntimeRecoveryState) {
  const tasks = new Set<OrchestrationV2PendingBackgroundTask>();
  const children = new Set<RecoveryChildLaunch>();
  const launches = new Set<OrchestrationV2TurnItem["id"]>();
  for (const thread of projection.providerThreads) {
    if (!thread.pendingBackgroundTasks?.some((task) => task.parentTaskId !== undefined)) continue;
    const run = latestStartedRun(projection.runs, thread.id);
    if (!run) continue;
    const evidence = monitorEvidence(projection, run, thread.id);
    for (const [shell, child] of evidence.children) {
      if (evidence.aliases.has(shell) && !evidence.ambiguous.has(shell)) children.add(child);
    }
    for (const shell of evidence.aliases) tasks.add(shell);
    for (const id of evidence.launches) launches.add(id);
  }
  return { tasks, launches, children };
}

export const retireChildLaunches = Effect.fnUntraced(function* <E>(
  children: ReadonlySet<RecoveryChildLaunch>,
  status: "cancelled" | "interrupted",
  now: DateTime.Utc,
  allocate: () => Effect.Effect<EventId, E>,
) {
  const events: OrchestrationV2DomainEvent[] = [];
  const ended = new Set<string>();
  for (const { thread, root, node, item } of children) {
    const scope = {
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
    };
    if (isOrchestrationV2WorkActive(item.status))
      events.push({
        ...scope,
        id: yield* allocate(),
        type: "turn-item.updated",
        nodeId: node.id,
        payload: { ...item, status, updatedAt: now, completedAt: now },
      });
    for (const owner of [node, root]) {
      if (!isOrchestrationV2WorkActive(owner.status) || ended.has(owner.id)) continue;
      ended.add(owner.id);
      events.push({
        ...scope,
        id: yield* allocate(),
        type: "node.updated",
        nodeId: owner.id,
        payload: { ...owner, status, completedAt: now },
      });
    }
  }
  return events;
});

export function promotedMonitorMatches(
  saved: import("./EffectOutbox.ts").MonitorSource,
  run: OrchestrationV2Run,
  thread: ProjectionRuntimeRecoveryState["providerThreads"][number] | undefined,
) {
  return (
    saved.waiting !== undefined &&
    saved.cutoff !== undefined &&
    (saved.sourceOrdinal === undefined || saved.sourceOrdinal === run.ordinal) &&
    thread !== undefined &&
    thread.status !== "closed" &&
    thread.status !== "archived" &&
    thread.id === run.providerThreadId &&
    thread.appThreadId === run.threadId &&
    thread.ownerNodeId === null &&
    thread.driver === saved.driver &&
    thread.providerInstanceId === saved.instance &&
    run.providerInstanceId === saved.instance &&
    thread.providerSessionId === saved.providerSessionId &&
    thread.id === saved.providerThreadId &&
    run.activeAttemptId === saved.attemptId &&
    thread.nativeThreadRef?.strength === "strong" &&
    thread.nativeThreadRef.driver === thread.driver &&
    thread.nativeThreadRef.nativeId === saved.nativeThreadId &&
    (run.status === "completed" ||
      (run.status === "waiting" && saved.waiting) ||
      (run.status === "cancelled" &&
        saved.waiting &&
        run.completedAt !== null &&
        saved.recoveryCancelledAt === DateTime.toEpochMillis(run.completedAt) &&
        saved.recoveryCancelledAt >= saved.cutoff)) &&
    saved.note.some(isAwaitedWork) &&
    Equal.equals(saved.note, run.restartCancelledBackgroundWork)
  );
}

export function sharesMonitorWork(saved: MonitorCleanup, current: MonitorCleanup) {
  return (
    matchesMonitorOwner(saved, current) &&
    current.workKeys.some((key) => saved.workKeys.includes(key))
  );
}

/** Settled runs need a live session or a validated reservation for the lost monitor. */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    | "thread"
    | "runs"
    | "providerThreads"
    | "providerSessions"
    | "providerTurns"
    | "attempts"
    | "runtimeRequests"
    | "turnItems"
  >,
  now: DateTime.Utc,
  cleanupRunId?: RunId,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  // After rewind, the original provider start still owns an unsent admission.
  // Reserving its successor would consume the key needed for a later real loss.
  const settled = run.status === "completed" || run.status === "waiting";
  if (run.status !== "running" && !settled) return;
  const opening = projection.attempts?.find((row) => row.id === run.activeAttemptId);
  if (
    !settled &&
    (unconfirmedOpeningPrompt(
      opening,
      projection.providerTurns,
      projection.turnItems,
      run.activeAttemptId,
    ) ||
      (opening?.localPromptTurnId !== undefined && opening.promptDelivery !== "confirmed"))
  )
    return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !settled;
  if (
    projection.thread.providerInstanceId !== run.providerInstanceId ||
    (projection.thread.activeProviderThreadId != null &&
      projection.thread.activeProviderThreadId !== run.providerThreadId)
  )
    return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  if (settled && cleanupRunId === run.id && hasOpenAwaitedWork(projection, providerThread))
    return run;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  const attempt = projection.attempts?.find(
    (candidate) =>
      candidate.id === run.activeAttemptId &&
      candidate.runId === run.id &&
      candidate.providerThreadId === providerThread.id &&
      candidate.providerInstanceId === run.providerInstanceId &&
      candidate.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
      candidate.status === "running",
  );
  const recordedLoss =
    liveTurnRequired &&
    attempt?.lostProviderSessionId !== undefined &&
    attempt.lostProviderSessionId === providerThread.providerSessionId;
  // A second crash may land after a shared runtime loss was recorded but
  // before each consumer finalized its accepted root turn.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!recordedLoss &&
      (session.status === "stopped" ||
        (session.status === "error" && !(liveTurnRequired && session.runtimeLost === true))))
  )
    return;
  if (settled) return hasOpenAwaitedWork(projection, providerThread) ? run : undefined;
  if (
    liveTurnRequired &&
    !confirmedOpeningWithoutTurn(run, attempt, providerThread, projection.providerTurns) &&
    !(
      attempt?.promptDelivery === "sending" &&
      attempt.restartPromptDigest &&
      attempt.providerTurnId === null &&
      attempt.rootNodeId === run.rootNodeId &&
      matchesRestartPromptBinding(providerThread, attempt, run.threadId) &&
      !projection.providerTurns.some((turn) => turn.runAttemptId === attempt.id)
    ) &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threads: ThreadManagementServiceShape;
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number | undefined;
    readonly unheldQueuedRunIds?: ReadonlyArray<RunId>;
    readonly fromShutdownPreparation?: boolean;
    readonly cause?: BackgroundWorkLossCause | undefined;
    readonly monitorSource?: import("./EffectOutbox.ts").MonitorSource | undefined;
  }) {
    const ids = { threadId: input.threadId, sourceRunId: input.sourceRunId };
    const skip = (reason: string) =>
      Effect.logInfo("orchestration-v2.restart-continuation.skipped", { ...ids, reason });
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings;
    const { threads } = input;
    const messageId = MessageId.make(`message:restart-continuation:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      [
        "messages",
        "runs",
        "providerTurns",
        "attempts",
        "runtimeRequests",
        "turnItems",
        "providerThreads",
      ],
      {
        messageIds: [messageId],
        turnItemRunId: input.sourceRunId,
        turnItemTypes: ["secret_request", "user_message"],
      },
    );
    if (
      !resolveProjectSettings(enabled, projection.thread.projectId).settings
        .continueThreadsAfterServerUpdate
    )
      return yield* skip("disabled");
    if (projection.messages.some((message) => message.id === messageId))
      return yield* skip("already-dispatched");
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (!source) return yield* skip("source-not-found");
    if (!restartDeliveryAllowsWake(source, projection, input.fromShutdownPreparation === true))
      return yield* skip("delivery-unconfirmed");
    if (input.monitorSource) {
      if (
        source.threadId !== input.threadId ||
        projection.thread.providerInstanceId !== source.providerInstanceId
      )
        return;
      if (
        !promotedMonitorMatches(
          input.monitorSource,
          source,
          projection.providerThreads.find((thread) => thread.id === source.providerThreadId),
        )
      )
        return;
    }
    if (
      !isRestartContinuationSource(
        source,
        projection.providerTurns,
        input.cause === "provider_exit",
      ) &&
      !continuationFailedBeforePrompt(source, projection.providerTurns)
    )
      return yield* skip("source-ineligible");
    const settled = isRestartNoteSource(source, projection.providerTurns);
    const reason = restartContinuationBlockReason(projection, source, yield* DateTime.now, settled);
    if (reason) return yield* skip(reason);
    if (
      projection.runs.some(
        (run) =>
          run.id !== source.id &&
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          runRanAfter(run, source),
      )
    )
      return yield* skip("newer-run");
    if (
      projection.thread.providerInstanceId !== source.providerInstanceId ||
      (projection.thread.activeProviderThreadId != null &&
        projection.thread.activeProviderThreadId !== source.providerThreadId)
    )
      return yield* skip("provider-changed");
    // A turn that keeps crashing the server would otherwise restart it forever.
    let chainLength = 0;
    const loopWindowStart =
      DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) -
      CONTINUATION_LOOP_WINDOW_MS;
    for (
      let run: OrchestrationV2Run | undefined = source;
      run?.restartContinuationOfRunId !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
      run = projection.runs.find((candidate) => candidate.id === run?.restartContinuationOfRunId)
    ) {
      if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
      chainLength += 1;
    }
    if (
      input.processLossCount === undefined
        ? chainLength >= MAX_CONTINUATION_CHAIN
        : input.processLossCount > MAX_CONTINUATION_CHAIN
    ) {
      return yield* Effect.logWarning("orchestration-v2.restart-continuation.skipped", {
        ...ids,
        reason: "restart-limit",
      });
    }
    if (yield* restartStopRequested(threads.getThreadRecords, projection.thread, source))
      return yield* skip("stop-requested");
    const sourceMessage = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [source.userMessageId],
    })).messages.find((message) => message.id === source.userMessageId);
    const compact =
      sourceMessage && isCompactionCommandMessage(sourceMessage) ? sourceMessage : undefined;
    if (sourceMessage && isNativeMaintenanceCommand(sourceMessage) && (!compact || settled))
      return yield* skip("maintenance-command");
    // With nothing waiting, this /compact only pays off while the cache it was sent to beat is warm.
    if (
      compact &&
      idleCompactionOf(compact) === "beforeCacheExpires" &&
      !projection.runs.some(
        (run) => run.status === "queued" && input.unheldQueuedRunIds?.includes(run.id),
      ) &&
      !isPromptCacheWarm(
        projection.providerTurns,
        source.providerThreadId,
        DateTime.toEpochMillis(yield* DateTime.now),
      )
    )
      return yield* skip("prompt-cache-expired");
    const note = restartContinuationNote(
      source,
      projection.runs,
      projection.providerTurns,
      projection.attempts,
    );
    const noteText =
      note.work.length === 0
        ? undefined
        : restartCancelledBackgroundWorkNote(note.work, input.cause);
    const text =
      noteText === undefined
        ? CONTINUE_PROMPT
        : note.settled
          ? noteText
          : `${noteText}\n\n${CONTINUE_PROMPT}`;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
        threadId: input.threadId,
        messageId,
        text: compact?.text ?? text,
        idleCompaction: compact && idleCompactionOf(compact),
        notification: compact
          ? undefined
          : {
              source: { kind: "system" },
              outcome: "updated",
              summary:
                input.cause === "provider_exit"
                  ? note.work.length === 0
                    ? "CCode requested automatic resume after the agent runtime exited"
                    : "The agent runtime exited and stopped background work"
                  : note.settled
                    ? "CCode restarted and stopped background work"
                    : "CCode requested automatic resume after restarting",
              detail: text,
            },
        attachments: [],
        modelSelection: source.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: compact?.createdBy ?? "agent",
        // A client send would release all holds. An agent's source distinguishes manual and idle compactions.
        creationSource: compact?.createdBy === "agent" ? compact.creationSource : "server",
        restartContinuationOfRunId: input.sourceRunId,
      })
      .pipe(
        Effect.flatMap(({ storedEvents, replayed }) => {
          if (replayed) return skip("command-replayed");
          // A stale command can be accepted with only a metadata update.
          const created = storedEvents.find(
            ({ event }) =>
              event.type === "run.created" &&
              event.payload.restartContinuationOfRunId === source.id,
          );
          if (!created) return skip("no-run-created");
          return Effect.logInfo("orchestration-v2.restart-continuation.dispatched", {
            ...ids,
            runId: created.event.runId,
          });
        }),
        // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
        // cleanup so delegated children recover without futile retries.
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: () => skip("instance-disabled"),
          OrchestratorRuntimeModeAboveCeilingError: () => skip("above-ceiling"),
        }),
      );
  },
  // Declined child continuations still owe parent results; existing continuation runs settle them instead.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(() =>
        input.threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId }),
      ),
    ),
);
