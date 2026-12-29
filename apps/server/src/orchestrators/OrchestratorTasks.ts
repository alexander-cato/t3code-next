import {
  assignmentPullRequestId,
  assignmentStage,
  deliveryFacts,
  pullRequestProgress,
  taskPullRequests,
  taskStagePosition,
} from "@t3tools/shared/taskStages";
import {
  currentPullRequestChecksState,
  hasCurrentWorkflowApproval,
  hasUnknownWorkflowApproval,
  hasUnresolvedPullRequestChecks,
  pullRequestChecksUnreported,
} from "@t3tools/shared/threadPullRequests";
import { hasUnseenBlockedRun } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { isSnoozed } from "../orchestration-v2/ProjectionStore.ts";
import { isAgentBusy, isFenced, type ProjectTaskRow } from "./OrchestratorStore.ts";
import {
  ORCHESTRATOR_RECOVERY_LIMIT,
  type OrchestratorEvidence,
  type OrchestratorTask,
  type OrchestratorTaskPlan,
  type OrchestratorWorkPage,
  type ProjectTask,
  isOrchestratorThreadId,
} from "@t3tools/contracts/orchestrators";
import {
  RESTART_PROMPT_UNCONFIRMED,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { type TaskStage } from "@t3tools/contracts/taskStage";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestKey,
} from "@t3tools/contracts/threadPullRequest";

const deviceStage = (stage: string) => stage === "installed" || stage === "confirmed";

/** Remember a link even if it goes away between an automatic delivery and reassignment. */
export function observeTaskLinks(task: OrchestratorTask, shell: OrchestrationV2ThreadShell) {
  if (!shell.pullRequests?.length) return task;
  const observed = new Set(task.observedLinks);
  for (const link of taskPullRequests(shell, task)) observed.add(assignmentPullRequestId(link));
  return observed.size === (task.observedLinks?.length ?? 0)
    ? task
    : { ...task, observedLinks: [...observed] };
}

export function observeRecoveryChecks(
  task: OrchestratorTask,
  shell: OrchestrationV2ThreadShell,
): OrchestratorTask {
  const links = taskPullRequests(shell, task);
  if (!links.length) return task;
  const previous = task.recoveryChecks;
  let revision = previous?.revision ?? 0;
  const results = new Map(previous?.results.map((result) => [result.url, result]));
  for (const link of links) {
    const { url, snapshot, watch, endedWatch } = link;
    if (snapshot?.state === "merged" || snapshot?.state === "closed") continue;
    // An old report has no failure identity. Until a pass establishes a baseline,
    // the first failure we see may be the one that spent these attempts.
    if (!previous && task.attempts && task.observedLinks?.includes(assignmentPullRequestId(link))) {
      results.set(url, { url, changedAt: snapshot?.syncedAt ?? task.updatedAt, failed: [] });
    }
    if (pullRequestChecksUnreported(link)) continue;
    const evidence = watch ?? endedWatch;
    const cutoff = evidence?.checksInvalidatedAt
      ? Date.parse(evidence.checksInvalidatedAt)
      : -Infinity;
    const readAt = evidence?.checksUpdatedAt;
    const read =
      readAt && Date.parse(readAt) > cutoff && !hasUnresolvedPullRequestChecks(link)
        ? evidence?.lastCompleteChecksState
        : undefined;
    const summary =
      snapshot?.checksState && Date.parse(snapshot.syncedAt) > cutoff ? snapshot : undefined;
    const useWatch =
      read && readAt && (!summary || Date.parse(readAt) >= Date.parse(summary.syncedAt));
    const state = useWatch ? read : summary?.checksState;
    const changedAt = useWatch ? readAt : summary?.syncedAt;
    const prior = results.get(url);
    if (!state || !changedAt || (prior && Date.parse(changedAt) < Date.parse(prior.changedAt)))
      continue;
    if (state === "passing") {
      // A summary has no head SHA. After invalidation only a confirmed read can
      // establish that the previous failure cleared.
      if (hasUnresolvedPullRequestChecks(link)) continue;
      if (prior?.failed !== null) results.set(url, { url, changedAt, failed: null });
      continue;
    }
    if (state !== "failing") continue;
    // A nameless failing summary cannot date the watch's job list. A fresh read
    // carrying the same failures can establish a new head even behind that summary.
    const known = prior?.failed;
    const carried =
      known &&
      known.length > 0 &&
      evidence &&
      prior?.headSha !== evidence.headSha &&
      known.length === new Set(evidence.failedChecks).size &&
      known.every((name) => evidence.failedChecks.includes(name));
    const named =
      read === "failing" &&
      readAt &&
      evidence?.headSha &&
      Date.parse(readAt) > Date.parse(evidence.startedAt) &&
      (!prior || Date.parse(readAt) >= Date.parse(prior.changedAt)) &&
      (!known ||
        !prior?.headSha ||
        prior.headSha === evidence.headSha ||
        ((useWatch || carried) && Date.parse(readAt) > Date.parse(prior.changedAt)));
    const names = named ? (evidence?.failedChecks ?? []) : [];
    const failed = [...new Set([...(known ?? []), ...names])];
    // Carry the same failed jobs to a confirmed new head without spending a revision.
    const moved = named && prior?.headSha !== evidence?.headSha;
    if (known && known.length === failed.length && !moved) continue;
    if (!known || (known.length > 0 && failed.length > known.length)) revision++;
    results.set(url, {
      url,
      changedAt: named && readAt ? readAt : changedAt,
      failed,
      ...(named && evidence?.headSha ? { headSha: evidence.headSha } : {}),
    });
  }
  const recoveryChecks = { revision, results: [...results.values()] };
  return Equal.equals(previous, recoveryChecks) ? task : { ...task, recoveryChecks };
}

export function changeAssignment(
  task: OrchestratorTask | undefined,
  change: { plan: OrchestratorTaskPlan | null } | { evidence: OrchestratorEvidence },
  now: string,
  shell?: OrchestrationV2ThreadShell | null,
  byOwner = false,
): OrchestratorTask | string | null {
  if ("plan" in change) {
    const { plan } = change;
    if (!plan) return null;
    if (deviceStage(plan.outcome) && !plan.target) return "Name the intended device in target.";
    const dependenciesChanged = !Equal.equals(plan.dependsOn ?? [], task?.dependsOn ?? []);
    const sameGoal = task && plan.outcome === task.outcome && plan.target === task.target;
    const sameWork =
      sameGoal && plan.nextAction === task.nextAction && plan.instructions === task.instructions;
    const sameHold = task && task.waitFor === plan.waitFor && !dependenciesChanged;
    if (sameWork && sameHold) return task;
    if (sameWork && !plan.dependsOn?.some((id) => !task.dependsOn?.includes(id))) {
      return {
        ...plan,
        evidence: task.evidence,
        ...(task.observedLinks ? { observedLinks: task.observedLinks } : {}),
        ...(task.priorDelivery ? { priorDelivery: task.priorDelivery } : {}),
        ...(task.missingDependency && plan.dependsOn?.includes(task.missingDependency)
          ? { missingDependency: task.missingDependency }
          : {}),
        attempts: 0,
        updatedAt: now,
      };
    }
    const stage = shell?.stage === "done" || shell?.stage === "released" ? shell.stage : null;
    const links = new Set(task?.priorDelivery?.links);
    for (const id of task?.observedLinks ?? []) links.add(id);
    for (const link of shell?.pullRequests ?? []) links.add(assignmentPullRequestId(link));
    return {
      ...plan,
      evidence: [],
      ...(stage || links.size ? { priorDelivery: { stage, links: [...links] } } : {}),
      // Rewording an unfulfilled next step must not replenish its retry budget.
      attempts: sameGoal && sameHold && !task.evidence.length ? task.attempts : 0,
      updatedAt: now,
    };
  }
  if (!task) return "The project orchestrator must track the requested outcome first.";
  const proof = change.evidence;
  if (task.dependsOn?.length) {
    return "Wait for the prerequisites, then verify the combined result.";
  }
  if (proof.stage === "merged") {
    const current = shell ? taskPullRequests(shell, task) : [];
    if (current.length && !pullRequestProgress(current).merged)
      return "The linked pull requests do not show a completed merge.";
    const eligible = byOwner && shell && !current.length ? taskPullRequests(shell) : current;
    const merged = eligible.find(
      (link) => link.url === proof.detail && link.snapshot?.state === "merged",
    );
    if (!merged)
      return "Link the merged pull request and use its exact URL as evidence.detail. Only the owning project orchestrator can associate an earlier merge with this task.";
  }
  if (deviceStage(proof.stage) && (!task.target || proof.target !== task.target))
    return "Record evidence for the task's intended device.";
  if (
    proof.stage === "confirmed" &&
    !task.evidence.some((entry) => entry.stage === "installed" && entry.target === task.target)
  )
    return "Record the build installed on the intended device before confirming its behavior.";
  if (
    task.evidence.some(
      (entry) =>
        entry.stage === proof.stage &&
        entry.detail === proof.detail &&
        entry.target === proof.target,
    )
  )
    return task;
  const replaces = task.evidence.some((entry) => entry.stage === proof.stage);
  const sequence = ["implemented", "verified", "merged", "released", "installed", "confirmed"];
  const evidence = task.evidence.filter(
    (entry) =>
      entry.stage !== proof.stage &&
      !(replaces && sequence.indexOf(entry.stage) > sequence.indexOf(proof.stage)),
  );
  return {
    ...(shell ? observeTaskLinks(task, shell) : task),
    evidence: [...evidence, { ...proof, at: now }],
    attempts: 0,
    updatedAt: now,
  };
}

type State = OrchestratorWorkPage["items"][number]["state"];

export function taskStatus(
  shell: OrchestrationV2ThreadShell,
  task?: OrchestratorTask,
  canWriteSourceControl = true,
): {
  readonly state: State;
  readonly nextAction: string;
  readonly reason?: NonNullable<ProjectTask["reason"]>;
  readonly cause?: string;
  readonly recover?: boolean;
  readonly pullRequest?: ThreadPullRequestLink;
  readonly checksUnreported?: true;
} {
  const action = task?.nextAction;
  if (shell.archivedAt)
    return { state: "archived", nextAction: "Archived. Check evidence for delivery." };
  if (shell.latestRunStopRequested || shell.status === "rolled_back")
    return { state: "stopped", nextAction: "Wait for the user to restart." };
  const facts = task ? deliveryFacts(task, shell) : undefined;
  if (shell.settledOverride === "settled") {
    if (
      (task && !facts?.complete) ||
      shell.status === "interrupted" ||
      shell.status === "cancelled" ||
      shell.status === "failed"
    )
      return { state: "stopped", nextAction: "Settled without confirmation. Wait for the user." };
    return { state: "complete", nextAction: "Settled. Check evidence for delivery." };
  }
  const request = shell.pendingRuntimeRequest;
  if (
    shell.pendingDecisionCount ||
    request?.kind === "user_input" ||
    shell.pendingBackgroundTasks?.some((work) => work.needsUserAction)
  )
    return {
      state: "needs-you",
      reason: "question",
      nextAction: "Resolve the open request in this chat.",
    };
  if (request && request.kind !== "auth_refresh" && request.kind !== "dynamic_tool_call")
    return {
      state: "needs-you",
      reason: "approval",
      nextAction: "Review the pending request in this chat.",
    };
  if (shell.pendingGuestMessageCount)
    return { state: "needs-you", reason: "guest", nextAction: "Review the guest message." };
  if (shell.interactionMode === "plan" && shell.hasActionableProposedPlan)
    return { state: "needs-you", reason: "plan", nextAction: "Review the proposed plan." };
  if (shell.status === "queued" && shell.activeRunId === null && !shell.activityRunStatus)
    return { state: "queued", nextAction: action ?? "Wait for the queued message." };
  if (shell.blockedOnThreadWait)
    return { state: "waiting", reason: "agents", nextAction: "Wait for the other chat." };
  if ((shell.activityRunStatus ?? shell.status) === "waiting" || request)
    return { state: "waiting", nextAction: action ?? "Wait for the active turn." };
  if (shell.activeRunId === null && hasUnseenBlockedRun(shell))
    return {
      state: "needs-you",
      nextAction: "Open the chat to review the blocked action.",
    };
  if (isAgentBusy(shell))
    return { state: "working", nextAction: action ?? "Wait for the active turn." };
  if (facts?.complete)
    return { state: "complete", nextAction: "Check the evidence and integration." };
  if (shell.status === "failed" && shell.lastErrorCode === RESTART_PROMPT_UNCONFIRMED)
    return {
      state: "blocked",
      cause: "restart",
      nextAction: "Check the last run and authorization.",
    };
  if (shell.status === "failed" && shell.lastErrorClass === "usage_limit")
    return shell.limitRecovery?.autoResume
      ? {
          state: "waiting",
          reason: "usage-reset",
          nextAction: `Provider reset at ${shell.limitRecovery.resetAt}.`,
        }
      : {
          state: "blocked",
          reason: "provider",
          nextAction: "Check the provider's recovery settings.",
        };
  if (task?.missingDependency)
    return {
      state: "blocked",
      reason: "dependency-missing",
      nextAction: `Check the unavailable prerequisite ${task.missingDependency} before resuming.`,
    };
  if (task?.dependsOn?.length)
    return {
      state: "waiting",
      reason: "dependencies",
      nextAction: `Waiting for ${task.dependsOn.join(", ")}. ${task.nextAction}`,
    };
  if (task?.waitFor && task.waitFor !== "review")
    return {
      state: task.waitFor === "release" || task.waitFor === "install" ? "ready" : "waiting",
      reason: task.waitFor,
      nextAction: task.nextAction,
    };
  const links = taskPullRequests(shell, task);
  const open = links.filter((link) => link.snapshot === null || link.snapshot.state === "open");
  const holds = open.filter((pr) => pr.watch?.awaitingApproval?.length);
  if (holds.length) {
    const actionable =
      canWriteSourceControl &&
      holds.find(
        ({ watch }) => watch?.viewerCanApproveWorkflows && hasCurrentWorkflowApproval(watch),
      );
    return actionable
      ? {
          state: "needs-you",
          reason: "workflow",
          pullRequest: actionable,
          nextAction: "Approve the pending workflow.",
        }
      : {
          state: "waiting",
          reason: "approval",
          pullRequest: holds[0]!,
          nextAction: "Waiting for workflow approval.",
        };
  }
  const checking = open.find(
    (link) =>
      ((link.watch?.checksPending || link.watch?.awaitingBaseline) &&
        !hasUnknownWorkflowApproval(link.watch)) ||
      link.watch?.checksAwaitedSince ||
      currentPullRequestChecksState(link) === "pending",
  );
  if (checking)
    return {
      state: "waiting",
      reason: "checks",
      pullRequest: checking,
      nextAction: "Waiting for checks.",
    };
  const conflict = open.find(
    ({ watch, snapshot }) => watch?.conflicting || snapshot?.mergeability === "conflicting",
  );
  const rebase = open.find(
    ({ watch, snapshot }) => watch?.rebaseRequired || snapshot?.rebaseRequired,
  );
  const failed = open.find(
    (link) =>
      !pullRequestChecksUnreported(link) &&
      (link.watch?.failedChecks.length || currentPullRequestChecksState(link) === "failing"),
  );
  const changes = open.find(({ snapshot }) => snapshot?.reviewDecision === "changes-requested");
  const problem = conflict
    ? ({ reason: "conflicts", pullRequest: conflict } as const)
    : rebase
      ? ({ reason: "rebase", pullRequest: rebase } as const)
      : failed
        ? ({ reason: "checks-failed", pullRequest: failed } as const)
        : changes
          ? ({ reason: "changes-requested", pullRequest: changes } as const)
          : null;
  // Neither an old pass nor a missing CI result resolves a hold. After Stop,
  // verification requires an explicit rewatch.
  if (!problem) {
    const unresolved = open.find(hasUnresolvedPullRequestChecks);
    if (unresolved)
      return {
        state: unresolved.watch ? "waiting" : "blocked",
        pullRequest: unresolved,
        reason: "checks",
        nextAction: unresolved.watch
          ? "Waiting for checks."
          : "Use Watch for changes on the linked pull request to verify checks before merging.",
      };
    // Asking again cannot bring the checks back, so this never spends a recovery attempt.
    const unreported = open.find(pullRequestChecksUnreported);
    if (unreported)
      return {
        state: "blocked",
        pullRequest: unreported,
        reason: "checks",
        checksUnreported: true,
        nextAction:
          "Checks are no longer reported on the linked pull request. Confirm them on the host before merging.",
      };
  }
  const review = open.find((pr) => pr.snapshot?.reviewDecision === "review-required");
  if (!problem && review)
    return {
      state: "ready",
      reason: "review",
      pullRequest: review,
      nextAction: "Waiting for review.",
    };
  const green =
    open.length > 0 &&
    !problem &&
    open.every(
      (link) =>
        link.snapshot?.mergeability === "mergeable" &&
        !link.snapshot.isDraft &&
        currentPullRequestChecksState(link) === "passing",
    );
  const unknownApproval = green
    ? open.find((pr) => hasUnknownWorkflowApproval(pr.watch ?? pr.endedWatch))
    : undefined;
  const approval = unknownApproval && { cause: "approval-unknown", pullRequest: unknownApproval };
  if (task?.waitFor === "review" && !green && !problem && !facts?.merged)
    return { state: "ready", reason: "review", nextAction: task.nextAction };
  if (task && task.attempts >= ORCHESTRATOR_RECOVERY_LIMIT)
    return { state: "blocked", reason: "recovery", nextAction: task.nextAction };
  if (problem)
    return {
      state: task ? "waiting" : "blocked",
      ...problem,
      nextAction: action ?? "Check the pull request.",
      recover: !!task && !open.some((pr) => pr.watch),
    };
  if (task) {
    if (green)
      return {
        state: "ready",
        reason: "merge",
        ...approval,
        nextAction: `Check current head, policy, review and authorization before merging. ${
          approval ? "Whether workflows await approval is unknown, so check that too. " : ""
        }${task.nextAction}`,
        recover: true,
      };
    const watched = open.find((pr) => pr.watch);
    if (watched)
      return {
        pullRequest: watched,
        state: "waiting",
        reason: "checks",
        nextAction: "Waiting for the pull request watch.",
      };
    return {
      state:
        facts?.merged ||
        facts?.stage === "verified" ||
        facts?.stage === "released" ||
        facts?.stage === "installed"
          ? "ready"
          : "waiting",
      nextAction: task.nextAction,
      recover: true,
    };
  }
  if (open.length) {
    const draft = open.find(({ snapshot }) => snapshot?.isDraft);
    return {
      state: "ready",
      reason: green ? "merge" : draft ? "draft" : "review",
      ...(draft && !green ? { pullRequest: draft } : {}),
      ...approval,
      nextAction: "Check the pull request.",
    };
  }
  if (shell.status === "failed")
    return {
      state: "blocked",
      reason: "failed",
      nextAction: "Check the last run and authorization.",
    };
  if (shell.status === "interrupted" || shell.status === "cancelled")
    return { state: "stopped", nextAction: "Check the last run and authorization." };
  if (
    shell.stage === "done" ||
    shell.stage === "released" ||
    links.some(({ snapshot }) => snapshot?.state === "merged")
  )
    return { state: "complete", nextAction: "Check recorded delivery." };
  if (shell.stage && shell.status === "completed")
    return {
      state: shell.stage === "review" ? "ready" : "waiting",
      reason: "turn-ended",
      nextAction: "Check the last reported stage.",
    };
  return shell.status === "completed"
    ? {
        state: "complete",
        reason: "turn-ended",
        nextAction: "Turn ended. Check the requested outcome.",
      }
    : { state: "idle", nextAction: "No active turn." };
}

// Keep one-time instructions within the assignment and its owner.
export function publicTask({
  instructions: _,
  observedLinks: __,
  recoveryChecks: ___,
  ...task
}: OrchestratorTask) {
  return task;
}

/** A dedicated review can only follow the assignment that created the matching PR. */
export function ownsReviewTarget(
  shell: OrchestrationV2ThreadShell,
  task: OrchestratorTask,
  key: ThreadPullRequestKey,
) {
  return taskPullRequests(shell, task).some(
    (pr) =>
      pr.source === "created" &&
      pr.host === key.host &&
      pr.repository === key.repository &&
      pr.number === key.number &&
      (!pr.snapshot || pr.snapshot.state === "open"),
  );
}

function taskPullRequest(
  links: readonly ThreadPullRequestLink[],
  cause: ThreadPullRequestLink | undefined,
) {
  if (cause) return cause;
  const live = links.filter((link) => !link.snapshot || link.snapshot.state === "open");
  if (live.length) return live.length === 1 ? live[0] : undefined;
  const merged = links.filter((link) => link.snapshot?.state === "merged");
  if (merged.length) return merged.length === 1 ? merged[0] : undefined;
  return links.length === 1 ? links[0] : undefined;
}

export function latestDelivery(
  task: OrchestratorTask | undefined,
  links: readonly ThreadPullRequestLink[],
) {
  const dates = (task?.evidence ?? [])
    .filter(({ stage }) => stage === "released" || stage === "installed" || stage === "confirmed")
    .map(({ at }) => at);
  if (pullRequestProgress(links).merged) {
    for (const { snapshot } of links) {
      if (
        snapshot?.state === "merged" &&
        snapshot.mergedAt &&
        Number.isFinite(Date.parse(snapshot.mergedAt))
      )
        dates.push(DateTime.formatIso(DateTime.makeUnsafe(snapshot.mergedAt)));
    }
  }
  return dates.sort().at(-1);
}

export function projectTask(
  row: ProjectTaskRow,
  shell: OrchestrationV2ThreadShell | undefined,
  stages: ReadonlyArray<TaskStage>,
  now: number,
  canWriteSourceControl: boolean,
): ProjectTask | null {
  const base = {
    threadId: row.threadId,
    projectId: row.projectId,
    title: row.title,
    updatedAt: row.updatedAt,
    ownerThreadId: row.ownerThreadId ?? row.threadId,
    ...(row.ownerTitle ? { ownerTitle: row.ownerTitle } : {}),
    ...(row.task ? { task: publicTask(row.task) } : {}),
    ...(row.agents.length ? { agents: row.agents } : {}),
  };
  if (row.queuedLaunch) {
    if (row.task?.missingDependency)
      return { ...base, queuedLaunch: true, state: "blocked", reason: "dependency-missing" };
    const hold = row.task?.waitFor;
    const reason =
      hold === "approval" || hold === "external"
        ? hold
        : row.task?.dependsOn?.length
          ? "dependencies"
          : hold;
    return { ...base, queuedLaunch: true, state: "queued", ...(reason ? { reason } : {}) };
  }
  if (!shell || shell.deletedAt !== null || isFenced(shell)) return null;
  const status = taskStatus(shell, row.task, canWriteSourceControl);
  const links = taskPullRequests(shell, row.task);
  const evidence = row.task ? deliveryFacts(row.task, shell) : undefined;
  const snoozed = isSnoozed(shell, now);
  const assigned = row.ownerThreadId !== null || row.task !== undefined;
  // A lead's own requests and PRs count, but the conversation coordinating its workers does not.
  if (isOrchestratorThreadId(shell.id) && status.state !== "needs-you" && !links.length)
    return null;
  if (
    !assigned &&
    !row.queuedRun &&
    !shell.stage &&
    !links.length &&
    !shell.goal &&
    !row.hasWork &&
    (status.state === "idle" || status.state === "complete" || status.state === "archived")
  )
    return null;
  const initialState = shell.archivedAt
    ? "archived"
    : snoozed
      ? "snoozed"
      : row.queuedRun &&
          !shell.activeRunId &&
          !shell.activityRunStatus &&
          !shell.latestRunStopRequested &&
          status.state !== "needs-you"
        ? "queued"
        : status.state === "idle"
          ? "waiting"
          : status.state;
  const closed = links.length > 0 && links.every(({ snapshot }) => snapshot?.state === "closed");
  const problem =
    status.reason === "checks-failed" ||
    status.reason === "changes-requested" ||
    status.reason === "conflicts" ||
    status.reason === "rebase";
  const interrupted = shell.status === "interrupted" || shell.status === "cancelled";
  const state =
    shell.settledOverride === "active" &&
    (initialState === "complete" || initialState === "stopped")
      ? "waiting"
      : initialState === "complete" && closed && !evidence?.complete
        ? "stopped"
        : initialState === "waiting" && problem
          ? "blocked"
          : initialState === "waiting" && !status.reason && interrupted
            ? "stopped"
            : initialState === "waiting" && !status.reason && shell.status === "failed"
              ? "blocked"
              : initialState;
  const reported = assignmentStage(shell.stage, row.task);
  const position = taskStagePosition(
    {
      stage: reported,
      pullRequests: links,
      settled: false,
      started: shell.latestRunStartedAt != null || shell.activeProviderThreadId !== null,
    },
    stages,
  );
  const stage = links.length || reported ? position?.stage : undefined;
  const delivery = evidence?.stage ?? (position?.merged ? "merged" : undefined);
  const link = taskPullRequest(links, status.pullRequest);
  const watch = link?.watch;
  const total = watch?.totalCheckCount;
  const pending = watch?.pendingCheckCount;
  const deliveredAt = latestDelivery(row.task, links);
  const stageStartedAt =
    stage?.key === shell.stage && stage?.key === reported ? row.stageStartedAt : null;
  const cause =
    state !== "stopped"
      ? state === status.state
        ? status.cause
        : undefined
      : interrupted
        ? shell.status
        : closed && shell.status !== "failed"
          ? "closed"
          : undefined;
  // Archiving finishes open work, but keeps the date of work that had already finished.
  const finishedAt = shell.archivedAt
    ? (projectTask(
        row,
        { ...shell, archivedAt: null },
        stages,
        DateTime.toEpochMillis(shell.archivedAt),
        canWriteSourceControl,
      )?.finishedAt ?? DateTime.formatIso(shell.archivedAt))
    : state === "complete" || state === "stopped"
      ? shell.settledAt
        ? DateTime.formatIso(shell.settledAt)
        : (deliveredAt ??
          row.task?.evidence.find((entry) => entry.stage === row.task?.outcome)?.at ??
          (reported === "done" || reported === "released" ? stageStartedAt : null) ??
          (shell.latestRunCompletedAt ? DateTime.formatIso(shell.latestRunCompletedAt) : undefined))
      : undefined;
  return {
    ...base,
    state,
    ...(state === "working" && stageStartedAt ? { since: stageStartedAt } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(link
      ? {
          pullRequest: {
            host: link.host,
            repository: link.repository,
            url: link.url,
            number: link.number,
            ...(total &&
            pending &&
            pending <= total &&
            watch.checksPending &&
            !watch.readIssue &&
            !watch.awaitingBaseline &&
            !hasUnresolvedPullRequestChecks(link)
              ? { checksDone: total - pending, checksTotal: total }
              : {}),
          },
        }
      : {}),
    ...(status.reason === "usage-reset" && shell.limitRecovery
      ? { resetAt: shell.limitRecovery.resetAt }
      : {}),
    ...(shell.createdBy === "user" ? { userStarted: true } : {}),
    ...(stage ? { stage: stage.key, ...(stage.label ? { stageLabel: stage.label } : {}) } : {}),
    ...(delivery ? { delivery } : {}),
    ...(state === "queued" && row.held
      ? { reason: "held" }
      : (state === "stopped" || (state === "blocked" && !status.reason)) &&
          shell.status === "failed"
        ? { reason: "failed" }
        : status.reason && (state === status.state || (state === "blocked" && problem))
          ? {
              reason: status.reason,
              ...(status.checksUnreported ? { checksUnreported: true } : {}),
            }
          : {}),
    ...(cause ? { cause } : {}),
    ...(state === "snoozed" && shell.snoozedUntil
      ? { snoozedUntil: DateTime.formatIso(shell.snoozedUntil) }
      : {}),
    ...(state === "archived" ? { archived: true } : {}),
  };
}
