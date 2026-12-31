import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type DeliveryStage,
  type OrchestratorTask,
  type OrchestratorHistoryItem,
  ORCHESTRATOR_RECOVERY_LIMIT,
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
  type Orchestrator,
  type OrchestratorAgent,
  type OrchestratorQueuedAgent,
  type OrchestratorList,
  type ProjectTask,
  type ProjectTasksInput,
  type ProjectTaskPage,
  ProjectTaskState,
  projectTaskGroup,
} from "@t3tools/contracts/orchestrators";

import {
  RECENT_PROJECT_USE_MS,
  isListedThreadLineage,
  linkOriginIsFenced,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";

import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";

import type { TaskStage, WellKnownTaskStageKey } from "@t3tools/contracts/taskStage";

import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  assignmentStage,
  resolveTaskStages,
  deliveryFacts,
  taskPullRequests,
  type TaskStagePosition,
  taskStagePosition,
} from "@t3tools/shared/taskStages";
import {
  currentPullRequestChecksState,
  hasCurrentWorkflowApproval,
  hasUnknownWorkflowApproval,
  hasUnresolvedPullRequestChecks,
  pullRequestChecksUnreported,
  isActivePullRequestWatch,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
import { parseUrl } from "@t3tools/shared/url";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { threadKey } from "./state/entities.ts";
import { threadNeedsUser } from "./state/inboxBuckets.ts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "./state/models.ts";
import { effectiveSnoozed, hasBlockedCompletion } from "./state/threadSettled.ts";
import { FINISHED_LABEL, NEEDS_YOU_LABEL } from "./threadStateCopy.ts";
import { asLaunchingThread, isThreadWorking } from "./state/threadInbox.ts";
import type { PendingThreadRequests } from "./state/threadRequests.ts";
import { childThreadUserRequest } from "./state/threadShell.ts";
import { resolveThreadCurrentPullRequestLink, truncateEnd } from "./threadPullRequests.ts";

export interface EnvironmentOrchestrator extends Orchestrator {
  readonly environmentId: EnvironmentId;
}

export interface OrchestratorArrangement {
  readonly orchestrators: ReadonlyArray<EnvironmentOrchestrator>;
  readonly globalByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentOrchestrator | null>;
  /** All membership, including user chats attached for supervision. */
  readonly ownerByThreadKey: ReadonlyMap<string, EnvironmentOrchestrator>;
  /** The current orchestrator's title for chats launched as its agents. */
  readonly ownedThreadTitleByKey: ReadonlyMap<string, string>;
  /** Thread keys of orchestrators and agents still in play, which the main thread list leaves out. */
  readonly nestedThreadKeys: ReadonlySet<string>;
}

export const EMPTY_ORCHESTRATOR_ARRANGEMENT: OrchestratorArrangement = {
  orchestrators: [],
  globalByEnvironmentId: new Map(),
  ownerByThreadKey: new Map(),
  ownedThreadTitleByKey: new Map(),
  nestedThreadKeys: new Set(),
};

export function arrangeOrchestrators(
  lists: ReadonlyArray<readonly [EnvironmentId, OrchestratorList]>,
): OrchestratorArrangement {
  const orchestrators = lists.flatMap(([environmentId, list]) =>
    list.orchestrators.map((orchestrator) => ({ ...orchestrator, environmentId })),
  );
  const ownerByThreadKey = new Map<string, EnvironmentOrchestrator>();
  const ownedThreadTitleByKey = new Map<string, string>();
  const nestedThreadKeys = new Set<string>();
  const globalByEnvironmentId = new Map<EnvironmentId, EnvironmentOrchestrator | null>();
  for (const [environmentId, list] of lists) {
    if (list.global === undefined) continue;
    globalByEnvironmentId.set(environmentId, list.global && { ...list.global, environmentId });
    if (list.global)
      nestedThreadKeys.add(threadKey({ environmentId, threadId: list.global.threadId }));
  }
  for (const orchestrator of orchestrators) {
    const { environmentId } = orchestrator;
    nestedThreadKeys.add(threadKey({ environmentId, threadId: orchestrator.threadId }));
    for (const agent of orchestrator.agents) {
      const key = threadKey({ environmentId, threadId: agent.threadId });
      ownerByThreadKey.set(key, orchestrator);
      if (agent.addedBy === "orchestrator") ownedThreadTitleByKey.set(key, orchestrator.title);
      if (!agent.settled) nestedThreadKeys.add(key);
    }
  }
  return {
    orchestrators,
    globalByEnvironmentId,
    ownerByThreadKey,
    ownedThreadTitleByKey,
    nestedThreadKeys,
  };
}

/**
 * The list before the server sends one, as on a launch while it is unreachable: each project's
 * newest orchestrator chat among the cached threads. Who works for it is not known yet.
 */
export function orchestratorsFromThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
): OrchestratorList {
  const newest = new Map<ProjectId, EnvironmentThreadShell>();
  let global: EnvironmentThreadShell | undefined;
  for (const thread of threads) {
    if (
      thread.environmentId === environmentId &&
      isOrchestratorThreadId(thread.id) &&
      thread.archivedAt === null &&
      thread.deletedAt === null
    ) {
      if (isGlobalOrchestratorThreadId(thread.id)) {
        if (!global || thread.createdAt > global.createdAt) global = thread;
      } else if (thread.createdAt > (newest.get(thread.projectId)?.createdAt ?? "")) {
        newest.set(thread.projectId, thread);
      }
    }
  }
  const entry = ({ id, projectId, title, createdAt }: EnvironmentThreadShell) => ({
    threadId: id,
    projectId,
    title,
    createdAt,
    agents: [],
    olderAgentCount: 0,
    contextUpdatedAt: null,
  });
  return {
    orchestrators: [...newest.values()].map(entry),
    ...(global ? { global: entry(global) } : {}),
  };
}

/**
 * `nestedThreadKeys` for a list filtered to some projects, by `projectStandingKey`. An agent stays
 * in the list when its orchestrator's project is filtered out.
 */
export function nestedThreadKeysIn(
  arrangement: OrchestratorArrangement,
  projectKeys: ReadonlySet<string> | null,
): ReadonlySet<string> {
  if (projectKeys === null) return arrangement.nestedThreadKeys;
  return new Set(
    [...arrangement.nestedThreadKeys].filter((key) => {
      const owner = arrangement.ownerByThreadKey.get(key);
      return owner === undefined || projectKeys.has(projectStandingKey(owner));
    }),
  );
}

/** What an agent is doing, from most to least pressing for the user. */
const ORCHESTRATOR_AGENT_STATES = ["needs-you", "working", "failed", "idle", "settled"] as const;
export type OrchestratorAgentState = (typeof ORCHESTRATOR_AGENT_STATES)[number];

/** `shell` is undefined for an older settled chat the client has not loaded. */
export function orchestratorAgentState(
  agent: Pick<OrchestratorAgent, "settled">,
  shell: EnvironmentThreadShell | null | undefined,
): OrchestratorAgentState {
  if (shell == null) return agent.settled ? "settled" : "idle";
  // First: a settled chat keeps the plan it proposed, which would count as needing the user.
  if (shell.settledOverride === "settled") return "settled";
  if (threadNeedsUser(shell)) return "needs-you";
  if (isThreadWorking(shell)) return "working";
  return shell.latestRun?.status === "failed" ? "failed" : "idle";
}

/**
 * The pull requests a chat owns: ones it created, ones the user linked, and ones on its branch.
 * Agents also link pull requests they only watch or review, which must not stand for their work.
 */
export function ownThreadPullRequests(
  chat: Pick<EnvironmentThreadShell, "pullRequests" | "branch">,
): ReadonlyArray<ThreadPullRequestLink> {
  return taskPullRequests(chat);
}

export function orchestratorChatStatus(chat: EnvironmentThreadShell) {
  const links = ownThreadPullRequests(chat);
  const open = links.filter(
    (link) =>
      (!link.watch?.readIssue ||
        hasCurrentWorkflowApproval(link.watch) ||
        hasUnknownWorkflowApproval(link.watch)) &&
      (link.watch
        ? isActivePullRequestWatch(link)
        : link.snapshot?.state !== "merged" && link.snapshot?.state !== "closed"),
  );
  const workflowHolds = open.filter((link) => hasCurrentWorkflowApproval(link.watch));
  const approval =
    workflowHolds.find((link) => link.watch?.viewerCanApproveWorkflows === true) ??
    workflowHolds[0];
  const ci =
    open.find((link) => link.watch?.checksPending === true) ??
    open.find(
      (link) =>
        link.watch?.checksPending !== false &&
        link.snapshot?.checksState === "pending" &&
        !pullRequestChecksUnreported(link),
    );
  const pr = resolveThreadCurrentPullRequestLink(open);
  const unreported = open.find(pullRequestChecksUnreported);
  const checksState = pr && currentPullRequestChecksState(pr);
  const task = chat.pendingBackgroundTasks.find((item) => item.needsUserAction === true);

  if (chat.settledOverride === "settled") return { phase: "settled" } as const;
  if (chat.hasPendingApprovals || chat.pendingSubagentRequest === "approval") {
    return { phase: "approval" } as const;
  }
  if (task !== undefined) return { phase: "blocked", detail: task.description } as const;
  if (chat.hasPendingUserInput || chat.pendingSubagentRequest === "user_input") {
    return { phase: "question" } as const;
  }
  if (chat.interactionMode === "plan" && chat.hasActionableProposedPlan) {
    return { phase: "plan" } as const;
  }
  if ((chat.pendingGuestMessageCount ?? 0) > 0) return { phase: "guest" } as const;
  if (approval !== undefined) return { phase: "ci-approval", pr: approval } as const;

  const runtime = chat.runtime?.status ?? chat.latestRun?.status;
  if (chat.remoteWorking) return { phase: "agent-wait" } as const;
  if (runtime === "preparing" || runtime === "queued" || runtime === "starting") {
    return { phase: runtime } as const;
  }
  if (chat.blockedOnThreadWait === true && (chat.runningSubagentCount ?? 0) === 0) {
    return { phase: "agent-wait" } as const;
  }
  if (runtime === "running") return { phase: "working" } as const;
  // A turn that ended on its own subagent or awaited command still has work running.
  if (runtime === "idle" && chat.pendingBackgroundTasks.some(backgroundTaskRuns)) {
    return { phase: "working" } as const;
  }
  if (runtime === "failed") return { phase: "failed", detail: chat.runtime?.lastError } as const;
  if (hasBlockedCompletion(chat)) return { phase: "blocked", detail: undefined } as const;
  if (ci !== undefined) return { phase: "ci", pr: ci } as const;
  if (pr?.snapshot?.mergeability === "conflicting" || pr?.watch?.conflicting === true) {
    return { phase: "conflicts", pr } as const;
  }
  if (pr?.snapshot?.rebaseRequired === true || pr?.watch?.rebaseRequired === true) {
    return { phase: "rebase", pr } as const;
  }
  if (
    pr &&
    !pullRequestChecksUnreported(pr) &&
    (checksState === "failing" || (checksState == null && (pr.watch?.failedChecks.length ?? 0) > 0))
  ) {
    return { phase: "checks-failed", pr } as const;
  }
  if (pr?.snapshot?.reviewDecision === "changes-requested") {
    return { phase: "changes-requested", pr } as const;
  }
  if (unreported) return { phase: "checks-unreported", pr: unreported } as const;
  if (pr?.snapshot?.isDraft === true) return { phase: "draft", pr } as const;
  if (pr?.snapshot?.reviewDecision === "review-required") {
    return { phase: "review", pr } as const;
  }
  if (pr && hasUnknownWorkflowApproval(pr.watch)) {
    return { phase: "approval-unknown", pr } as const;
  }
  if (pr?.watch?.until === "merged") return { phase: "merge-wait", pr } as const;
  if (runtime === "waiting" || isThreadWorking(chat)) return { phase: "waiting" } as const;
  if (chat.latestRun?.status === "completed") return { phase: "complete" } as const;
  return { phase: "idle" } as const;
}

// A subagent's child thread is never listed, so the parent stands for its run. Watches and
// monitors wait on something outside.
function backgroundTaskRuns(task: EnvironmentThreadShell["pendingBackgroundTasks"][number]) {
  return task.kind === "subagent" || (task.kind === "command" && task.awaited === true);
}

export function liveThreadTaskStatus(chat: EnvironmentThreadShell | null | undefined) {
  return chat != null &&
    (chat.connectionPhase === undefined || chat.connectionPhase === "connected")
    ? orchestratorChatStatus(chat)
    : null;
}

type OrchestratorChatStatus = ReturnType<typeof orchestratorChatStatus>;

const STATUS_COPY = {
  approval: msg("Approval needed"),
  blocked: msg("Blocked on you"),
  question: NEEDS_YOU_LABEL,
  plan: msg("Plan ready"),
  guest: msg("Guest message"),
  "ci-approval": msg("CI approval needed"),
  preparing: msg("Preparing"),
  queued: msg("Queued"),
  starting: msg("Starting"),
  working: msg("Working"),
  "agent-wait": msg("Waiting for an agent"),
  failed: msg("Run failed"),
  ci: msg("Waiting for CI"),
  conflicts: msg("Merge conflicts"),
  rebase: msg("Rebase required"),
  "checks-failed": msg("CI failed"),
  "checks-unreported": msg("Checks no longer reported"),
  "approval-unknown": msg("Approval status unknown"),
  "changes-requested": msg("Changes requested"),
  draft: msg("Draft pull request"),
  review: msg("Awaiting review"),
  "merge-wait": msg("Awaiting merge"),
  waiting: msg("Waiting"),
  complete: msg("Turn complete"),
  idle: msg("Idle"),
  settled: FINISHED_LABEL,
} as const satisfies Record<OrchestratorChatStatus["phase"], unknown>;

export function orchestratorChatStatusLabel(status: OrchestratorChatStatus, m: M) {
  if (status.phase === "ci") {
    const count = status.pr.watch?.pendingCheckCount;
    if (count !== undefined) {
      return m(
        msg`CI · ${plural({ count }, { one: part`${{ count }} check pending`, other: part`${{ count }} checks pending` })}`,
      );
    }
  }
  return m(STATUS_COPY[status.phase]);
}

/** How loudly a status shows on a task chip: needs-you stands out, done recedes. */
type OrchestratorChatStatusTone = "needs-you" | "running" | "waiting" | "problem" | "done";

const STATUS_TONE = {
  approval: "needs-you",
  blocked: "needs-you",
  question: "needs-you",
  plan: "needs-you",
  guest: "needs-you",
  "ci-approval": "needs-you",
  preparing: "running",
  queued: "running",
  starting: "running",
  working: "running",
  "agent-wait": "running",
  failed: "problem",
  conflicts: "problem",
  rebase: "problem",
  "checks-failed": "problem",
  "checks-unreported": "problem",
  "approval-unknown": "waiting",
  "changes-requested": "problem",
  ci: "waiting",
  draft: "waiting",
  review: "waiting",
  "merge-wait": "waiting",
  waiting: "waiting",
  complete: "done",
  idle: "done",
  settled: "done",
} as const satisfies Record<OrchestratorChatStatus["phase"], OrchestratorChatStatusTone>;

export function orchestratorChatStatusTone(
  status: OrchestratorChatStatus,
): OrchestratorChatStatusTone {
  return STATUS_TONE[status.phase];
}

/**
 * The task status palette: one color per status a task chip or the Tasks panel shows, runtime
 * statuses and lifecycle stages alike. Clients map each key to a themed color.
 */
export const TASK_STATUS_ACCENTS = {
  queued: "#71717a",
  planning: "#0369a1",
  working: "#2563eb",
  testing: "#0e7490",
  "agent-wait": "#4f46e5",
  "needs-input": "#a16207",
  approval: "#c2410c",
  ci: "#0f766e",
  "ci-failed": "#b91c1c",
  conflicts: "#be123c",
  "changes-requested": "#c026d3",
  review: "#7c3aed",
  draft: "#64748b",
  "merge-wait": "#047857",
  merged: "#9333ea",
  released: "#4d7c0f",
  failed: "#dc2626",
  complete: "#15803d",
  idle: "#64748b",
} as const;
export type TaskStatusColor = keyof typeof TASK_STATUS_ACCENTS;

const STATUS_COLOR = {
  approval: "approval",
  blocked: "needs-input",
  question: "needs-input",
  plan: "needs-input",
  guest: "needs-input",
  "ci-approval": "approval",
  preparing: "queued",
  queued: "queued",
  starting: "queued",
  working: "working",
  "agent-wait": "agent-wait",
  failed: "failed",
  conflicts: "conflicts",
  rebase: "conflicts",
  "checks-failed": "ci-failed",
  "checks-unreported": "ci",
  "approval-unknown": "ci",
  "changes-requested": "changes-requested",
  ci: "ci",
  draft: "draft",
  review: "review",
  "merge-wait": "merge-wait",
  waiting: "idle",
  complete: "complete",
  idle: "idle",
  settled: "idle",
} as const satisfies Record<OrchestratorChatStatus["phase"], TaskStatusColor>;

export function orchestratorChatStatusColor(status: OrchestratorChatStatus): TaskStatusColor {
  return STATUS_COLOR[status.phase];
}

/** Where the chat's task is in the project's stages; null when the project shows none of them. */
export function chatTaskStage(
  chat: Pick<
    EnvironmentThreadShell,
    "stage" | "pullRequests" | "branch" | "settledOverride" | "latestRun" | "source"
  >,
  stages: ReadonlyArray<TaskStage>,
): TaskStagePosition | null {
  return taskStagePosition(
    {
      stage: chat.stage,
      pullRequests: ownThreadPullRequests(chat),
      settled: chat.settledOverride === "settled",
      // A provider session outlives a queued follow-up, so the task does not read as queued again.
      started: chat.latestRun?.startedAt != null || chat.source.activeProviderThreadId !== null,
    },
    stages,
  );
}

export function taskChipStage(
  thread: EnvironmentThreadShell,
  settings: ServerSettings | null | undefined,
): TaskStagePosition | null {
  const { taskStages } = resolveProjectSettings(
    settings ?? DEFAULT_SERVER_SETTINGS,
    thread.projectId,
  ).settings;
  return chatTaskStage(thread, resolveTaskStages(taskStages));
}

const TASK_STAGE_COPY = {
  queued: msg("Queued"),
  planning: msg("Planning"),
  building: msg("Building"),
  testing: msg("Testing"),
  review: msg("In review"),
  done: msg("Done"),
  released: msg("Released"),
} as const satisfies Record<WellKnownTaskStageKey, unknown>;

/** A project's own name for the stage, else its built-in one. */
export function taskStageName(stage: TaskStage, m: M, merged = false): string {
  if (stage.label !== undefined) return stage.label;
  if (stage.key === "done" && merged) return m(msg("Merged"));
  return stage.key in TASK_STAGE_COPY
    ? m(TASK_STAGE_COPY[stage.key as WellKnownTaskStageKey])
    : stage.key;
}

const TASK_STAGE_COLOR = {
  queued: "queued",
  planning: "planning",
  building: "working",
  testing: "testing",
  review: "review",
  done: "complete",
  released: "released",
} as const satisfies Record<WellKnownTaskStageKey, TaskStatusColor>;

export function taskChipStageColor(position: TaskStagePosition): TaskStatusColor {
  const key = position.stage.key;
  if (key === "done" && position.merged) return "merged";
  return Object.hasOwn(TASK_STAGE_COLOR, key)
    ? TASK_STAGE_COLOR[key as WellKnownTaskStageKey]
    : "idle";
}

export function taskChipStageLabel(position: TaskStagePosition | null, status: string, m: M) {
  if (position === null) return null;
  const label = taskStageName(position.stage, m, position.merged);
  return label === status ? null : label;
}

/** "Building 3/7", for surfaces that show the stage as plain text. */
export function taskStageCompactLabel(position: TaskStagePosition, m: M): string {
  return `${taskStageName(position.stage, m, position.merged)} ${position.step}/${position.steps}`;
}

/** Read aloud in place of the compact "Building 3/7". */
export function taskStageAccessibleLabel(position: TaskStagePosition, m: M): string {
  const name = taskStageName(position.stage, m, position.merged);
  return m(
    msg`Stage: ${{ name }}, step ${{ step: position.step }} of ${{ steps: position.steps }}`,
  );
}

export function orchestratorHubChatCount(state: "working" | "idle", count: number, m: M) {
  return state === "working" ? m(msg`${{ count }} in progress`) : m(msg`${{ count }} open`);
}

export function orchestratorProjectActivityPreview(
  working: ReadonlyArray<EnvironmentThreadShell>,
  hostThreadId: ThreadId,
  limit: number,
) {
  type Entry = { chat: EnvironmentThreadShell; status: OrchestratorChatStatus };
  const preview: Entry[] = [];
  let running: Entry | undefined;
  let checks: Entry | undefined;
  let review: Entry | undefined;
  const host = working.find((chat) => chat.id === hostThreadId);
  for (const chat of working) {
    if (chat === host) continue;
    const status = orchestratorChatStatus(chat);
    const entry = { chat, status };
    if (preview.length < limit) preview.push(entry);
    if (status.phase === "working") running ??= entry;
    if (status.phase === "ci") checks ??= entry;
    if (status.phase === "review") review ??= entry;
    if (preview.length === limit && running && checks && review) break;
  }
  // Keep running work, CI, and review visible when they compete for space.
  return {
    entries: [...new Set([running, checks, review, ...preview])]
      .filter((entry) => entry !== undefined)
      .slice(0, limit),
    host,
    remaining: Math.max(0, working.length - Number(host !== undefined) - limit),
  };
}

export function orchestratorProjectActivityHostLabel(host: EnvironmentThreadShell, m: M) {
  const phase = orchestratorChatStatusLabel(orchestratorChatStatus(host), m);
  return m(msg`Orchestrator · ${{ phase }}`);
}

/** "2 chats need you" while each holds one request, else "3 requests need you". */
export function orchestratorNeedsYouCount(count: number, m: M, chatCount = count) {
  return m(
    count === chatCount
      ? msg`${plural({ count }, { one: part`${{ count }} chat needs you`, other: part`${{ count }} chats need you` })}`
      : msg({
          context: "requests waiting on the user across one or more chats",
        })`${plural({ count }, { one: part`${{ count }} request needs you`, other: part`${{ count }} requests need you` })}`,
  );
}

export function orchestratorProjectActivityLabel(
  working: ReadonlyArray<EnvironmentThreadShell>,
  m: M,
): string | null {
  let count = 0;
  let ci: Extract<OrchestratorChatStatus, { phase: "ci" }> | undefined;
  let multipleCI = false;
  let next: OrchestratorChatStatus | undefined;
  for (const chat of working) {
    const status = orchestratorChatStatus(chat);
    switch (status.phase) {
      case "working":
        count++;
        break;
      case "ci":
        multipleCI ||= ci !== undefined && ci.pr.url !== status.pr.url;
        if (ci === undefined || status.pr.watch?.pendingCheckCount !== undefined) ci = status;
        break;
      case "preparing":
      case "queued":
      case "starting":
      case "agent-wait":
      case "ci-approval":
      case "review":
      case "approval-unknown":
      case "merge-wait":
      case "waiting":
        if (next === undefined || next.phase === "waiting") next = status;
        break;
    }
  }
  const labels = [];
  if (count > 0) {
    labels.push(
      m(
        msg`${plural({ count }, { one: part`${{ count }} chat working`, other: part`${{ count }} chats working` })}`,
      ),
    );
  }
  if (ci !== undefined) {
    labels.push(multipleCI ? m(STATUS_COPY.ci) : orchestratorChatStatusLabel(ci, m));
  }
  if (labels.length === 0 && next !== undefined) {
    labels.push(orchestratorChatStatusLabel(next, m));
  }
  return labels.length > 0 ? labels.join(" · ") : null;
}

export function orchestratorChatStatusDetail(
  status: OrchestratorChatStatus,
  requests: PendingThreadRequests | null = null,
): string | undefined {
  const approval = requests?.approvals[0];
  // The one-time review already shows the action. Its fallback prompt also includes technical IDs.
  if (status.phase === "approval" && approval?.accessRequest) return undefined;
  let detail =
    status.phase === "question"
      ? requests?.userInputs[0]?.questions[0]?.question
      : status.phase === "approval"
        ? (approval?.reason ?? approval?.detail)
        : "detail" in status
          ? status.detail
          : undefined;
  if (status.phase === "ci-approval") {
    detail = status.pr.watch?.awaitingApproval?.find((key) => parseUrl(key) === null);
  }
  return conciseOrchestratorReason(detail);
}

function conciseOrchestratorReason(reason: string | null | undefined) {
  return reason ? truncateEnd(reason.replace(/\s+/g, " ").trim(), 240) : undefined;
}

function orchestratorUserOnlyRequestItem(
  chat: EnvironmentThreadShell,
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
) {
  const request = chat.source.pendingRuntimeRequest;
  if (request?.userOnly !== true) return undefined;
  const item = rows.find((row) => String(row.item.id) === String(request.id))?.item;
  return item?.type === "secret_request" || item?.type === "link_request" ? item : undefined;
}

function actionablePlanItemId(thread: EnvironmentThreadStructure | null) {
  const projection = thread?.projection;
  if (!projection) return null;
  const active = new Set(
    projection.plans.flatMap((plan) =>
      plan.kind === "proposed_plan" && plan.status === "active" ? [plan.id] : [],
    ),
  );
  return (
    projection.visibleTurnItems.findLast(
      ({ item }) => item.type === "proposed_plan" && active.has(item.planId),
    )?.item.id ?? null
  );
}

const REQUEST_ACTIONS = {
  approval: msg("Open approval"),
  blocked: msg("Open chat"),
  question: msg("Open question"),
  plan: msg("Open plan"),
  guest: msg("Open chat"),
  "ci-approval": msg("Open pull request"),
} as const;

type RequestStatus = Extract<OrchestratorChatStatus, { phase: keyof typeof REQUEST_ACTIONS }>;

export interface OrchestratorRequestRow {
  readonly questions: PendingThreadRequests["userInputs"];
  readonly approvals: PendingThreadRequests["approvals"];
  readonly source: EnvironmentThreadShell;
  readonly status: RequestStatus;
  readonly detail: string | undefined;
  readonly userOnly: boolean;
  readonly requestCount: number;
  readonly timelineItemId: TurnItemId | null;
}

function isRequestStatus(status: OrchestratorChatStatus): status is RequestStatus {
  return Object.hasOwn(REQUEST_ACTIONS, status.phase);
}

export function orchestratorRequestRowCopy(request: OrchestratorRequestRow, m: M) {
  const { status, userOnly, requestCount: count } = request;
  const action =
    userOnly || status.phase === "plan"
      ? request.timelineItemId === null
        ? REQUEST_ACTIONS.blocked
        : userOnly
          ? msg("Open request")
          : REQUEST_ACTIONS.plan
      : REQUEST_ACTIONS[status.phase];
  return {
    kind: userOnly
      ? m(msg("Action required"))
      : status.phase === "question"
        ? m(msg("Question"))
        : orchestratorChatStatusLabel(status, m),
    count: count > 1 ? m(msg`${{ count }} pending requests`) : null,
    action: count > 1 ? m(msg("Open requests")) : m(action),
  };
}

export type OrchestratorRequestChat = EnvironmentThreadShell & {
  readonly inlineDecisionIds?: ReadonlySet<string>;
};

export function createOrchestratorRequestRowsAtom(input: {
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly quietThreadAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadStructure | null>;
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
  readonly quietVisibleTurnItemsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<ThreadStructureVisibleTurnItem>>;
}) {
  return Atom.family((chat: OrchestratorRequestChat) =>
    Atom.make((get) => {
      const ref = { environmentId: chat.environmentId, threadId: chat.id };
      const rolledUp = chat.pendingSubagentRequest != null;
      const status = orchestratorChatStatus(chat);
      const ownStatus = rolledUp
        ? orchestratorChatStatus({ ...chat, pendingSubagentRequest: null })
        : status;
      const rows: OrchestratorRequestRow[] = [];
      const add = (source: EnvironmentThreadShell, status: RequestStatus) => {
        const target = { environmentId: source.environmentId, threadId: source.id };
        const allPending =
          status.phase === "approval" || status.phase === "question"
            ? get(input.pendingRequestsAtom(target))
            : null;
        const excluded = source === chat ? chat.inlineDecisionIds : undefined;
        const pending =
          allPending && excluded
            ? {
                ...allPending,
                userInputs: allPending.userInputs.filter(
                  (request) => !excluded.has(request.requestId),
                ),
              }
            : allPending;
        const runtimeRequest = source.source.pendingRuntimeRequest;
        const privateRequest =
          runtimeRequest?.userOnly === true && runtimeRequest.orchestratorDecision !== true
            ? runtimeRequest
            : null;
        const decisions = pending?.userInputs.filter((request) => request.decisionCard) ?? [];
        const decisionCount = Math.max(decisions.length, source.pendingDecisionCount ?? 0);
        const providerCount =
          (pending?.approvals.length ?? 0) + (pending?.userInputs.length ?? 0) - decisions.length;
        const first = pending?.approvals.length ? { phase: "approval" as const } : status;
        const userOnly = first.phase === "question" && privateRequest !== null;
        const hasSeparatePrivateCard =
          privateRequest !== null &&
          !pending?.userInputs.some(({ requestId }) => requestId === privateRequest.id);
        const privateItem = userOnly
          ? orchestratorUserOnlyRequestItem(source, get(input.quietVisibleTurnItemsAtom(target)))
          : undefined;
        rows.push({
          source,
          questions:
            pending?.userInputs.filter(
              (item) => item.questions.length > 0 && item.responseCapability !== "not_resumable",
            ) ?? [],
          approvals: pending?.approvals ?? [],
          status: first,
          detail: userOnly
            ? conciseOrchestratorReason(privateItem?.reason)
            : orchestratorChatStatusDetail(first, pending),
          timelineItemId:
            first.phase === "plan"
              ? actionablePlanItemId(get(input.quietThreadAtom(target)))
              : (privateItem?.id ?? null),
          requestCount: Math.max(1, providerCount + decisionCount + Number(hasSeparatePrivateCard)),
          userOnly,
        });
      };
      if (
        isRequestStatus(ownStatus) &&
        (ownStatus.phase !== "ci-approval" || status.phase === "ci-approval")
      ) {
        add(chat, ownStatus);
      }
      if (rolledUp) {
        for (const child of get(input.childThreadInputsAtom(ref))) {
          const current = get(
            input.quietThreadShellAtom({ environmentId: child.environmentId, threadId: child.id }),
          );
          if (
            !current ||
            current.archivedAt !== null ||
            current.deletedAt !== null ||
            childThreadUserRequest(current.source) === null
          )
            continue;
          const childStatus = orchestratorChatStatus({ ...current, pendingSubagentRequest: null });
          if (
            childStatus.phase === "approval" ||
            childStatus.phase === "question" ||
            childStatus.phase === "blocked"
          ) {
            add(current, childStatus);
          }
        }
      }
      return rows;
    }).pipe(Atom.setIdleTTL(0)),
  );
}

function orchestratorHubBucket(
  status: OrchestratorChatStatus,
  canWriteSourceControl: boolean,
): keyof ProjectStanding["chats"] {
  switch (status.phase) {
    case "approval":
    case "question":
    case "plan":
    case "guest":
    case "blocked":
      return "needs-you";
    case "ci-approval":
      return canWriteSourceControl && status.pr.watch?.viewerCanApproveWorkflows === true
        ? "needs-you"
        : "working";
    case "preparing":
    case "queued":
    case "starting":
    case "working":
    case "agent-wait":
    case "ci":
    case "review":
    case "approval-unknown":
    case "merge-wait":
    case "waiting":
      return "working";
    case "failed":
    case "checks-failed":
      return "failed";
    default:
      return "idle";
  }
}

export function orchestratorHubHost(host: EnvironmentThreadShell | null) {
  return host === null || effectiveSnoozed(host, { now: DateTime.formatIso(DateTime.nowUnsafe()) })
    ? null
    : host;
}

export function orchestratorHubChats(
  standing: ProjectStanding | null | undefined,
  hostChat: EnvironmentThreadShell | null,
  canWriteSourceControl: boolean,
) {
  const host = orchestratorHubHost(hostChat);
  const chats: Record<keyof ProjectStanding["chats"], EnvironmentThreadShell[]> = {
    "needs-you": [],
    working: [],
    failed: [],
    idle: [],
  };
  if (host !== null) {
    const status = orchestratorChatStatus(host);
    const state = orchestratorHubBucket(status, canWriteSourceControl);
    if (state === "needs-you") {
      chats["needs-you"].push(host);
    } else if (state === "working" && ("pr" in status || status.phase === "agent-wait")) {
      chats.working.push(host);
    } else if (status.phase === "checks-failed") {
      chats.failed.push(host);
    }
  }
  if (standing) {
    for (const rows of Object.values(standing.chats)) {
      for (const chat of rows)
        chats[orchestratorHubBucket(orchestratorChatStatus(chat), canWriteSourceControl)].push(
          chat,
        );
    }
  }
  return chats;
}

export type NeedsYouRequestShell = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "pendingDecisionCount" | "pendingSubagentRequest"
> & {
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
};

/**
 * The requests one chat holds for the user, as far as its shell tells: its decision cards, the
 * approval or question the server surfaces besides them, and an agent's request it relays. A chat
 * that needs the user for something else, such as a plan, counts once.
 */
export function chatNeedsYouRequestCount(chat: NeedsYouRequestShell): number {
  const first = chat.source?.pendingRuntimeRequest;
  // The server surfaces an approval before any question, so a decision card hides only a question.
  const provider =
    chat.hasPendingApprovals ||
    (first?.kind === "user_input" && first.orchestratorDecision !== true);
  return Math.max(
    1,
    (chat.pendingDecisionCount ?? 0) +
      Number(provider) +
      Number(chat.pendingSubagentRequest != null),
  );
}

export const orchestratorNeedsYouRequestCount = (chats: ReadonlyArray<NeedsYouRequestShell>) =>
  chats.reduce((total, chat) => total + chatNeedsYouRequestCount(chat), 0);

/** One thing that wakes an orchestrator without the user: a schedule, webhook or watched PR. */
export type OrchestratorSubscription =
  | { readonly kind: "task"; readonly key: string; readonly task: ScheduledTask }
  | {
      readonly kind: "pull-request";
      readonly key: string;
      /** The chat that watches it: the orchestrator or one of its agents. */
      readonly threadId: ThreadId;
      readonly pullRequest: ThreadPullRequestLink;
    };

export function orchestratorSubscriptions(input: {
  readonly orchestratorThreadId: ThreadId;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  /** The orchestrator's own shell first, then its agents'. */
  readonly threads: ReadonlyArray<Pick<EnvironmentThreadShell, "id" | "pullRequests">>;
}): ReadonlyArray<OrchestratorSubscription> {
  return [
    ...input.tasks.flatMap((task) =>
      task.threadId === input.orchestratorThreadId && task.enabled
        ? [{ kind: "task" as const, key: `task:${task.id}`, task }]
        : [],
    ),
    ...input.threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((pullRequest) =>
        pullRequest.watch === undefined
          ? []
          : [
              {
                kind: "pull-request" as const,
                key: `pull-request:${thread.id}:${pullRequest.url}`,
                threadId: thread.id,
                pullRequest,
              },
            ],
      ),
    ),
  ];
}

export interface ProjectStanding {
  readonly leadRequest?: EnvironmentThreadShell;
  /**
   * Open chats by state. Settled and snoozed ones and the orchestrator's own chat are left out.
   * `working` holds chats whose agent is still engaged, parked on a pull request watch included:
   * see `isChatRunning`.
   */
  readonly chats: Readonly<
    Record<Exclude<OrchestratorAgentState, "settled">, ReadonlyArray<EnvironmentThreadShell>>
  >;
  /** Its newest activity, settled chats included; null for a project without chats. */
  readonly lastActiveAt: string | null;
  /**
   * Whether the user wrote in the project within `RECENT_PROJECT_USE_MS`. Agent messages and
   * scheduled runs do not count.
   */
  readonly recentlyUsed: boolean;
}

export const projectStandingKey = (ref: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) => `${ref.environmentId}:${ref.projectId}`;

export function orchestratorCatchUpLabel(
  host: EnvironmentThreadShell,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  owners: OrchestratorArrangement["ownerByThreadKey"],
  previousVisit: string | null | undefined,
  resolve: M,
) {
  if (previousVisit == null) return null;
  const since = Date.parse(previousVisit);
  let running = 0;
  let failed = 0;
  const merged = new Set<string>();
  for (const thread of threads) {
    const { environmentId, id } = thread;
    if (
      environmentId !== host.environmentId ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    )
      continue;
    const owner = owners.get(threadKey({ environmentId, threadId: id }));
    if (
      id !== host.id &&
      (isOrchestratorThreadId(id) ||
        !isListedThreadLineage(thread.lineage) ||
        (!isGlobalOrchestratorThreadId(host.id) &&
          (owner?.projectId ?? thread.projectId) !== host.projectId))
    )
      continue;
    if (id !== host.id && isChatRunning(thread)) running++;
    if (
      thread.latestRun?.status === "failed" &&
      Date.parse(thread.latestRun.completedAt ?? "") > since
    )
      failed++;
    for (const pr of visibleThreadPullRequests(thread.pullRequests ?? [])) {
      if (pr.snapshot?.state === "merged" && Date.parse(pr.snapshot.mergedAt ?? "") > since)
        merged.add(pr.url);
    }
  }
  const counts = [
    merged.size > 0 ? resolve(msg`${{ merged: merged.size }} merged`) : null,
    running > 0 ? resolve(msg`${{ count: running }} running`) : null,
    failed > 0 ? resolve(msg`${{ failed }} failed`) : null,
  ].filter((count) => count !== null);
  if (counts.length === 0) return null;
  return resolve(msg`Since you last read: ${{ counts: counts.join(" · ") }}`);
}

/**
 * Where every project stands, from all of its chats and not only its orchestrator's agents. An
 * agent working in another project counts for the project whose orchestrator runs it.
 */
export function projectStandings(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  ownerByThreadKey: OrchestratorArrangement["ownerByThreadKey"],
  /** When the user last wrote in settled chats the client does not hold, by `projectStandingKey`. */
  olderUserMessageTimes?: ReadonlyMap<string, string>,
): ReadonlyMap<string, ProjectStanding> {
  const nowUtc = DateTime.nowUnsafe();
  const now = DateTime.formatIso(nowUtc);
  const usedSince = DateTime.toEpochMillis(nowUtc) - RECENT_PROJECT_USE_MS;
  const standings = new Map<
    string,
    {
      leadRequest?: EnvironmentThreadShell;
      chats: Record<Exclude<OrchestratorAgentState, "settled">, EnvironmentThreadShell[]>;
      lastActiveAt: string | null;
      recentlyUsed: boolean;
    }
  >();
  const standingOf = (key: string) => {
    let standing = standings.get(key);
    if (standing === undefined) {
      standing = {
        chats: { "needs-you": [], working: [], failed: [], idle: [] },
        lastActiveAt: null,
        recentlyUsed: false,
      };
      standings.set(key, standing);
    }
    return standing;
  };
  for (const [key, at] of olderUserMessageTimes ?? []) {
    const standing = standingOf(key);
    standing.lastActiveAt = at;
    standing.recentlyUsed = Date.parse(at) >= usedSince;
  }
  for (const thread of threads) {
    const listed = isListedThreadLineage(thread.lineage);
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isGlobalOrchestratorThreadId(thread.id) ||
      (!listed && thread.lineage.sideChat !== true)
    ) {
      continue;
    }
    const { environmentId } = thread;
    const owner = ownerByThreadKey.get(threadKey({ environmentId, threadId: thread.id }));
    const key = projectStandingKey({
      environmentId,
      projectId: owner?.projectId ?? thread.projectId,
    });
    // Older servers do not say who wrote a message.
    const usedAt =
      thread.latestUserAuthoredMessageAt === undefined
        ? thread.latestUserMessageAt
        : thread.latestUserAuthoredMessageAt;
    if (usedAt != null && Date.parse(usedAt) >= usedSince) standingOf(key).recentlyUsed = true;
    // A side chat has no row of its own, but writing in it is using the project.
    if (!listed) continue;
    if (isOrchestratorThreadId(thread.id)) {
      if (effectiveSnoozed(thread, { now }) || thread.settledOverride === "settled") continue;
      const status = orchestratorChatStatus(thread);
      if (
        !("pr" in status) &&
        orchestratorHubBucket(status, false) !== "needs-you" &&
        !ownThreadPullRequests(thread).some(
          (link) =>
            link.snapshot?.state === "open" ||
            (link.snapshot === null && needsPullRequestVerification(link)),
        )
      )
        continue;
    }
    const standing = standingOf(key);
    if (isOrchestratorThreadId(thread.id)) {
      standing.leadRequest = thread;
      continue;
    }
    const activeAt =
      thread.latestRun?.completedAt ?? thread.latestUserMessageAt ?? thread.createdAt;
    if (standing.lastActiveAt === null || activeAt > standing.lastActiveAt) {
      standing.lastActiveAt = activeAt;
    }
    const state = orchestratorAgentState({ settled: thread.settledOverride === "settled" }, thread);
    if (state !== "settled" && !effectiveSnoozed(thread, { now }))
      standing.chats[state].push(thread);
  }
  return standings;
}

// Matches the card id in apps/server/src/peer/PeerLinkRequests.ts: the link tool returns at once.
const LINK_REQUEST_ID_PREFIX = "turn-item:link-request:";

/**
 * Whether a provider turn runs for the chat now, rather than it waiting on something else. Its
 * subagents count, as their threads are never listed; a linked environment lists its own run.
 */
export function isChatRunning(chat: EnvironmentThreadShell): boolean {
  // A turn held on the user's approval or answer waits; an async question lets it work on.
  const request = chat.source.pendingRuntimeRequest;
  if (
    chat.hasPendingApprovals ||
    (request?.kind === "user_input" &&
      request.blocking !== false &&
      !request.id.startsWith(LINK_REQUEST_ID_PREFIX))
  ) {
    return false;
  }
  if (chat.blockedOnThreadWait === true) return (chat.runningSubagentCount ?? 0) > 0;
  const runtime = chat.runtime?.status;
  if (runtime === "idle") return chat.pendingBackgroundTasks.some(backgroundTaskRuns);
  return (
    runtime === "running" ||
    runtime === "preparing" ||
    runtime === "queued" ||
    runtime === "starting"
  );
}

/**
 * What a project waits on while nothing runs; a number is a pull request's, and `wakeAt` the next
 * run of a scheduled task bound to its orchestrator.
 */
export type ProjectWait = "ci" | "agent" | "other" | number | { readonly wakeAt: string };

function projectWait(chat: EnvironmentThreadShell): ProjectWait {
  const status = orchestratorChatStatus(chat);
  if (status.phase === "ci") return "ci";
  if ("pr" in status && status.pr !== undefined) return status.pr.number;
  if (status.phase === "agent-wait") return "agent";
  // The orchestrator watches its agents' pull requests, which are not its own.
  for (const task of chat.pendingBackgroundTasks) {
    if (task.kind === "monitor" && task.pullRequest !== undefined) {
      return task.pullRequest.number;
    }
  }
  return "other";
}

const PROJECT_SHELVES = ["needs-you", "working", "projects"] as const;
export type ProjectShelf = (typeof PROJECT_SHELVES)[number];
export const PROJECT_SHELF_LABELS = {
  "needs-you": NEEDS_YOU_LABEL,
  // The group also holds idle projects, so it does not say work is running.
  working: msg({ context: "sidebar section" })`Active`,
  projects: msg("Projects"),
};

export type ProjectRowStatus =
  | {
      readonly kind: "needs-you" | "failed" | "working";
      readonly count: number;
      readonly threads?: readonly Pick<EnvironmentThreadShell, "id" | "title" | "environmentId">[];
    }
  | { readonly kind: "waiting"; readonly count: number; readonly wait: ProjectWait }
  | { readonly kind: "quiet"; readonly activeAt: string };

/**
 * Open work holds a project in the main group, and so does a pin or the user's recent use, so a
 * project does not drop out when its last turn ends. A scheduled wake is not open work.
 */
export function projectShelf(
  status: {
    readonly kind: ProjectRowStatus["kind"];
    readonly wait?: ProjectWait | null;
  } | null,
  standing: Pick<ProjectStanding, "recentlyUsed"> | undefined,
  project: Pick<EnvironmentProject, "pinnedAt" | "archivedAt">,
): ProjectShelf {
  if (status?.kind === "needs-you") return "needs-you";
  const hasOpenWork =
    status?.kind === "working" ||
    status?.kind === "failed" ||
    (status?.kind === "waiting" && typeof status.wait !== "object");
  if (hasOpenWork) return "working";
  const relevant = project.pinnedAt != null || standing?.recentlyUsed === true;
  return project.archivedAt == null && relevant ? "working" : "projects";
}

export function projectShelves<Row>(
  rows: readonly Row[],
  statusOf: (row: Row) => { readonly shelf: ProjectShelf },
) {
  const groups: Record<ProjectShelf, Row[]> = { "needs-you": [], working: [], projects: [] };
  for (const row of rows) groups[statusOf(row).shelf].push(row);
  return PROJECT_SHELVES.flatMap((shelf) =>
    groups[shelf].length ? [{ shelf, rows: groups[shelf] }] : [],
  );
}

export function projectRowStatus(
  standing: ProjectStanding | undefined,
  own: { readonly shell: EnvironmentThreadShell } | null,
  viewer: {
    readonly canWriteSourceControl: boolean;
    /** The orchestrator's next scheduled wake, which alone makes the project wait. */
    readonly nextWakeAt?: string | undefined;
  },
): ProjectRowStatus | null {
  const hubBucket = (chat: EnvironmentThreadShell) =>
    orchestratorHubBucket(orchestratorChatStatus(chat), viewer.canWriteSourceControl);
  const chats: Record<keyof ProjectStanding["chats"], EnvironmentThreadShell[]> = {
    "needs-you": [],
    working: [],
    failed: [],
    idle: [],
  };
  for (const rows of Object.values(standing?.chats ?? {})) {
    for (const chat of rows) chats[hubBucket(chat)].push(chat);
  }
  const host = own === null ? null : orchestratorHubHost(own.shell);
  const hostStatus = host === null ? null : orchestratorChatStatus(host);
  const hostBucket =
    hostStatus === null ? null : orchestratorHubBucket(hostStatus, viewer.canWriteSourceControl);
  let ownState = host === null ? null : orchestratorAgentState({ settled: false }, host);
  // The Hub's own reading of the orchestrator's chat wins: a request for the user, or its pull
  // request's failed checks, even while it watches that pull request.
  if (hostBucket === "needs-you") ownState = "needs-you";
  else if (hostStatus?.phase === "checks-failed") ownState = "failed";
  // A chat whose agent stopped but whose pull request still waits on CI, review or a merge is in
  // progress for the Hub; it waits rather than runs. The Hub lists the orchestrator itself only
  // for such a wait on its own pull request or another agent.
  const inProgress = [...chats.working];
  if (
    host !== null &&
    (ownState === "working" ||
      (ownState === "idle" &&
        hostBucket === "working" &&
        hostStatus !== null &&
        ("pr" in hostStatus || hostStatus.phase === "agent-wait")))
  ) {
    inProgress.push(host);
  }
  const running = inProgress.filter(isChatRunning);
  const requests =
    orchestratorNeedsYouRequestCount(chats["needs-you"]) +
    (host !== null && ownState === "needs-you" ? chatNeedsYouRequestCount(host) : 0);
  if (requests > 0) return { kind: "needs-you", count: requests };
  const failed = chats.failed.length + Number(ownState === "failed");
  if (failed > 0) return { kind: "failed", count: failed };
  if (running.length)
    return {
      kind: "working",
      count: running.length,
      threads: running.map(({ id, title, environmentId }) => ({ id, title, environmentId })),
    };

  const wakeAt =
    viewer.nextWakeAt && !DateTime.isPastUnsafe(DateTime.makeUnsafe(viewer.nextWakeAt))
      ? viewer.nextWakeAt
      : undefined;
  if (inProgress[0] !== undefined) {
    return { kind: "waiting", count: inProgress.length, wait: projectWait(inProgress[0]) };
  }
  if (wakeAt) return { kind: "waiting", count: 1, wait: { wakeAt } };
  const activeAt = [standing?.lastActiveAt, host?.latestRun?.completedAt]
    .filter((at) => at != null)
    .sort()
    .at(-1);
  return activeAt === undefined ? null : { kind: "quiet", activeAt };
}

// Intl formatters are slow to build on Hermes, so each is made once.
const wakeFormats: Partial<Record<WakeLabelForm | "today", Intl.DateTimeFormat>> = {};
const WAKE_FORMAT_OPTIONS = {
  today: { hour: "numeric", minute: "2-digit" },
  short: { month: "short", day: "numeric" },
  dated: { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  exact: { dateStyle: "full", timeStyle: "short" },
} as const satisfies Record<WakeLabelForm | "today", Intl.DateTimeFormatOptions>;

/**
 * How a wake on a later day reads: `short` names the day for a narrow row, `dated` adds the time
 * where the row has room, and `exact` spells out both for a tooltip and screen readers.
 */
export type WakeLabelForm = "short" | "dated" | "exact";

const wakeFormat = (form: WakeLabelForm | "today") =>
  (wakeFormats[form] ??= new Intl.DateTimeFormat(undefined, WAKE_FORMAT_OPTIONS[form]));

const isToday = (at: Date) =>
  at.toDateString() === DateTime.toDate(DateTime.nowUnsafe()).toDateString();

function projectWakeLabel(wakeAt: string, m: M, form: WakeLabelForm): string {
  const at = DateTime.toDate(DateTime.makeUnsafe(wakeAt));
  if (form !== "exact" && isToday(at)) {
    return m(
      msg({
        context: "a project waits for its orchestrator's scheduled wake today, at a time",
      })`Wakes ${{
        time: wakeFormat("today").format(at),
      }}`,
    );
  }
  return m(
    msg({
      context: "a project waits for its orchestrator's scheduled wake on a later day",
    })`Wakes ${{
      date: wakeFormat(form).format(at),
    }}`,
  );
}

/**
 * The full local day and time of a wake the row shortens to its day, for a tooltip and screen
 * readers; null when the row already shows all of it.
 */
export function projectWaitingExactLabel(
  status: Extract<ProjectRowStatus, { kind: "waiting" }>,
  m: M,
): string | null {
  const { count, wait } = status;
  if (count > 1 || typeof wait !== "object") return null;
  return isToday(DateTime.toDate(DateTime.makeUnsafe(wait.wakeAt)))
    ? null
    : projectWakeLabel(wait.wakeAt, m, "exact");
}

/** "Waiting on CI", "Waiting on #3", "Wakes 14:30", or "2 waiting". */
export function projectWaitingLabel(
  status: Extract<ProjectRowStatus, { kind: "waiting" }>,
  m: M,
  wakeForm: Exclude<WakeLabelForm, "exact"> = "short",
): string {
  const { count, wait } = status;
  if (count > 1) {
    return m(
      msg({
        context: "how many of a project's chats wait on CI, a pull request or another agent",
      })`${plural({ count }, { one: part`${{ count }} waiting`, other: part`${{ count }} waiting` })}`,
    );
  }
  if (typeof wait === "object") return projectWakeLabel(wait.wakeAt, m, wakeForm);
  if (typeof wait === "number") {
    return m(
      msg({ context: "a project waits on a pull request, by number" })`Waiting on #${{
        number: wait,
      }}`,
    );
  }
  switch (wait) {
    case "ci":
      return m(msg({ context: "a project waits for its CI checks" })`Waiting on CI`);
    case "agent":
      return m(STATUS_COPY["agent-wait"]);
    case "other":
      return m(STATUS_COPY.waiting);
  }
}

export const ORCHESTRATOR_WORK_SECTIONS = ["inbox", "progress", "ready", "history"] as const;
export const ORCHESTRATOR_WORK_LABELS = {
  inbox: msg("Inbox"),
  progress: msg("In progress"),
  ready: msg("Ready"),
  history: msg("History"),
};

const ORCHESTRATOR_PROGRESS_LABELS = {
  queued: STATUS_COPY.queued,
  blocked: msg("Blocked"),
  working: STATUS_COPY.working,
  waiting: STATUS_COPY.waiting,
};

export interface OrchestratorWorkItem {
  readonly chat: EnvironmentThreadShell;
  readonly projectId: ProjectId;
  readonly ownerThreadId: ThreadId;
  readonly section: (typeof ORCHESTRATOR_WORK_SECTIONS)[number];
  readonly state: "queued" | "working" | "waiting" | "needs-you" | "blocked" | "complete";
  readonly task: OrchestratorTask | null;
  readonly updatedAt: string;
}

const DELIVERY_LABELS = {
  implemented: msg("Implemented"),
  verified: msg("Verified"),
  merged: msg("Merged"),
  released: msg("Released"),
  installed: msg("Installed"),
  confirmed: msg("Confirmed"),
};

const TASK_STATE_COPY = {
  queued: STATUS_COPY.queued,
  working: STATUS_COPY.working,
  waiting: STATUS_COPY.waiting,
  "needs-you": NEEDS_YOU_LABEL,
  ready: ORCHESTRATOR_WORK_LABELS.ready,
  blocked: ORCHESTRATOR_PROGRESS_LABELS.blocked,
  complete: FINISHED_LABEL,
  stopped: msg("Stopped"),
  archived: msg("Archived"),
  snoozed: msg("Snoozed"),
} as const satisfies Record<ProjectTaskState, unknown>;

export function projectTaskStateLabel(state: ProjectTaskState, m: M) {
  return m(TASK_STATE_COPY[state]);
}

const TASK_REASON_COPY = {
  checks: STATUS_COPY.ci,
  review: STATUS_COPY.review,
  release: msg("Awaiting release"),
  install: msg("Awaiting installation"),
  approval: msg("Waiting for approval"),
  external: msg("Waiting on an external dependency"),
  dependencies: msg("Waiting for dependencies"),
  "dependency-missing": msg("A task it depends on is unavailable"),
  "usage-reset": msg("Waiting for usage reset"),
  provider: msg("Usage limit reached"),
  recovery: msg("Recovery attempts exhausted"),
  failed: STATUS_COPY.failed,
  agents: STATUS_COPY["agent-wait"],
  merge: STATUS_COPY["merge-wait"],
  workflow: STATUS_COPY["ci-approval"],
  "turn-ended": msg("Turn ended"),
  held: msg("Queue paused"),
  "changes-requested": STATUS_COPY["changes-requested"],
  conflicts: STATUS_COPY.conflicts,
  rebase: STATUS_COPY.rebase,
  "checks-failed": STATUS_COPY["checks-failed"],
  question: STATUS_COPY.question,
  guest: STATUS_COPY.guest,
  plan: STATUS_COPY.plan,
  draft: STATUS_COPY.draft,
} as const satisfies Record<NonNullable<ProjectTask["reason"]>, unknown>;

const TASK_CAUSE_COPY = {
  restart: msg("Restart needs confirmation"),
  closed: msg("Closed without merging"),
  cancelled: msg("Cancelled"),
  interrupted: msg("Interrupted"),
  "approval-unknown": STATUS_COPY["approval-unknown"],
} as const;

/** What the task itself reports, or undefined when only its state is known. */
export function projectTaskCauseLabel({ cause, reason, checksUnreported }: ProjectTask, m: M) {
  if (cause && Object.hasOwn(TASK_CAUSE_COPY, cause))
    return m(TASK_CAUSE_COPY[cause as keyof typeof TASK_CAUSE_COPY]);
  return reason && projectTaskReasonLabel(reason, m, checksUnreported);
}

export function projectTaskReasonLabel(
  reason: NonNullable<ProjectTask["reason"]>,
  m: M,
  checksUnreported?: ProjectTask["checksUnreported"],
) {
  return m(checksUnreported ? STATUS_COPY["checks-unreported"] : TASK_REASON_COPY[reason]);
}

export function projectTaskDetails(item: ProjectTask, m: M): readonly string[] {
  const parts: string[] = [];
  const stage =
    item.stageLabel ??
    (item.stage ? taskStageName({ key: item.stage }, m, item.delivery === "merged") : undefined);
  const delivery = item.delivery ? orchestratorEvidenceLabel(item.delivery, m) : undefined;
  const done =
    item.state === "complete" &&
    item.stage === "done" &&
    !item.stageLabel &&
    item.delivery !== "merged";
  if (stage && !done) parts.push(stage);
  if (delivery && delivery !== stage) parts.push(delivery);
  if (item.task) {
    const outcome = orchestratorEvidenceLabel(item.task.outcome, m);
    const goal = item.task.target
      ? m(msg`${{ outcome }} on ${{ target: item.task.target }}`)
      : outcome;
    if (goal !== delivery) parts.push(m(msg`Goal: ${{ goal }}`));
  }
  if (
    (item.reason === "dependencies" || item.reason === "dependency-missing") &&
    item.task?.dependsOn?.length
  ) {
    const wait = item.task.waitFor;
    if (wait === "external" || wait === "approval") parts.push(m(TASK_REASON_COPY[wait]));
  } else if (!(item.reason === "turn-ended" && item.state === "complete")) {
    const cause = projectTaskCauseLabel(item, m);
    if (cause) parts.push(cause);
  }
  if (item.snoozedUntil && item.state === "snoozed") {
    const at = DateTime.toDate(DateTime.makeUnsafe(item.snoozedUntil));
    parts.push(wakeFormat(isToday(at) ? "today" : "dated").format(at));
  }
  return [...new Set(parts)].filter((label) => label !== projectTaskStateLabel(item.state, m));
}

export function orchestratorEvidenceLabel(stage: DeliveryStage, m: M): string {
  return m(DELIVERY_LABELS[stage]);
}

export function orchestratorDeliveryLabel(
  {
    task,
    chat,
  }: { readonly task?: OrchestratorTask | null; readonly chat?: EnvironmentThreadShell },
  m: M,
) {
  if (!task) return null;
  const facts = deliveryFacts(task, chat);
  const outcome = orchestratorEvidenceLabel(task.outcome, m);
  const goal = task.target ? m(msg`${{ outcome }} on ${{ target: task.target }}`) : outcome;
  if (facts.complete) return goal;
  return facts.stage === undefined
    ? m(msg`Goal: ${{ goal }}`)
    : m(msg`${{ stage: orchestratorEvidenceLabel(facts.stage, m) }} · Goal: ${{ goal }}`);
}

export function orchestratorInbox(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
  sourceControlWriters: ReadonlySet<EnvironmentId>,
) {
  return threads
    .filter(
      (chat) =>
        chat.archivedAt === null &&
        chat.deletedAt === null &&
        chat.delegatedFrom === null &&
        isListedThreadLineage(chat.lineage) &&
        !effectiveSnoozed(chat, { now }) &&
        orchestratorHubBucket(
          orchestratorChatStatus(chat),
          sourceControlWriters.has(chat.environmentId),
        ) === "needs-you",
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function needsPullRequestVerification(link: ThreadPullRequestLink) {
  if (link.watch)
    return (
      isActivePullRequestWatch(link) &&
      (!!link.watch.awaitingApproval?.length || hasUnresolvedPullRequestChecks(link))
    );
  return (
    (link.snapshot === null || link.snapshot.state === "open") &&
    hasUnresolvedPullRequestChecks(link)
  );
}

function workState(
  chat: EnvironmentThreadShell,
  task: OrchestratorTask | null,
  owned: boolean,
  canWriteSourceControl: boolean,
): Pick<OrchestratorWorkItem, "section" | "state"> | null {
  const status = orchestratorChatStatus(chat);
  const bucket = orchestratorHubBucket(status, canWriteSourceControl);
  if (bucket === "needs-you") return { section: "inbox", state: "needs-you" };
  if (chat.source.latestRunStopRequested || chat.latestRun?.status === "rolled_back") {
    return { section: "history", state: "blocked" };
  }
  if (status.phase === "settled") {
    const unfinished = task && !deliveryFacts(task, chat).complete;
    const interrupted = ["failed", "interrupted", "cancelled"].includes(chat.source.status);
    return { section: "history", state: unfinished || interrupted ? "blocked" : "complete" };
  }
  if (status.phase === "queued") return { section: "progress", state: "queued" };
  if (isChatRunning(chat)) return { section: "progress", state: "working" };
  if (task && deliveryFacts(task, chat).complete) return { section: "history", state: "complete" };
  if (chat.source.lastErrorClass === "usage_limit" && chat.source.status === "failed")
    return {
      section: "progress",
      state: chat.source.limitRecovery?.autoResume ? "waiting" : "blocked",
    };
  if (task && (task.missingDependency || task.attempts >= ORCHESTRATOR_RECOVERY_LIMIT))
    return { section: "progress", state: "blocked" };
  if (
    status.phase === "ci" ||
    status.phase === "agent-wait" ||
    status.phase === "ci-approval" ||
    task?.waitFor === "external" ||
    task?.waitFor === "approval" ||
    task?.dependsOn?.length
  ) {
    return { section: "progress", state: "waiting" };
  }
  const links = ownThreadPullRequests(chat);
  const unresolved = links.find(needsPullRequestVerification);
  if (unresolved) return { section: "progress", state: unresolved.watch ? "waiting" : "blocked" };
  if (status.phase === "checks-unreported") return { section: "progress", state: "blocked" };
  if (
    status.phase === "review" ||
    status.phase === "approval-unknown" ||
    status.phase === "merge-wait" ||
    task?.waitFor === "review" ||
    task?.waitFor === "release" ||
    task?.waitFor === "install"
  )
    return { section: "ready", state: "waiting" };
  if (
    bucket === "failed" ||
    status.phase === "changes-requested" ||
    status.phase === "conflicts" ||
    status.phase === "rebase"
  )
    return { section: "progress", state: task ? "waiting" : "blocked" };
  if (bucket === "working") return { section: "progress", state: "waiting" };
  if (links.some((pr) => pr.snapshot?.state === "open"))
    return { section: "ready", state: "waiting" };
  if (isOrchestratorThreadId(chat.id)) return null;
  if (task) {
    const { stage } = deliveryFacts(task, chat);
    return {
      section:
        stage === "merged" || stage === "released" || stage === "installed" || stage === "verified"
          ? "ready"
          : "progress",
      state: "waiting",
    };
  }
  if (chat.source.status === "interrupted" || chat.source.status === "cancelled")
    return { section: "history", state: "blocked" };
  if (
    links.some((pr) => pr.snapshot?.state === "merged") ||
    chat.stage === "released" ||
    chat.stage === "done"
  )
    return { section: "history", state: "complete" };
  if (chat.stage && chat.source.status === "completed")
    return { section: chat.stage === "review" ? "ready" : "progress", state: "waiting" };
  if (chat.source.status === "completed") return { section: "history", state: "complete" };
  return owned ? { section: "progress", state: "waiting" } : null;
}

/**
 * An orchestrator answering or waiting for its agents is the conversation, not work it runs. Its
 * own pull request still counts, and so does a project lead's turn in the global view.
 */
function isOrchestratorTurn(chat: EnvironmentThreadShell, hostThreadId: ThreadId): boolean {
  if (!isOrchestratorThreadId(chat.id)) return false;
  const status = orchestratorChatStatus(chat);
  return chat.id === hostThreadId
    ? !("pr" in status) && !ownThreadPullRequests(chat).some(needsPullRequestVerification)
    : status.phase === "agent-wait";
}

/** Reclassify the lead after removing only requests shown at its composer. */
export function standingHostWork(chat: EnvironmentThreadShell, canWriteSourceControl: boolean) {
  const current = workState(chat, null, false, canWriteSourceControl);
  if (
    !current ||
    (current.section !== "inbox" &&
      !ownThreadPullRequests(chat).some(
        (link) => link.snapshot?.state === "open" || needsPullRequestVerification(link),
      ))
  )
    return null;
  return current;
}

/** Global's own tasks. They run in many projects, so `ownerByThreadKey` leaves them with theirs. */
function globalTasks(arrangement: OrchestratorArrangement, environmentId: EnvironmentId) {
  const lead = arrangement.globalByEnvironmentId.get(environmentId);
  return { lead, threadIds: new Set(lead?.agents.map((agent) => agent.threadId)) };
}

export function orchestratorWork(
  host: EnvironmentOrchestrator,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  arrangement: OrchestratorArrangement,
  canWriteSourceControl: boolean,
  underParent?: ReadonlySet<string>,
): ReadonlyArray<OrchestratorWorkItem> {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const global = isGlobalOrchestratorThreadId(host.threadId);
  const tasks = new Map<ThreadId, OrchestratorTask>();
  const { lead: direct, threadIds: directThreadIds } = globalTasks(arrangement, host.environmentId);
  for (const lead of direct ? [...arrangement.orchestrators, direct] : arrangement.orchestrators) {
    if (
      lead.environmentId !== host.environmentId ||
      (!global && lead !== direct && lead.threadId !== host.threadId)
    )
      continue;
    for (const agent of lead.agents) if (agent.task) tasks.set(agent.threadId, agent.task);
  }
  const result: OrchestratorWorkItem[] = [];
  for (const chat of threads) {
    if (
      chat.environmentId !== host.environmentId ||
      chat.deletedAt !== null ||
      chat.archivedAt !== null ||
      !isListedThreadLineage(chat.lineage) ||
      effectiveSnoozed(chat, { now })
    )
      continue;
    const key = threadKey({ environmentId: chat.environmentId, threadId: chat.id });
    if (underParent?.has(key)) continue;
    const owner = arrangement.ownerByThreadKey.get(key);
    const projectId = owner?.projectId ?? chat.projectId;
    if (!global && (host.projectId !== projectId || isGlobalOrchestratorThreadId(chat.id)))
      continue;
    const task = tasks.get(chat.id) ?? null;
    const current = assignmentChat(chat, task);
    const owned = owner !== undefined || directThreadIds.has(chat.id);
    const state = workState(current, task, owned, canWriteSourceControl);
    if (!state || (state.section === "progress" && isOrchestratorTurn(chat, host.threadId)))
      continue;
    result.push({
      chat: current,
      projectId,
      ownerThreadId:
        owner?.threadId ?? (direct && directThreadIds.has(chat.id) ? direct.threadId : chat.id),
      task,
      ...state,
      updatedAt: task && task.updatedAt > chat.updatedAt ? task.updatedAt : chat.updatedAt,
    });
  }
  return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function orchestratorQueue(
  ref: ScopedThreadRef,
  arrangement: OrchestratorArrangement,
  work: readonly OrchestratorWorkItem[],
) {
  const global = isGlobalOrchestratorThreadId(ref.threadId);
  const direct = global && arrangement.globalByEnvironmentId.get(ref.environmentId);
  const owners = direct ? [...arrangement.orchestrators, direct] : arrangement.orchestrators;
  const launches = owners.flatMap((owner) =>
    owner.environmentId === ref.environmentId && (global || owner.threadId === ref.threadId)
      ? (owner.queue ?? []).map((entry) => ({
          entry,
          owner,
          projectId: entry.projectId ?? owner.projectId,
        }))
      : [],
  );
  if (!launches.length) return launches;
  const live = new Set<ThreadId>();
  for (const { chat } of work) {
    if (chat.environmentId === ref.environmentId) live.add(chat.id);
  }
  return launches.filter(({ entry }) => !live.has(entry.threadId));
}

export function launchState(entry: OrchestratorQueuedAgent): "blocked" | "queued" {
  return entry.task?.missingDependency ? "blocked" : "queued";
}

/** The chat without what it delivered for an earlier assignment. */
export function assignmentChat(
  chat: EnvironmentThreadShell,
  task: OrchestratorTask | null | undefined,
) {
  return task?.priorDelivery
    ? {
        ...chat,
        stage: assignmentStage(chat.stage, task),
        pullRequests: taskPullRequests(chat, task),
        linkedPullRequest: null,
        branchPullRequest: null,
      }
    : chat;
}

export interface ProjectWorkCreation extends ScopedThreadRef {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly createdAt: string;
  readonly phase: "unsent" | "sending";
}

/** The receipt and shell stream share a sequence. A filtered tasks page cannot prove deletion. */
export function awaitingFirstRun(
  creation: ProjectWorkCreation,
  environmentId: EnvironmentId | null,
  snapshot: Pick<OrchestrationV2ShellSnapshot, "threads" | "snapshotSequence"> | null,
  sequence: number | undefined,
) {
  if (environmentId === null) return false;
  if (creation.environmentId !== environmentId || !snapshot) return true;
  const shell = snapshot.threads.find((thread) => thread.id === creation.threadId);
  if (!shell) return sequence === undefined || snapshot.snapshotSequence < sequence;
  return (
    shell.projectId === creation.projectId &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    shell.latestRunId === null &&
    shell.status === "idle" &&
    !shell.latestRunStopRequested
  );
}

interface ProjectWorkReceipt {
  readonly row: ProjectTask;
  readonly receivedAt: number | undefined;
}

/** Only rows overlapping this view's live outbox. A filter change is not a retraction. */
export type ProjectWorkReceipts = ReadonlyMap<string, ProjectWorkReceipt>;

/** A route can outlive its list while previewing another chat. */
export function retainProjectWorkReceipts(
  receipts: ProjectWorkReceipts,
  project: ScopedProjectRef | null,
  pending: (ref: ScopedProjectRef & ScopedThreadRef) => boolean,
): ProjectWorkReceipts {
  if (!receipts.size) return receipts;
  if (!project) return new Map();
  const kept = [...receipts].filter(([key, { row }]) => {
    const ref = { ...project, threadId: row.threadId };
    return row.projectId === project.projectId && key === threadKey(ref) && pending(ref);
  });
  return kept.length === receipts.size ? receipts : new Map(kept);
}

export type ProjectWorkRow = ProjectTask & {
  readonly chatOnly?: "idle" | "complete";
  readonly creation?: ProjectWorkCreation["phase"];
};

export function projectWorkStateLabel(row: ProjectWorkRow, m: M) {
  return row.chatOnly ? m(STATUS_COPY[row.chatOnly]) : projectTaskStateLabel(row.state, m);
}

type WorkPosition = Pick<ProjectTask, "updatedAt" | "threadId">;
const later = (row: WorkPosition, cursor: WorkPosition) =>
  row.updatedAt < cursor.updatedAt ||
  (row.updatedAt === cursor.updatedAt && row.threadId > cursor.threadId);

/** The server owns task classification. Child requests roll up on the client, and chats with
 * no recorded work and creations still in the outbox have no server row. Use the server's
 * ordering for the entire page so a local row can also be the next cursor. */
export function projectWorkPage(
  environmentId: EnvironmentId,
  input: ProjectTasksInput,
  page: ProjectTaskPage | null,
  standings: ReadonlyMap<string, ProjectStanding>,
  arrangement: OrchestratorArrangement,
  canWriteSourceControl: boolean,
  creations: readonly ProjectWorkCreation[] = [],
  previous?: ProjectWorkReceipts,
  receivedAt?: number,
  overviewLeads?: readonly EnvironmentOrchestrator[],
) {
  const { projectId, state: filter, group, cursor } = input;
  const included = (state: ProjectTaskState) =>
    (!filter || filter === state) && (!group || group === projectTaskGroup(state));
  const rows = new Map<ThreadId, ProjectWorkRow>();
  for (const task of page?.items ?? []) {
    if (task.projectId !== projectId) continue;
    const current = rows.get(task.threadId);
    if (!current || (current.queuedLaunch && !task.queuedLaunch)) rows.set(task.threadId, task);
  }
  const standing = standings.get(projectStandingKey({ environmentId, projectId }));
  const term = input.query.trim().toLowerCase();
  const accepts = (key: WorkPosition, ...terms: (string | null | undefined)[]) =>
    (!cursor || later(key, cursor)) &&
    (!page?.nextCursor || !later(key, page.nextCursor)) &&
    (!term || terms.some((value) => value?.toLowerCase().includes(term)));
  const assignments = new Map<ThreadId, OrchestratorTask>();
  const direct = globalTasks(arrangement, environmentId);
  const leads = overviewLeads ?? arrangement.orchestrators;
  for (const lead of direct.lead ? [...leads, direct.lead] : leads) {
    if (
      lead.environmentId !== environmentId ||
      (lead !== direct.lead && lead.projectId !== projectId)
    )
      continue;
    for (const agent of lead.agents) if (agent.task) assignments.set(agent.threadId, agent.task);
    if (!page) {
      for (const entry of lead.queue ?? []) {
        if ((entry.projectId ?? lead.projectId) !== projectId) continue;
        const updatedAt =
          entry.task && entry.task.updatedAt > entry.queuedAt
            ? entry.task.updatedAt
            : entry.queuedAt;
        const key = { updatedAt, threadId: entry.threadId };
        const state = launchState(entry);
        if (included(state) && accepts(key, entry.title, lead.title)) {
          const reason = entry.task?.missingDependency
            ? "dependency-missing"
            : entry.task?.waitFor === "approval" || entry.task?.waitFor === "external"
              ? entry.task.waitFor
              : entry.task?.dependsOn?.length
                ? "dependencies"
                : entry.task?.waitFor;
          rows.set(entry.threadId, {
            ...key,
            state,
            ...(reason ? { reason } : {}),
            projectId,
            title: entry.title,
            ownerThreadId: lead.threadId,
            ownerTitle: lead.title,
            queuedLaunch: true,
            ...(entry.task ? { task: entry.task } : {}),
          });
        }
      }
    }
  }
  const sending = new Set<ThreadId>();
  const receipts = new Map<string, ProjectWorkReceipt>();
  for (const creation of creations) {
    if (creation.environmentId !== environmentId || creation.projectId !== projectId) continue;
    const id = creation.threadId;
    const key = threadKey(creation);
    const observed = page && rows.get(id);
    const prior = previous?.get(key);
    const retained = prior?.row.projectId === projectId ? prior : undefined;
    // A remounted filter may replay a cached page. Break server timestamp ties
    // with the query's original response time, never the time of this render.
    const stale =
      observed &&
      retained &&
      (observed.updatedAt < retained.row.updatedAt ||
        (observed.updatedAt === retained.row.updatedAt &&
          retained.receivedAt !== undefined &&
          (receivedAt === undefined || receivedAt < retained.receivedAt)));
    const receipt =
      observed && !stale && (observed !== retained?.row || receivedAt !== retained?.receivedAt)
        ? { row: observed, receivedAt }
        : retained;
    if (receipt) {
      receipts.set(key, receipt);
      const task = receipt.row;
      if (stale) rows.delete(id);
      if (
        (!page || stale) &&
        accepts(task, task.title, task.ownerTitle, task.task?.nextAction, task.task?.target)
      ) {
        rows.set(id, task);
      }
    } else if (creation.phase === "sending") {
      sending.add(id);
    }
  }
  // The write grant can change while an earlier task response is still visible.
  if (!canWriteSourceControl) {
    for (const [id, row] of rows) {
      if (row.reason === "workflow") rows.set(id, { ...row, state: "waiting", reason: "approval" });
    }
  }
  const seen = new Set<ThreadId>();
  const shells = standing ? Object.values(standing.chats).flat() : [];
  if (standing?.leadRequest) shells.push(standing.leadRequest);
  for (const shell of shells) {
    if (shell.environmentId !== environmentId) continue;
    const threadId = shell.id;
    if (shell.linkOrigin && linkOriginIsFenced(shell.linkOrigin)) {
      seen.add(threadId);
      receipts.delete(threadKey({ environmentId, threadId }));
      rows.delete(threadId);
      continue;
    }
    const scopedKey = threadKey({ environmentId, threadId });
    const projectLead = arrangement.ownerByThreadKey.get(scopedKey);
    if ((projectLead?.projectId ?? shell.projectId) !== projectId) continue;
    const owner = projectLead ?? (direct.threadIds.has(threadId) ? direct.lead : undefined);
    seen.add(threadId);
    const receipt = receipts.get(scopedKey)?.row;
    const newerRun =
      receipt &&
      shell.latestRun?.startedAt &&
      shell.latestRun.startedAt > receipt.updatedAt &&
      shell.source.activeRunId === shell.latestRun.runId;
    if (newerRun) rows.delete(threadId);
    const current = rows.get(threadId);
    const childRequest = shell.pendingSubagentRequest != null;
    if (!current && !childRequest && receipt && !newerRun) continue;
    if (current && !current.queuedLaunch) {
      if (childRequest && current.state !== "needs-you") {
        const { reason: _, cause: __, checksUnreported: ___, ...rest } = current;
        if (!included("needs-you")) rows.delete(threadId);
        else rows.set(threadId, { ...rest, state: "needs-you" });
      }
      continue;
    }
    const task = assignments.get(threadId) ?? current?.task;
    const launching =
      sending.has(threadId) &&
      shell.source.status === "idle" &&
      !shell.source.latestRunStopRequested;
    const chat = assignmentChat(launching ? asLaunchingThread(shell) : shell, task);
    const updatedAt = task && task.updatedAt > chat.updatedAt ? task.updatedAt : chat.updatedAt;
    const key = { updatedAt, threadId };
    if (
      !current &&
      !accepts(
        key,
        chat.title,
        chat.branch,
        owner?.title,
        task?.nextAction,
        task?.target,
        task?.outcome,
        ...(term ? (task?.evidence ?? []).map((proof) => proof.detail) : []),
      )
    )
      continue;
    // A launch can become live before the project query receives its invalidation.
    const phase = orchestratorChatStatus(chat).phase;
    const plain =
      (phase === "idle" || phase === "complete") &&
      (chat.source.status === "idle" || chat.source.status === "completed") &&
      !chat.source.latestRunStopRequested &&
      !owner &&
      !task &&
      !chat.stage &&
      !chat.source.goal &&
      !ownThreadPullRequests(chat).length;
    // A missing row on a filtered server page usually means a different state, not missing data.
    if (
      page &&
      !current &&
      !childRequest &&
      !plain &&
      !newerRun &&
      !sending.has(threadId) &&
      (filter || !["preparing", "queued", "starting", "working"].includes(phase))
    )
      continue;
    const live = plain ? null : workState(chat, task ?? null, !!owner, canWriteSourceControl);
    const state = childRequest
      ? "needs-you"
      : phase === "queued"
        ? "queued"
        : plain && phase === "complete"
          ? "complete"
          : live?.section === "history" && live.state === "blocked"
            ? "stopped"
            : live?.section === "ready"
              ? "ready"
              : (live?.state ?? "waiting");
    if (!included(state) || (filter && plain && phase === "idle")) {
      rows.delete(threadId);
      continue;
    }
    rows.set(threadId, {
      ...key,
      state,
      title: chat.title,
      projectId,
      ...(plain && (phase === "idle" || phase === "complete") ? { chatOnly: phase } : {}),
      ownerThreadId: owner?.threadId ?? current?.ownerThreadId ?? threadId,
      ...(owner ? { ownerTitle: owner.title } : {}),
      ...(chat.source.createdBy === "user" ? { userStarted: true } : {}),
      ...(task ? { task } : {}),
      ...(chat.stage ? { stage: chat.stage } : {}),
    });
  }
  for (const creation of creations) {
    const { threadId, title, createdAt: updatedAt, phase } = creation;
    if (
      creation.environmentId !== environmentId ||
      creation.projectId !== projectId ||
      receipts.has(threadKey(creation)) ||
      seen.has(threadId) ||
      !accepts({ threadId, updatedAt }, title)
    )
      continue;
    const current = rows.get(threadId);
    if (current && (!current.creation || current.creation === "sending")) continue;
    rows.set(threadId, {
      threadId,
      title,
      updatedAt,
      projectId,
      ownerThreadId: threadId,
      userStarted: true,
      state: phase === "unsent" ? "queued" : "working",
      creation: phase,
    });
  }
  const all = [...rows.values()].filter(
    (row) =>
      included(row.state) &&
      (!input.finishedSince || (row.finishedAt && row.finishedAt >= input.finishedSince)) &&
      (!input.deliveredSince || (row.deliveredAt && row.deliveredAt >= input.deliveredSince)),
  );
  const acknowledged =
    previous &&
    previous.size === receipts.size &&
    [...receipts].every(([key, receipt]) => previous.get(key) === receipt)
      ? previous
      : receipts;
  const result = overviewLeads
    ? { items: all, nextCursor: page?.nextCursor ?? null }
    : sliceWorkPage(all, page?.nextCursor ?? null);
  return { ...result, acknowledged };
}

/** A live row can move the last server row to the next page. Both clients and the server seek by the same tuple. */
export function sliceWorkPage(rows: ProjectWorkRow[], cursor: ProjectTaskPage["nextCursor"]) {
  const all = rows.sort((a, b) => (later(a, b) ? 1 : later(b, a) ? -1 : 0));
  const items = all.slice(0, 40);
  const tail = items.at(-1);
  return {
    items,
    nextCursor:
      tail && all.length > items.length
        ? { updatedAt: tail.updatedAt, threadId: tail.threadId }
        : cursor,
  };
}

export function matchesOrchestratorWork(
  item: OrchestratorWorkItem,
  query: string,
  { projectTitle, m }: { readonly projectTitle?: string | undefined; readonly m?: M } = {},
) {
  const search = query.trim().toLocaleLowerCase();
  return (
    !search ||
    [
      projectTitle,
      m && orchestratorWorkLabel(item, m),
      m && orchestratorDeliveryLabel(item, m),
      item.chat.title,
      item.chat.branch,
      item.task?.target,
      item.task?.outcome,
      item.task?.nextAction,
      ...(item.task?.evidence ?? []).flatMap(({ stage, detail }) => [stage, detail]),
      ...ownThreadPullRequests(item.chat).flatMap(({ url, snapshot, number }) => [
        url,
        snapshot?.title,
        `#${number}`,
      ]),
    ].some((field) => field?.toLocaleLowerCase().includes(search))
  );
}

export function orchestratorWorkLabel(item: OrchestratorWorkItem, m: M): string {
  const { chat, task, state } = item;
  if (state === "queued") return m(STATUS_COPY.queued);
  if (state === "blocked" && item.section === "history") return m(TASK_STATE_COPY.stopped);
  if (state === "blocked") {
    const reason = orchestratorBlockedReason(item, m);
    const blocked = m(ORCHESTRATOR_PROGRESS_LABELS.blocked);
    return reason === null ? blocked : `${blocked} · ${reason}`;
  }
  if (state === "complete") {
    if (!task && ownThreadPullRequests(chat).some((pr) => pr.snapshot?.state === "merged"))
      return m(DELIVERY_LABELS.merged);
    return m(msg("Complete"));
  }
  const status = orchestratorChatStatus(chat);
  if (
    state === "needs-you" ||
    state === "working" ||
    status.phase === "ci" ||
    status.phase === "agent-wait" ||
    status.phase === "review" ||
    status.phase === "approval-unknown" ||
    status.phase === "merge-wait"
  )
    return orchestratorChatStatusLabel(status, m);
  if (chat.source.lastErrorClass === "usage_limit" && chat.source.limitRecovery?.autoResume) {
    const at = DateTime.toDate(DateTime.makeUnsafe(chat.source.limitRecovery.resetAt));
    const time = wakeFormat(isToday(at) ? "today" : "dated").format(at);
    return m(msg`Usage limit · Resumes after ${{ time }}`);
  }
  if (status.phase === "ci-approval") return m(TASK_REASON_COPY.approval);
  if (task?.waitFor === "external") return m(TASK_REASON_COPY.external);
  if (task?.waitFor === "approval") return m(msg("Waiting for approval"));
  if (task?.waitFor === "review") return m(STATUS_COPY.review);
  if (task?.waitFor === "release") return m(msg("Awaiting release"));
  if (task?.waitFor === "install") return m(msg("Awaiting installation"));
  if (
    status.phase === "conflicts" ||
    status.phase === "changes-requested" ||
    status.phase === "rebase" ||
    status.phase === "checks-failed"
  )
    return orchestratorChatStatusLabel(status, m);
  if (status.phase === "complete" && !task) return m(STATUS_COPY.complete);
  if (item.section === "ready") return m(ORCHESTRATOR_WORK_LABELS.ready);
  return m(STATUS_COPY.waiting);
}

export interface WorkWait {
  readonly environmentId: EnvironmentId;
  readonly waitsOn?: ProjectTask["waitsOn"];
  readonly threadId: ThreadId;
  readonly task: OrchestratorTask | undefined;
}

interface Prerequisite {
  readonly ownerThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly task: OrchestratorTask;
  readonly target: ScopedThreadRef;
  readonly title: string;
  readonly chat: EnvironmentThreadShell | null;
}

export function workDependencyIndex(
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
  arrangement: OrchestratorArrangement,
) {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const present = new Set<ThreadId>();
  const visible = new Map<ThreadId, EnvironmentThreadShell>();
  for (const chat of threads) {
    if (chat.environmentId !== environmentId) continue;
    present.add(chat.id);
    if (
      chat.archivedAt === null &&
      chat.deletedAt === null &&
      !chat.delegatedFrom &&
      !(chat.linkOrigin && linkOriginIsFenced(chat.linkOrigin)) &&
      isListedThreadLineage(chat.lineage) &&
      !effectiveSnoozed(chat, { now })
    ) {
      visible.set(chat.id, chat);
    }
  }
  // A live assignment can precede its shell. Its edges are current, its chat is not a target yet.
  const assignments = new Map<ThreadId, OrchestratorTask | null>();
  const nodes = new Map<ThreadId, Prerequisite>();
  const { lead: direct } = globalTasks(arrangement, environmentId);
  for (const lead of direct ? [...arrangement.orchestrators, direct] : arrangement.orchestrators) {
    if (lead.environmentId !== environmentId) continue;
    const owner = { projectId: lead.projectId, ownerThreadId: lead.threadId };
    for (const { threadId, task } of lead.agents) {
      assignments.set(threadId, task ?? null);
      const chat = visible.get(threadId);
      if (!task || !chat) continue;
      nodes.set(threadId, {
        ...owner,
        ...(lead === direct ? { projectId: chat.projectId } : {}),
        task,
        target: { environmentId, threadId },
        title: chat.title,
        chat,
      });
    }
    for (const entry of lead.queue ?? []) {
      if (assignments.has(entry.threadId)) continue;
      assignments.set(entry.threadId, entry.task ?? null);
      if (!entry.task || present.has(entry.threadId) || !visible.has(lead.threadId)) continue;
      nodes.set(entry.threadId, {
        ...owner,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        task: entry.task,
        title: entry.title,
        chat: null,
        target: { environmentId, threadId: lead.threadId },
      });
    }
  }
  const unavailable = new Set([...present].filter((id) => !visible.has(id)));
  return { environmentId, nodes, assignments, unavailable };
}

type WorkDependencyIndex = ReturnType<typeof workDependencyIndex>;

export function createWorkDependenciesAtom(
  environmentId: EnvironmentId,
  threads: Atom.Atom<readonly EnvironmentThreadShell[]>,
  arrangement: Atom.Atom<OrchestratorArrangement>,
) {
  return Atom.make((get) =>
    workDependencyIndex(environmentId, get(threads), get(arrangement)),
  ).pipe(
    Atom.withEquality<WorkDependencyIndex>((before, after) => {
      if (
        before.unavailable.size !== after.unavailable.size ||
        [...before.unavailable].some((id) => !after.unavailable.has(id)) ||
        before.assignments.size !== after.assignments.size ||
        before.nodes.size !== after.nodes.size
      )
        return false;
      for (const [id, task] of before.assignments) {
        if (after.assignments.get(id) !== task) return false;
      }
      for (const [id, node] of before.nodes) {
        const current = after.nodes.get(id);
        if (
          !current ||
          current.chat !== node.chat ||
          current.title !== node.title ||
          current.ownerThreadId !== node.ownerThreadId ||
          current.projectId !== node.projectId
        )
          return false;
      }
      return true;
    }),
  );
}

function waitingTask(index: WorkDependencyIndex, root: WorkWait) {
  if (root.environmentId !== index.environmentId) return;
  const live = index.assignments.get(root.threadId);
  if (live === null) return;
  return live && (!root.task || live.updatedAt >= root.task.updatedAt) ? live : root.task;
}

export function selectWorkDependencies(index: WorkDependencyIndex, root: WorkWait) {
  return waitingTask(index, root)?.dependsOn?.length ? index : null;
}

export interface WorkBranch {
  readonly launched: boolean;
  readonly id: ThreadId;
  readonly title: string;
  readonly target: ScopedThreadRef | null;
  readonly state: ProjectTaskState;
  readonly status: string;
  readonly toggle: { readonly label: string; readonly path: readonly ThreadId[] } | null;
  readonly children: readonly WorkBranch[];
}

export const WAITING_ON = msg("Waiting on");

export function workBranches(
  index: WorkDependencyIndex,
  root: WorkWait,
  expanded: readonly ThreadId[],
  canWrite: boolean,
  m: M = mSource,
): readonly WorkBranch[] {
  const task = waitingTask(index, root);
  if (!task?.dependsOn?.length) return [];
  const { nodes } = index;

  function pending(plan: OrchestratorTask) {
    return [...new Set(plan.dependsOn)].filter((id) => {
      const node = nodes.get(id);
      return !node?.chat || !deliveryFacts(node.task, node.chat).complete;
    });
  }

  // Only the disclosed path is visited. Shared prerequisites remain visible under each parent.
  function children(
    parent: OrchestratorTask,
    ids: readonly ThreadId[],
    path: readonly ThreadId[],
  ): WorkBranch[] {
    return ids.map((id): WorkBranch => {
      const cycle = id === root.threadId || path.includes(id);
      const direct =
        !path.length && root.task?.updatedAt === parent.updatedAt ? root.waitsOn : undefined;
      const reference = direct?.find((entry) => entry.threadId === id);
      const node = direct && !reference ? undefined : nodes.get(id);
      if (
        !node &&
        reference &&
        !cycle &&
        index.assignments.get(id) !== null &&
        !index.unavailable.has(id) &&
        (!reference.ownerThreadId || !index.unavailable.has(reference.ownerThreadId))
      ) {
        return {
          id,
          title: reference.projectTitle
            ? `${reference.projectTitle} · ${reference.title}`
            : reference.title,
          target: { environmentId: root.environmentId, threadId: reference.ownerThreadId ?? id },
          state: reference.state,
          status: projectTaskStateLabel(reference.state, m),
          launched: !reference.ownerThreadId && parent.launchedDependencies?.includes(id) === true,
          toggle: null,
          children: [],
        };
      }
      if (!node || cycle) {
        return {
          id,
          title: cycle ? m(msg("Circular dependency")) : m(msg("Unavailable prerequisite")),
          state: "blocked",
          status: projectTaskStateLabel("blocked", m),
          target: null,
          launched: false,
          toggle: null,
          children: [],
        };
      }
      const { target, title, task } = node;
      const chat = node.chat && assignmentChat(node.chat, task);
      const classification = chat && workState(chat, task, true, canWrite);
      const state =
        reference?.state ??
        (classification?.section === "history"
          ? "stopped"
          : classification?.section === "ready"
            ? "ready"
            : (classification?.state ?? (task.missingDependency ? "blocked" : "queued")));
      const status =
        !reference && chat && classification
          ? orchestratorWorkLabel(
              {
                ...classification,
                chat,
                task,
                updatedAt: task.updatedAt,
                projectId: node.projectId,
                ownerThreadId: node.ownerThreadId,
              },
              m,
            )
          : projectTaskStateLabel(state, m);
      const next = path.length < 12 && state !== "stopped" ? pending(task) : [];
      const open = expanded[path.length] === id;
      const more = [...path, id];
      return {
        id,
        title: reference?.projectTitle ? `${reference.projectTitle} · ${title}` : title,
        target,
        state,
        status,
        launched: target.threadId === id && parent.launchedDependencies?.includes(id) === true,
        toggle: next.length
          ? {
              label: open
                ? m(msg`Hide prerequisites for ${{ title }}`)
                : m(msg`Show prerequisites for ${{ title }}`),
              path: open ? path : more,
            }
          : null,
        children: open && next.length ? children(task, next, more) : [],
      };
    });
  }
  return children(task, pending(task), []);
}

export function uniqueOrchestratorHistory(
  work: readonly OrchestratorWorkItem[],
  history: readonly OrchestratorHistoryItem[],
) {
  const seen = new Set(work.map(({ chat }) => chat.id));
  return history.filter(({ threadId }) => {
    if (seen.has(threadId)) return false;
    seen.add(threadId);
    return true;
  });
}

/** Why blocked work stopped, or null when the chat only says that it did. */
function orchestratorBlockedReason(item: OrchestratorWorkItem, m: M): string | null {
  const { chat, task } = item;
  if (task?.missingDependency) {
    // A blocked but readable prerequisite is also marked missing by the server.
    return task.dependsOn?.includes(task.missingDependency)
      ? null
      : m(TASK_REASON_COPY["dependency-missing"]);
  }
  const status = orchestratorChatStatus(chat);
  if (STATUS_TONE[status.phase] === "problem") return orchestratorChatStatusLabel(status, m);
  if (task && task.attempts >= ORCHESTRATOR_RECOVERY_LIMIT) {
    return m(
      msg`Not resolved after ${plural({ count: task.attempts }, { one: part`${{ count: task.attempts }} recovery check`, other: part`${{ count: task.attempts }} recovery checks` })}`,
    );
  }
  return chat.latestRun?.status === "interrupted" || chat.latestRun?.status === "cancelled"
    ? m(msg("Run interrupted"))
    : null;
}

/** Counts and filtered groups must classify a chat or an unstarted launch the same way. */
export function orchestratorWorkGroups(
  work: readonly OrchestratorWorkItem[],
  launches: ReturnType<typeof orchestratorQueue> = [],
  filter: ProjectTaskState | "all" = "all",
) {
  const groups: Record<
    "inbox" | "blocked" | "queued" | "working" | "waiting" | "ready",
    OrchestratorWorkItem[]
  > = {
    inbox: [],
    blocked: [],
    queued: [],
    working: [],
    waiting: [],
    ready: [],
  };
  const pending: Record<"queued" | "blocked", ReturnType<typeof orchestratorQueue>> = {
    queued: [],
    blocked: [],
  };
  for (const item of work) {
    if (item.section === "history") continue;
    const state = item.section === "ready" ? "ready" : item.state;
    if (state === "complete" || (filter !== "all" && state !== filter)) continue;
    groups[state === "needs-you" ? "inbox" : state].push(item);
  }
  for (const launch of launches) {
    const state = launchState(launch.entry);
    if (filter !== "all" && state !== filter) continue;
    pending[state].push(launch);
  }
  const startedAt = ({ chat }: OrchestratorWorkItem) => chat.latestRun?.startedAt ?? chat.createdAt;
  groups.working.sort((a, b) => startedAt(b).localeCompare(startedAt(a)));
  const progress = {
    working: groups.working.length,
    waiting: groups.waiting.length,
    blocked: groups.blocked.length + pending.blocked.length,
    queued: groups.queued.length + pending.queued.length,
  };
  return { ...groups, pending, progress };
}

export type OrchestratorWorkGroups = ReturnType<typeof orchestratorWorkGroups>;

/** Finished work whose delivery is on record since `since`, newest first. A settled chat is no proof. */
export function orchestratorRecentDeliveries(
  work: ReadonlyArray<OrchestratorWorkItem>,
  since: number,
): ReadonlyArray<{ readonly item: OrchestratorWorkItem; readonly at: string }> {
  return work
    .flatMap((item) => {
      if (item.section !== "history" || item.state !== "complete") return [];
      const { task, chat } = item;
      const merged = ownThreadPullRequests(chat)
        .flatMap(({ snapshot }) => (snapshot?.state === "merged" ? [snapshot.mergedAt ?? ""] : []))
        .sort()
        .at(-1);
      const at = !task
        ? merged
        : deliveryFacts(task, chat).complete
          ? (task.evidence.find(({ stage }) => stage === task.outcome)?.at ??
            (task.outcome === "merged" ? merged : undefined))
          : undefined;
      return at && Date.parse(at) >= since ? [{ item, at }] : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
