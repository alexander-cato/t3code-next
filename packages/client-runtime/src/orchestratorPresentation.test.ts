import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestratorTask,
  OrchestratorList,
  ProjectTaskPage,
} from "@t3tools/contracts/orchestrators";

import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import {
  arrangeOrchestrators,
  createOrchestratorRequestRowsAtom,
  isChatRunning,
  nestedThreadKeysIn,
  orchestratorAgentState,
  orchestratorCatchUpLabel,
  orchestratorChatStatus,
  orchestratorChatStatusDetail,
  orchestratorChatStatusLabel,
  orchestratorHubChats,
  orchestratorNeedsYouCount,
  orchestratorNeedsYouRequestCount,
  orchestratorProjectActivityLabel,
  orchestratorProjectActivityPreview,
  orchestratorsFromThreads,
  createWorkDependenciesAtom,
  selectWorkDependencies,
  orchestratorWorkLabel,
  workBranches,
  workDependencyIndex,
  orchestratorWork,
  orchestratorWorkGroups,
  orchestratorInbox,
  matchesOrchestratorWork,
  ownThreadPullRequests,
  type ProjectWorkReceipts,
  type ProjectStanding,
  type ProjectWait,
  projectRowStatus,
  projectShelf,
  projectTaskDetails,
  projectWorkPage,
  retainProjectWorkReceipts,
  awaitingFirstRun,
  orchestratorQueue,
  EMPTY_ORCHESTRATOR_ARRANGEMENT,
  projectTaskStateLabel,
  orchestratorRecentDeliveries,
  projectWaitingExactLabel,
  projectWaitingLabel,
  taskChipStage,
  taskChipStageColor,
  taskChipStageLabel,
  projectStandingKey,
  projectStandings,
} from "./orchestratorPresentation.ts";
import { threadKey } from "./state/entities.ts";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type ThreadStructureVisibleTurnItem,
} from "./state/models.ts";
import { v2MessageRow, v2Now, v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import { selectEnvironmentQueryData, selectEnvironmentQueryTimestamp } from "./state/runtime.ts";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");
const agent = (id: string, settled: boolean) => ({
  threadId: ThreadId.make(id),
  projectId,
  title: id,
  addedBy: "orchestrator" as const,
  settled,
});
const key = (id: string) => threadKey({ environmentId, threadId: ThreadId.make(id) });

it("nests orchestrators and agents in play, and leaves settled agents in the thread list", () => {
  const list: OrchestratorList = {
    orchestrators: [
      {
        threadId: ThreadId.make("orchestrator:a"),
        projectId,
        title: "Checkout",
        createdAt: "2026-12-08T00:00:00.000Z",
        agents: [
          agent("open", false),
          { ...agent("attached", false), addedBy: "user" },
          agent("done", true),
        ],
        olderAgentCount: 0,
        contextUpdatedAt: null,
      },
    ],
  };
  const arranged = arrangeOrchestrators([[environmentId, list]]);
  expect([...arranged.nestedThreadKeys]).toEqual([
    key("orchestrator:a"),
    key("open"),
    key("attached"),
  ]);
  expect(arranged.ownerByThreadKey.get(key("done"))?.title).toBe("Checkout");
  expect(arranged.ownerByThreadKey.get(key("attached"))?.title).toBe("Checkout");
  expect([...arranged.ownedThreadTitleByKey]).toEqual([
    [key("open"), "Checkout"],
    [key("done"), "Checkout"],
  ]);
  // Filtered to another project, where the orchestrator has no row to list its agent under.
  expect([...nestedThreadKeysIn(arranged, new Set(["env:elsewhere"]))]).toEqual([
    key("orchestrator:a"),
  ]);
});

it("finds each project's newest orchestrator among cached threads until the server lists them", () => {
  const thread = (id: string, createdAt: string, archivedAt: string | null = null) =>
    ({
      id: ThreadId.make(id),
      environmentId,
      projectId,
      createdAt,
      archivedAt,
      deletedAt: null,
    }) as EnvironmentThreadShell;
  const { orchestrators } = orchestratorsFromThreads(
    [
      thread("orchestrator:old", "2026-12-01"),
      thread("orchestrator:new", "2026-12-02"),
      thread("orchestrator:archived", "2026-12-03", "2026-12-04"),
      thread("chat", "2026-12-05"),
    ],
    environmentId,
  );
  expect(orchestrators.map(({ threadId }) => threadId)).toEqual(["orchestrator:new"]);
});

it("falls back to the listed state for a chat the client has not loaded", () => {
  expect(orchestratorAgentState(agent("done", true), undefined)).toBe("settled");
  expect(orchestratorAgentState(agent("open", false), undefined)).toBe("idle");
});

it("counts recently merged pull requests once and includes settled work in the catch-up", () => {
  const at = "2026-12-08T14:30:00.000Z";
  const host = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("orchestrator:release"),
    projectId,
  });
  const merged = {
    host: "github.com",
    repository: "acme/app",
    number: 12,
    url: "https://github.com/acme/app/pull/12",
    source: "agent",
    linkedAt: at,
    stack: null,
    snapshot: {
      state: "merged",
      title: "Release",
      headBranch: "release",
      baseBranch: "main",
      isDraft: false,
      updatedAt: at,
      syncedAt: at,
      mergedAt: at,
    },
  } as const satisfies ThreadPullRequestLink;
  const worker = {
    ...host,
    id: ThreadId.make("worker"),
    settledOverride: "settled" as const,
    pullRequests: [merged],
  };
  const threads = [{ ...host, pullRequests: [merged] }, worker];
  expect(
    orchestratorCatchUpLabel(host, threads, new Map(), "2026-12-08T14:00:00.000Z", mSource),
  ).toBe("Since you last read: 1 merged");
  expect(orchestratorCatchUpLabel(host, threads, new Map(), at, mSource)).toBeNull();
});

it("keeps review and running CI out of the Hub's user attention list", () => {
  const at = "2026-12-08T14:30:00.000Z";
  const pullRequest = {
    host: "github.com",
    repository: "acme/app",
    number: 12,
    url: "https://github.com/acme/app/pull/12",
    source: "agent",
    linkedAt: at,
    stack: null,
    snapshot: {
      state: "open",
      title: "Release",
      headBranch: "release",
      baseBranch: "main",
      isDraft: false,
      updatedAt: at,
      syncedAt: at,
      reviewDecision: "review-required",
    },
  } as const satisfies ThreadPullRequestLink;
  const watch = {
    startedAt: at,
    headSha: "abcdef",
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: at,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
    checksPending: true,
    pendingCheckCount: 2,
  } as const satisfies ThreadPullRequestLink["watch"];
  const chat = (name: string, patch: Partial<EnvironmentThreadShell> = {}) => ({
    ...presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(name),
      latestRunId: RunId.make(name),
      status: "completed",
      branch: "release",
    }),
    ...patch,
  });
  const ci = chat("ci", { pullRequests: [{ ...pullRequest, watch }] });
  const review = chat("review", { pullRequests: [pullRequest] });
  const running = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("working"),
    latestRunId: RunId.make("working"),
    status: "running",
  });
  const host = chat("orchestrator:release", {
    hasPendingUserInput: true,
    pendingUserInputAt: at,
    pendingBackgroundTasks: [
      {
        kind: "monitor",
        taskId: "auth",
        needsUserAction: true,
        description: "Sign in to the release registry.",
      },
    ],
  });
  const approval = chat("ci-approval", {
    pullRequests: [
      {
        ...pullRequest,
        number: 11,
        url: "https://github.com/acme/app/pull/11",
        watch: { ...watch, awaitingApproval: ["External deploy"] },
      },
      {
        ...pullRequest,
        watch: { ...watch, awaitingApproval: ["Release deploy"], viewerCanApproveWorkflows: true },
      },
    ],
  });
  const green = chat("orchestrator:release", {
    pullRequests: [
      {
        ...pullRequest,
        snapshot: {
          ...pullRequest.snapshot,
          reviewDecision: null,
          checksState: "passing",
          mergeability: "mergeable",
        },
      },
    ],
  });
  const offlineLead = (lead: EnvironmentThreadShell, canWrite: boolean) =>
    projectWorkPage(
      environmentId,
      { projectId: lead.projectId, query: "" },
      null,
      projectStandings([lead], new Map()),
      EMPTY_ORCHESTRATOR_ARRANGEMENT,
      canWrite,
    ).items;
  expect(offlineLead(green, false)).toMatchObject([{ threadId: green.id, state: "ready" }]);
  expect(offlineLead({ ...green, branch: "unrelated" }, true)).toEqual([]);
  const workflow = { ...approval, id: green.id };
  expect(offlineLead(workflow, false)).toMatchObject([{ state: "waiting" }]);
  expect(offlineLead(workflow, true)).toMatchObject([{ state: "needs-you" }]);
  const cached = {
    threadId: green.id,
    projectId: green.projectId,
    ownerThreadId: green.id,
    title: green.title,
    updatedAt: green.updatedAt,
    state: "needs-you" as const,
    reason: "workflow" as const,
  };
  expect(
    projectWorkPage(
      environmentId,
      { projectId: green.projectId, query: "" },
      { items: [cached], nextCursor: null },
      new Map(),
      EMPTY_ORCHESTRATOR_ARRANGEMENT,
      false,
    ).items,
  ).toMatchObject([{ state: "waiting", reason: "approval" }]);
  const standing = {
    chats: { "needs-you": [], working: [], idle: [ci, review, approval], failed: [] },
    lastActiveAt: null,
    recentlyUsed: false,
  };
  const { working, "needs-you": attention } = orchestratorHubChats(standing, host, false);
  expect(working).toEqual([ci, review, approval]);
  expect(attention).toEqual([host]);
  expect(orchestratorHubChats(standing, host, true)["needs-you"]).toEqual([host, approval]);
  expect(
    orchestratorHubChats(
      standing,
      { ...host, snoozedAt: at, snoozedUntil: "2099-01-01T00:00:00.000Z" },
      true,
    )["needs-you"],
  ).toEqual([approval]);
  expect(orchestratorChatStatusLabel(orchestratorChatStatus(ci), mSource)).toBe(
    "CI · 2 checks pending",
  );
  const { owner, node, task, root } = waitFixture();
  const supervisor = { ...owner, agents: [node(ci.id, task()), node(approval.id, task())] };
  const dependencies = workDependencyIndex(
    environmentId,
    [ci, approval],
    arrangeOrchestrators([[environmentId, { orchestrators: [supervisor] }]]),
  );
  const wait = root("release", ci.id, approval.id);
  expect(workBranches(dependencies, wait, [], false, mSource)).toMatchObject([
    { state: "waiting", status: "CI · 2 checks pending" },
    { state: "waiting", status: "Waiting for approval" },
  ]);
  expect(workBranches(dependencies, wait, [], true, mSource)[1]).toMatchObject({
    state: "needs-you",
    status: "CI approval needed",
  });
  const verifyGate = (
    links: readonly ThreadPullRequestLink[],
    canWrite: boolean,
    expected: "blocked" | "waiting" | "ready" | "needs-you",
  ) => {
    const gate = chat("gate", { projectId, pullRequests: links });
    const source = root("release", gate.id);
    const lead = { ...owner, agents: [node(gate.id, task()), node("release", source.task)] };
    const all = arrangeOrchestrators([[environmentId, { orchestrators: [lead] }]]);
    const standalone = orchestratorWork(lead, [gate], all, canWrite);
    const branch = workBranches(
      workDependencyIndex(environmentId, [gate], all),
      source,
      [],
      canWrite,
      mSource,
    );
    const offline = projectWorkPage(
      environmentId,
      { projectId, query: "" },
      null,
      projectStandings([gate], all.ownerByThreadKey),
      all,
      canWrite,
    );
    expect(standalone).toMatchObject([
      {
        section: expected === "ready" ? "ready" : expected === "needs-you" ? "inbox" : "progress",
        state: expected === "ready" ? "waiting" : expected,
      },
    ]);
    expect(offline.items).toMatchObject([{ threadId: gate.id, state: expected }]);
    expect(branch).toMatchObject([
      {
        state: expected,
        status: orchestratorWorkLabel(standalone[0]!, mSource),
        target: { environmentId, threadId: gate.id },
      },
    ]);
  };
  const passing = green.pullRequests[0]!;
  const cutoff = { ...watch, checksPending: false, checksInvalidatedAt: at };
  const stoppedGate = {
    ...passing,
    snapshot: { ...passing.snapshot!, syncedAt: "2026-12-08T14:30:30.000Z" },
    endedWatch: cutoff,
  };
  const noSnapshot = {
    ...stoppedGate,
    source: "created",
    number: 13,
    url: "https://github.com/acme/app/pull/13",
    snapshot: null,
  } as const;
  for (const canWrite of [false, true]) {
    verifyGate([passing], canWrite, "ready");
    verifyGate([stoppedGate], canWrite, "blocked");
    verifyGate([noSnapshot], canWrite, "blocked");
    verifyGate([noSnapshot, passing], canWrite, "blocked");
    verifyGate([passing, noSnapshot], canWrite, "blocked");
    verifyGate(
      [{ ...passing, watch: { ...watch, readIssue: "unavailable" } }],
      canWrite,
      "waiting",
    );
    verifyGate(
      [{ ...passing, endedWatch: { ...watch, readIssue: "unavailable" } }],
      canWrite,
      "blocked",
    );
    verifyGate([{ ...passing, watch: { ...cutoff, checksUpdatedAt: at } }], canWrite, "waiting");
    verifyGate(
      [
        {
          ...passing,
          watch: {
            ...cutoff,
            passed: true,
            checksUpdatedAt: "2026-12-08T14:31:00.000Z",
          },
        },
      ],
      canWrite,
      "ready",
    );
    const unreported = { ...watch, checksPending: false, checksUnreported: true } as const;
    for (const evidence of [{ watch: unreported }, { endedWatch: unreported }]) {
      const link = { ...passing, ...evidence };
      verifyGate([link], canWrite, "blocked");
      expect(
        orchestratorChatStatusLabel(
          orchestratorChatStatus(chat("gate", { pullRequests: [link] })),
          mSource,
        ),
      ).toBe("Checks no longer reported");
    }
    const phaseOf = (link: ThreadPullRequestLink) =>
      orchestratorChatStatus(chat("gate", { pullRequests: [link] })).phase;
    // CI that reports again after Stop replaces the state, unless it only claims a pass.
    const later = "2026-12-08T14:40:00.000Z";
    const stopped = { ...unreported, checksUpdatedAt: at };
    for (const [checksState, phase] of [
      ["failing", "checks-failed"],
      ["pending", "ci"],
      ["passing", "checks-unreported"],
    ] as const) {
      expect(
        phaseOf({
          ...passing,
          snapshot: { ...passing.snapshot!, checksState, syncedAt: later },
          endedWatch: stopped,
        }),
      ).toBe(phase);
    }
    const unknownApproval = {
      ...watch,
      awaitingBaseline: "checks",
      checksPending: false,
      readIssue: "incomplete",
      checksUpdatedAt: later,
    } as const;
    const passed = {
      ...passing,
      watch: { ...unknownApproval, lastCompleteChecksState: "passing" as const },
    };
    verifyGate([passed], canWrite, "ready");
    expect(phaseOf(passed)).toBe("approval-unknown");
    expect(
      orchestratorProjectActivityLabel([chat("gate", { pullRequests: [passed] })], mSource),
    ).toBe("Approval status unknown");
    expect(
      phaseOf({
        ...passing,
        watch: {
          ...unknownApproval,
          failedChecks: ["lint"],
          lastCompleteChecksState: "failing",
        },
      }),
    ).toBe("checks-failed");
    for (const [readIssue, approvalObserved, fresh] of [
      ["unavailable", true, false],
      ["rate-limited", true, false],
      ["incomplete", false, false],
      ["incomplete", true, true],
    ] as const) {
      const hold = {
        ...watch,
        awaitingApproval: ["Deploy"],
        readIssue,
        approvalObserved,
        viewerCanApproveWorkflows: true as const,
      };
      verifyGate(
        [{ ...passing, watch: hold }],
        canWrite,
        fresh && canWrite ? "needs-you" : "waiting",
      );
    }
    verifyGate(
      [{ ...passing, watch: { ...watch, awaitingApproval: ["Deploy"] } }],
      canWrite,
      "waiting",
    );
  }
  expect(orchestratorChatStatus(review).phase).toBe("review");
  expect(orchestratorChatStatusDetail(orchestratorChatStatus(host))).toBe(
    "Sign in to the release registry.",
  );
  expect(orchestratorChatStatusDetail(orchestratorChatStatus(approval))).toBe("Release deploy");

  const label = (rows: ReadonlyArray<EnvironmentThreadShell>, parent = host) =>
    orchestratorProjectActivityLabel(
      orchestratorHubChats({ ...standing, chats: { ...standing.chats, idle: rows } }, parent, true)
        .working,
      mSource,
    );
  expect(label([running, ci, review, approval])).toBe("1 chat working · CI · 2 checks pending");
  expect(label([ci, review])).toBe("CI · 2 checks pending");
  expect(label([review])).toBe("Awaiting review");
  const hostWithChecks = { ...ci, id: host.id };
  const merging = chat("merging", {
    pullRequests: [
      {
        ...pullRequest,
        snapshot: { ...pullRequest.snapshot, reviewDecision: null },
        watch: { ...watch, checksPending: false, until: "merged" },
      },
    ],
  });
  const preview = orchestratorProjectActivityPreview(
    [hostWithChecks, running, approval, merging, review, ci],
    host.id,
    3,
  );
  expect(preview.entries.map(({ chat, status }) => [chat.id, status.phase])).toEqual([
    [running.id, "working"],
    [ci.id, "ci"],
    [review.id, "review"],
  ]);
  expect(preview.host).toBe(hostWithChecks);
  expect(preview.remaining).toBe(2);
  expect(label([{ ...running, blockedOnThreadWait: true }])).toBe("Waiting for an agent");
  expect(
    orchestratorChatStatus({ ...running, blockedOnThreadWait: true, runningSubagentCount: 1 })
      .phase,
  ).toBe("working");
  expect(label([], { ...chat("orchestrator:release"), remoteWorking: true })).toBe(
    "Waiting for an agent",
  );
  expect(label([approval, { ...running, hasPendingUserInput: true }])).toBeNull();
  expect(
    label([
      { ...ci, pullRequests: [{ ...pullRequest, watch: { ...watch, checksPending: false } }] },
    ]),
  ).toBe("Awaiting review");
  expect(label([], { ...ci, id: host.id })).toBe("CI · 2 checks pending");
  expect(label([], { ...ci, id: host.id, settledOverride: "settled" })).toBeNull();
  expect(
    label([], { ...ci, id: host.id, snoozedAt: at, snoozedUntil: "2099-01-01T00:00:00Z" }),
  ).toBeNull();
});

it("previews the first question from the side chat that asked it", () => {
  const shell = presentThreadShell(environmentId, v2ThreadShell);
  const parent = { ...shell, pendingSubagentRequest: "user_input" as const };
  const child = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("side-chat"),
    lineage: { ...v2ThreadShell.lineage, sideChat: true },
    pendingRuntimeRequest: {
      kind: "user_input",
      id: RuntimeRequestId.make("release"),
      createdAt: v2Now,
    },
  });
  const request = (question: string) => ({
    requestId: RuntimeRequestId.make(question),
    createdAt: "2026-12-08T14:30:00.000Z",
    questions: [{ id: question, header: "Release", question, options: [], multiSelect: false }],
    responseCapability: "live" as const,
    dismissible: false,
  });
  const reason = createOrchestratorRequestRowsAtom({
    quietThreadAtom: () => Atom.make(null),
    childThreadInputsAtom: () => Atom.make([child]),
    quietThreadShellAtom: () => Atom.make(child),
    pendingRequestsAtom: (ref) =>
      Atom.make(
        ref.threadId === child.id
          ? {
              approvals: [],
              userInputs: [request("When should we release?"), request("Who should review?")],
            }
          : null,
      ),
    quietVisibleTurnItemsAtom: () => Atom.make([]),
  });
  const inlineDecisionIds = new Set([RuntimeRequestId.make("When should we release?")]);
  expect(AtomRegistry.make().get(reason({ ...parent, inlineDecisionIds }))).toMatchObject([
    {
      source: { id: child.id },
      status: { phase: "question" },
      detail: "When should we release?",
      requestCount: 2,
    },
  ]);
});

it("counts open decisions in the Hub while request details are incomplete", () => {
  const requestId = RuntimeRequestId.make("release");
  const host = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("orchestrator:release"),
    pendingDecisionCount: 3,
    pendingRuntimeRequest: {
      kind: "user_input",
      id: requestId,
      createdAt: v2Now,
      userOnly: true,
      orchestratorDecision: true,
    },
  });
  const pending = Atom.make({
    approvals: [],
    userInputs: [
      {
        requestId,
        createdAt: "2026-12-08T14:30:00.000Z",
        questions: [
          {
            id: "release",
            header: "Release",
            question: "Wait for the release check?",
            options: [],
            multiSelect: false,
          },
        ],
        responseCapability: "live" as const,
        dismissible: true,
        decisionCard: { recommended: "Wait" },
      },
      {
        requestId: RuntimeRequestId.make("reviewer"),
        createdAt: "2026-12-08T14:30:00.000Z",
        questions: [
          {
            id: "reviewer",
            header: "Review",
            question: "Who should review?",
            options: [],
            multiSelect: false,
          },
        ],
        responseCapability: "live" as const,
        dismissible: false,
      },
    ],
  });
  const rows = createOrchestratorRequestRowsAtom({
    quietThreadAtom: () => Atom.make(null),
    childThreadInputsAtom: () => Atom.make([]),
    quietThreadShellAtom: () => Atom.make(null),
    pendingRequestsAtom: () => pending,
    quietVisibleTurnItemsAtom: () => Atom.make([]),
  });
  expect(AtomRegistry.make().get(rows(host))).toMatchObject([
    {
      status: { phase: "question" },
      detail: "Wait for the release check?",
      requestCount: 4,
      timelineItemId: null,
      userOnly: false,
    },
  ]);
  const popoverHost = { ...host, pendingDecisionCount: 0, inlineDecisionIds: new Set([requestId]) };
  expect(AtomRegistry.make().get(rows(popoverHost))).toMatchObject([
    { detail: "Who should review?", requestCount: 1 },
  ]);
});

it("tracks the current user-only request past a coordinator question and a cached child shell", () => {
  const shell = presentThreadShell(environmentId, v2ThreadShell);
  const parent = { ...shell, pendingSubagentRequest: "user_input" as const };
  const coordinatorQuestion = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("coordinator-question"),
    lineage: { ...v2ThreadShell.lineage, relationshipToParent: "subagent" },
    status: "running",
    pendingRuntimeRequest: {
      kind: "user_input",
      id: RuntimeRequestId.make("internal"),
      createdAt: v2Now,
    },
  });
  const linkChild = (id: string) =>
    presentThreadShell(environmentId, {
      ...coordinatorQuestion.source,
      id: ThreadId.make("link-child"),
      pendingRuntimeRequest: {
        kind: "user_input",
        id: RuntimeRequestId.make(id),
        createdAt: v2Now,
        userOnly: true,
      },
    });
  const linkRow = (id: string): ThreadStructureVisibleTurnItem => {
    const row = v2MessageRow(id, 1);
    if (row.item.type !== "user_message") throw new Error("Expected a user message fixture");
    return {
      ...row,
      item: {
        ...row.item,
        id: TurnItemId.make(id),
        type: "link_request",
        linkStatus: "pending",
        reason: id,
      },
    };
  };
  const oldChild = linkChild("Old sign-in request");
  const currentChild = Atom.make<typeof oldChild | null>(oldChild);
  const reason = createOrchestratorRequestRowsAtom({
    quietThreadAtom: () => Atom.make(null),
    childThreadInputsAtom: () => Atom.make([coordinatorQuestion, oldChild]),
    quietThreadShellAtom: (ref) =>
      ref.threadId === oldChild.id ? currentChild : Atom.make(coordinatorQuestion),
    pendingRequestsAtom: () =>
      Atom.make({
        approvals: [],
        userInputs: [
          {
            requestId: RuntimeRequestId.make("provider-question"),
            createdAt: "2026-12-08T14:30:00.000Z",
            questions: [],
            responseCapability: "live",
            dismissible: false,
          },
        ],
      }),
    quietVisibleTurnItemsAtom: () =>
      Atom.make([linkRow("Old sign-in request"), linkRow("New sign-in request")]),
  });
  const registry = AtomRegistry.make();
  const atom = reason(parent);
  expect(registry.get(atom)).toMatchObject([
    {
      detail: "Old sign-in request",
      userOnly: true,
      requestCount: 2,
      timelineItemId: TurnItemId.make("Old sign-in request"),
    },
  ]);
  registry.set(currentChild, linkChild("New sign-in request"));
  expect(registry.get(atom)[0]?.detail).toBe("New sign-in request");
  registry.set(currentChild, null);
  expect(registry.get(atom)).toEqual([]);
});

it("counts a project's own chats, and agents for the project whose orchestrator runs them", () => {
  const elsewhere = ProjectId.make("elsewhere");
  const linkedEnvironment = EnvironmentId.make("linked");
  const thread = (id: string, over: Partial<EnvironmentThreadShell> = {}) =>
    ({
      id: ThreadId.make(id),
      environmentId,
      projectId,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      latestRun: null,
      latestUserMessageAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      ...over,
    }) as EnvironmentThreadShell;
  const { ownerByThreadKey } = arrangeOrchestrators([
    [
      environmentId,
      {
        orchestrators: [
          {
            threadId: ThreadId.make("orchestrator:a"),
            projectId,
            title: "Orchestrator",
            createdAt: "2026-12-08T00:00:00.000Z",
            agents: [{ ...agent("agent", false), projectId: elsewhere }],
            olderAgentCount: 0,
            contextUpdatedAt: null,
          },
        ],
      },
    ],
  ]);
  const standings = projectStandings(
    [
      presentThreadShell(environmentId, {
        ...v2ThreadShell,
        projectId,
        id: ThreadId.make("orchestrator:a"),
      }),
      thread("mine"),
      thread("agent", { projectId: elsewhere }),
      thread("agent", { environmentId: linkedEnvironment, projectId: elsewhere }),
      thread("archived", { archivedAt: "2026-12-08T00:00:00.000Z" }),
      thread("settled", {
        settledOverride: "settled",
        interactionMode: "plan",
        hasActionableProposedPlan: true,
        createdAt: "2026-12-09T00:00:00.000Z",
      }),
    ],
    ownerByThreadKey,
  );
  expect([...standings.keys()]).toEqual([
    projectStandingKey({ environmentId, projectId }),
    projectStandingKey({ environmentId: linkedEnvironment, projectId: elsewhere }),
  ]);
  const standing = standings.get(projectStandingKey({ environmentId, projectId }));
  expect(standing?.chats.idle.map(({ id }) => id)).toEqual(["mine", "agent"]);
  expect(standing?.chats["needs-you"]).toEqual([]);
  expect(standing?.lastActiveAt).toBe("2026-12-09T00:00:00.000Z");
});

it("keeps a project in the main group while it has open work or the user used it lately", () => {
  const now = "2026-12-22T12:00:00.000Z";
  const lately = "2026-12-16T12:00:00.000Z";
  const longAgo = "2026-12-15T11:59:00.000Z";
  const key = projectStandingKey({ environmentId, projectId });
  const chat = (over: Partial<EnvironmentThreadShell>) => ({
    ...presentThreadShell(environmentId, { ...v2ThreadShell, projectId, status: "completed" }),
    latestUserMessageAt: now,
    latestUserAuthoredMessageAt: null,
    ...over,
  });
  const lead = ThreadId.make("orchestrator:a");
  const shelf = (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    {
      older,
      nextWakeAt,
      ...project
    }: {
      older?: string;
      nextWakeAt?: string;
      pinnedAt?: string;
      archivedAt?: string;
    } = {},
  ) => {
    const standing = projectStandings(
      threads,
      new Map(),
      older === undefined ? undefined : new Map([[key, older]]),
    ).get(key);
    const own = threads.find(({ id }) => id === lead);
    const status = projectRowStatus(standing, own ? { shell: own } : null, {
      canWriteSourceControl: false,
      nextWakeAt,
    });
    return projectShelf(status, standing, project);
  };
  vi.setSystemTime(now);
  try {
    const used = chat({ latestUserAuthoredMessageAt: lately });
    expect(shelf([used])).toBe("working");
    // The turn's end changes neither the shelf nor, as rows keep their order, the place in it.
    expect(shelf([{ ...used, runtime: { ...used.runtime!, status: "running" } }])).toBe("working");
    expect(shelf([{ ...used, settledOverride: "settled" }])).toBe("working");
    expect(shelf([{ ...used, id: lead }])).toBe("working");
    const side = { ...used, lineage: { ...used.lineage, sideChat: true } };
    expect(shelf([side])).toBe("working");
    expect(projectStandings([side], new Map()).get(key)?.chats.idle).toEqual([]);
    expect(shelf([chat({ latestUserAuthoredMessageAt: longAgo })])).toBe("projects");
    expect(shelf([chat({ latestUserAuthoredMessageAt: longAgo, hasPendingApprovals: true })])).toBe(
      "needs-you",
    );

    // Agents and schedules alone do not hold a project, whether they wrote or will wake its lead.
    expect(shelf([chat({})])).toBe("projects");
    expect(shelf([chat({ id: lead })], { nextWakeAt: "2026-12-23T12:00:00.000Z" })).toBe(
      "projects",
    );

    // Settled chats the server left out, and servers that do not say who wrote.
    expect(shelf([], { older: lately })).toBe("working");
    expect(shelf([], { older: longAgo })).toBe("projects");
    expect(projectStandings([], new Map(), new Map([[key, lately]])).get(key)?.lastActiveAt).toBe(
      lately,
    );
    const { latestUserAuthoredMessageAt: _, ...unattributed } = chat({});
    expect(shelf([unattributed])).toBe("working");

    expect(shelf([], { pinnedAt: longAgo })).toBe("working");
    expect(shelf([used], { archivedAt: now, pinnedAt: longAgo })).toBe("projects");
  } finally {
    vi.useRealTimers();
  }
});

it("reports a chat's own pull request, not one it only watches", () => {
  const link = (number: number, source: ThreadPullRequestLink["source"], headBranch: string) =>
    ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source,
      linkedAt: `2026-12-08T14:3${number % 10}:00.000Z`,
      stack: null,
      snapshot: {
        state: "open",
        title: `PR ${number}`,
        headBranch,
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-12-08T14:30:00.000Z",
        syncedAt: "2026-12-08T14:30:00.000Z",
        mergeability: headBranch === "sidebar" ? "conflicting" : "mergeable",
      },
    }) as const satisfies ThreadPullRequestLink;
  const chat = (branch: string | null, pullRequests: ThreadPullRequestLink[]) => ({
    ...presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(`on-${branch}`),
      latestRunId: RunId.make(`on-${branch}`),
      status: "completed",
      branch,
    }),
    pullRequests,
  });
  // It opened its own pull request, then linked the conflicting one ahead of it to watch it.
  const owner = chat("prs", [link(142, "created", "prs"), link(143, "agent", "sidebar")]);
  expect(ownThreadPullRequests(owner).map(({ number }) => number)).toEqual([142]);
  expect(orchestratorChatStatus(owner)).not.toMatchObject({ phase: "conflicts" });
  const watchedLink = link(143, "agent", "sidebar");
  const watcher = chat("land", [watchedLink, { ...watchedLink, number: 144, snapshot: null }]);
  expect(ownThreadPullRequests(watcher)).toEqual([]);
  expect(orchestratorChatStatus(watcher)).not.toHaveProperty("pr");
});

it("presents a task chip with its project’s stage name and omits a repeated status", () => {
  const thread = { ...presentThreadShell(environmentId, v2ThreadShell), stage: "testing" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: {
      [thread.projectId]: { taskStages: [{ key: "testing", label: "Quality check" }] },
    },
  };
  const stage = taskChipStage(thread, settings);
  expect(taskChipStageLabel(stage, "Working", mSource)).toBe("Quality check");
  expect(taskChipStageLabel(stage, "Quality check", mSource)).toBeNull();
  expect(stage && taskChipStageColor(stage)).toBe("testing");
});

it("tells running work from waits and the user's turn on a project row", () => {
  const shell = (name: string, patch: Partial<typeof v2ThreadShell> = {}) =>
    presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(name),
      latestRunId: RunId.make(name),
      status: "completed",
      ...patch,
    });
  const running = shell("running", { status: "running" });
  const at = "2026-12-01T00:00:00.000Z";
  const blocked = shell("managed", {
    quietCompletion: true,
    latestRunPermissionDenied: true,
    latestRunCompletedAt: DateTime.makeUnsafe(at),
    lastVisitedAt: null,
  });
  expect(orchestratorChatStatus(blocked).phase).toBe("blocked");
  expect(orchestratorChatStatus({ ...blocked, lastVisitedAt: at }).phase).toBe("complete");
  const prWatchState = {
    startedAt: at,
    headSha: "abcdef",
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: at,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
    checksPending: true,
  } as const satisfies ThreadPullRequestLink["watch"];
  const prWatch = {
    kind: "monitor",
    taskId: "pull-request-watch:github.com/acme/app#3",
    awaited: true,
    pullRequest: { number: 3, url: "https://github.com/acme/app/pull/3" },
  } as const;
  // htools: the agent's turn ended and it watches its pull request until it merges.
  const awaitingMerge = shell("awaiting-merge", { pendingBackgroundTasks: [prWatch] });
  const nativeSubagent = shell("native-subagent", {
    pendingBackgroundTasks: [{ kind: "subagent", taskId: "explore" }],
  });
  const delegated = shell("delegated", {
    pendingBackgroundTasks: [
      { kind: "subagent", taskId: "fix", childThreadId: ThreadId.make("child") },
    ],
  });
  const asked = shell("asked", {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("question"),
      kind: "user_input",
      createdAt: v2Now,
    },
  } as Partial<typeof v2ThreadShell>);
  const done = shell("done");
  const standing = (chats: Partial<ProjectStanding["chats"]>): ProjectStanding => ({
    chats: { "needs-you": [], working: [], failed: [], idle: [], ...chats },
    lastActiveAt: "2026-12-01T00:00:00.000Z",
    recentlyUsed: false,
  });

  expect(orchestratorAgentState(agent("awaiting-merge", false), awaitingMerge)).toBe("working");
  expect(isChatRunning(awaitingMerge)).toBe(false);
  expect(orchestratorCatchUpLabel(done, [running, awaitingMerge], new Map(), at, mSource)).toBe(
    "Since you last read: 1 running",
  );
  // Neither child thread is listed, so its parent stands for the run.
  expect(isChatRunning(delegated)).toBe(true);
  expect(isChatRunning({ ...running, blockedOnThreadWait: true })).toBe(false);
  expect(isChatRunning({ ...running, blockedOnThreadWait: true, runningSubagentCount: 1 })).toBe(
    true,
  );
  expect(isChatRunning({ ...done, remoteWorking: true })).toBe(false);
  const gated = {
    ...running,
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 4,
        url: "https://github.com/acme/app/pull/4",
        source: "created",
        linkedAt: at,
        stack: null,
        snapshot: null,
        watch: { ...prWatchState, awaitingApproval: ["Release deploy"] },
      },
    ],
  } satisfies EnvironmentThreadShell;
  expect(orchestratorChatStatus(gated).phase).toBe("ci-approval");
  expect(isChatRunning(gated)).toBe(true);
  expect(isChatRunning(nativeSubagent)).toBe(true);
  expect(isChatRunning(running)).toBe(true);

  const viewer = { canWriteSourceControl: false };
  expect(projectRowStatus(standing({ working: [awaitingMerge] }), null, viewer)).toEqual({
    kind: "waiting",
    count: 1,
    wait: 3,
  });
  expect(
    projectRowStatus(
      standing({ working: [awaitingMerge, running] }),
      {
        shell: delegated,
      },
      viewer,
    ),
  ).toMatchObject({
    kind: "working",
    count: 2,
    threads: [{ id: running.id }, { id: delegated.id }],
  });
  // An orchestrator that ended its turn with a question in prose has nothing structured to show.
  expect(
    projectRowStatus(standing({ working: [awaitingMerge] }), { shell: done }, viewer),
  ).toMatchObject({ kind: "waiting" });
  expect(
    projectRowStatus(
      standing({ working: [running], idle: [done] }),
      {
        shell: asked,
      },
      viewer,
    ),
  ).toEqual({ kind: "needs-you", count: 1 });
  expect(
    projectRowStatus(
      standing({
        "needs-you": [
          asked,
          { ...asked, id: ThreadId.make("worker-decisions"), pendingDecisionCount: 2 },
        ],
        working: [running],
      }),
      {
        shell: { ...asked, id: ThreadId.make("orchestrator:release"), pendingDecisionCount: 3 },
      },
      viewer,
    ),
    // Each chat's open question counts beside its decision cards: 1, 1 + 2 and 1 + 3.
  ).toEqual({ kind: "needs-you", count: 8 });
  expect(projectRowStatus(standing({}), { shell: done }, viewer)).toEqual({
    kind: "quiet",
    activeAt: "2026-12-01T00:00:00.000Z",
  });

  const idle = standing({ idle: [done] });
  expect(projectRowStatus(idle, { shell: done }, viewer)?.kind).toBe("quiet");
  const report = shell("orchestrator:release", { quietCompletion: true });
  expect(
    projectRowStatus(standing({ working: [awaitingMerge] }), { shell: report }, viewer)?.kind,
  ).toBe("waiting");
  expect(projectRowStatus(idle, { shell: report }, viewer)?.kind).toBe("quiet");
  const progress = shell("orchestrator:release", { latestRunBackgroundWake: true });
  expect(projectRowStatus(idle, { shell: progress }, viewer)?.kind).toBe("quiet");

  // A parked agent's workflow run waits on the viewer only when they may approve it, as in the Hub.
  const approvable = {
    ...awaitingMerge,
    id: ThreadId.make("approvable"),
    pullRequests: [
      {
        ...gated.pullRequests[0]!,
        watch: { ...gated.pullRequests[0]!.watch, viewerCanApproveWorkflows: true },
      },
    ],
  } satisfies EnvironmentThreadShell;
  const approver = { canWriteSourceControl: true };
  const gatedProject = projectStandings([approvable], new Map());
  const workflowWork = (canWrite: boolean) =>
    projectWorkPage(
      approvable.environmentId,
      { projectId: approvable.projectId, query: "", state: "needs-you" },
      null,
      gatedProject,
      EMPTY_ORCHESTRATOR_ARRANGEMENT,
      canWrite,
    ).items;
  expect(workflowWork(false)).toEqual([]);
  expect(workflowWork(true)).toMatchObject([{ threadId: approvable.id }]);
  expect(projectRowStatus(standing({ working: [approvable] }), null, approver)).toEqual({
    kind: "needs-you",
    count: 1,
  });
  expect(
    orchestratorHubChats(standing({ working: [approvable] }), null, true)["needs-you"],
  ).toEqual([approvable]);
  expect(projectRowStatus(standing({ working: [approvable] }), null, viewer)).toEqual({
    kind: "waiting",
    count: 1,
    wait: 4,
  });
  expect(orchestratorHubChats(standing({ working: [approvable] }), null, false).working).toEqual([
    approvable,
  ]);
  // A scheduled wake alone makes the project wait; a chat's own wait says more.
  // Local times, so "today" holds in every time zone.
  const local = (day: number, hour: number, minute = 0) =>
    DateTime.formatIso(
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 12, day, hour, minute },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      ),
    );
  const wakeAt = local(1, 12);
  const label = (wait: ProjectWait, count = 1) =>
    projectWaitingLabel({ kind: "waiting", count, wait }, mSource);
  expect(label(3)).toBe("Waiting on #3");
  expect(label("ci")).toBe("Waiting on CI");
  expect(label("other", 2)).toBe("2 waiting");
  vi.setSystemTime(local(1, 9));
  try {
    expect(
      projectRowStatus(standing({}), { shell: done }, { ...viewer, nextWakeAt: wakeAt }),
    ).toEqual({ kind: "waiting", count: 1, wait: { wakeAt } });
    expect(
      projectRowStatus(standing({ working: [awaitingMerge] }), null, {
        ...viewer,
        nextWakeAt: wakeAt,
      }),
    ).toEqual({ kind: "waiting", count: 1, wait: 3 });
    expect(
      projectRowStatus(standing({}), { shell: done }, { ...viewer, nextWakeAt: wakeAt }),
    ).toMatchObject({ kind: "waiting" });
    expect(
      projectRowStatus(standing({}), { shell: done }, { ...viewer, nextWakeAt: local(1, 8) }),
    ).toEqual({ kind: "quiet", activeAt: "2026-12-01T00:00:00.000Z" });

    const today = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    const laterDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
    const nextWeek = local(4, 12);
    expect(label({ wakeAt })).toBe(
      `Wakes ${today.format(DateTime.toDate(DateTime.makeUnsafe(wakeAt)))}`,
    );
    expect(label({ wakeAt: nextWeek })).toBe(
      `Wakes ${laterDay.format(DateTime.toDate(DateTime.makeUnsafe(nextWeek)))}`,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("sums up the Hub on a project row: snoozes, stopped agents and request counts", () => {
  const shell = (name: string, patch: Partial<typeof v2ThreadShell> = {}, relayed = false) =>
    presentThreadShell(
      environmentId,
      {
        ...v2ThreadShell,
        id: ThreadId.make(name),
        projectId,
        latestRunId: RunId.make(name),
        status: "completed",
        ...patch,
      },
      relayed ? "approval" : null,
    );
  const at = "2026-12-01T00:00:00.000Z";
  const pullRequest = (
    watch: Partial<NonNullable<ThreadPullRequestLink["watch"]>>,
  ): Partial<typeof v2ThreadShell> => ({
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        source: "created",
        linkedAt: at,
        stack: null,
        snapshot: null,
        watch: {
          startedAt: at,
          headSha: "abcdef",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: at,
          remarkIds: [],
          conflicting: false,
          wakes: 0,
          checksPending: false,
          ...watch,
        },
      },
    ],
  });
  const request = (
    id: string,
    kind: "command" | "user_input",
    decision = false,
  ): Partial<typeof v2ThreadShell> => ({
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(id),
      kind,
      createdAt: v2Now,
      ...(decision ? { orchestratorDecision: true as const } : {}),
    },
  });
  const row = (
    workers: ReadonlyArray<EnvironmentThreadShell>,
    own: EnvironmentThreadShell | null = null,
  ) => {
    const standing = projectStandings(workers, new Map()).get(
      projectStandingKey({ environmentId, projectId }),
    );
    const hub = orchestratorHubChats(standing, own, true);
    return {
      row: projectRowStatus(standing, own === null ? null : { shell: own }, {
        canWriteSourceControl: true,
      }),
      hub: Object.fromEntries(Object.entries(hub).map(([state, chats]) => [state, chats.length])),
    };
  };
  const hub = (counts: Partial<Record<keyof ProjectStanding["chats"], number>>) => ({
    "needs-you": 0,
    working: 0,
    failed: 0,
    idle: 0,
    ...counts,
  });

  // A snoozed orchestrator chat leaves the Hub, and the row with it.
  const snoozed = {
    snoozedUntil: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
    snoozedAt: v2Now,
  };
  expect(row([], shell("orchestrator:own", { ...request("q", "user_input"), ...snoozed }))).toEqual(
    {
      row: null,
      hub: hub({}),
    },
  );

  // An agent that stopped while its pull request waits shows the wait, outside Working and Inbox.
  expect(row([shell("ci", pullRequest({ checksPending: true }))])).toEqual({
    row: { kind: "waiting", count: 1, wait: "ci" },
    hub: hub({ working: 1 }),
  });
  expect(row([shell("merge", pullRequest({ until: "merged" }))])).toEqual({
    row: { kind: "waiting", count: 1, wait: 7 },
    hub: hub({ working: 1 }),
  });
  expect(row([shell("red", pullRequest({ failedChecks: ["lint"] }))])).toEqual({
    row: { kind: "failed", count: 1 },
    hub: hub({ failed: 1 }),
  });
  // So does the orchestrator's own pull request; its live turn still reads as working.
  expect(row([], shell("orchestrator:own", pullRequest({ checksPending: true })))).toEqual({
    row: { kind: "waiting", count: 1, wait: "ci" },
    hub: hub({ working: 1 }),
  });
  expect(row([], shell("orchestrator:own", { status: "running" })).row).toMatchObject({
    kind: "working",
    count: 1,
  });
  // Its pull request's failed checks fail it, even while it watches that pull request.
  const watching = {
    pendingBackgroundTasks: [
      {
        kind: "monitor",
        taskId: "pull-request-watch:github.com/acme/app#7",
        awaited: true,
        pullRequest: { number: 7, url: "https://github.com/acme/app/pull/7" },
      },
    ],
  } satisfies Partial<typeof v2ThreadShell>;
  for (const extra of [{}, watching]) {
    expect(
      row([], shell("orchestrator:own", { ...pullRequest({ failedChecks: ["lint"] }), ...extra })),
    ).toEqual({ row: { kind: "failed", count: 1 }, hub: hub({ failed: 1 }) });
    // Finishing a turn doesn't turn a CI wait into an action for the user.
    expect(
      row([], shell("orchestrator:own", { ...pullRequest({ checksPending: true }), ...extra })).row,
    ).toMatchObject({ kind: "waiting" });
  }
  // A turn held on the user's answer is not running work.
  const held = shell("held", { status: "running", ...request("a", "command") });
  expect(isChatRunning(held)).toBe(false);
  expect(isChatRunning(shell("async", { status: "running", ...request("q", "user_input") }))).toBe(
    false,
  );
  expect(
    isChatRunning(
      shell("async", {
        status: "running",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("q"),
          kind: "user_input",
          createdAt: v2Now,
          blocking: false,
        },
      }),
    ),
  ).toBe(true);
  // An environment-link card still needs the user, but the agent keeps working.
  const linking = shell("linking", {
    status: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("turn-item:link-request:linking:session:vps"),
      kind: "user_input",
      createdAt: v2Now,
      blocking: true,
      userOnly: true,
    },
  });
  expect(isChatRunning(linking)).toBe(true);
  expect(row([linking]).row).toEqual({ kind: "needs-you", count: 1 });

  // Requests: decision cards beside the approval or question the shell surfaces, never twice.
  const decisions = { ...request("d", "user_input", true), pendingDecisionCount: 2 };
  const mixed = { ...request("a", "command"), pendingDecisionCount: 1 };
  expect(row([shell("decisions", decisions)]).row).toEqual({ kind: "needs-you", count: 2 });
  expect(row([shell("mixed", mixed)]).row).toEqual({ kind: "needs-you", count: 2 });
  expect(row([], shell("orchestrator:own", mixed)).row).toEqual({ kind: "needs-you", count: 2 });
  const relayed = shell("orchestrator:own", {}, true);
  expect(row([], relayed).row).toEqual({ kind: "needs-you", count: 1 });
  expect(orchestratorNeedsYouRequestCount([shell("mixed", mixed), relayed])).toBe(3);
  expect(orchestratorNeedsYouCount(2, mSource, 1)).toBe("2 requests need you");
  expect(orchestratorNeedsYouCount(2, mSource, 2)).toBe("2 chats need you");

  // A later day's wake names its full day and time for a tooltip and screen readers, and its
  // time where the row has room.
  const local = (day: number, hour: number, minute = 0) =>
    DateTime.formatIso(
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 12, day, hour, minute },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      ),
    );
  vi.setSystemTime(local(1, 9));
  try {
    const later = local(4, 15, 30);
    const status = { kind: "waiting", count: 1, wait: { wakeAt: later } } as const;
    const format = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(undefined, options).format(
        DateTime.toDate(DateTime.makeUnsafe(later)),
      );
    expect(projectWaitingExactLabel(status, mSource)).toBe(
      `Wakes ${format({ dateStyle: "full", timeStyle: "short" })}`,
    );
    expect(projectWaitingLabel(status, mSource, "dated")).toBe(
      `Wakes ${format({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
    );
    expect(
      projectWaitingExactLabel(
        { kind: "waiting", count: 1, wait: { wakeAt: local(1, 12) } },
        mSource,
      ),
    ).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the global chat separate, scopes work to its environment and clears answered requests", () => {
  const shell = (id: string, patch: Partial<typeof v2ThreadShell> = {}) =>
    presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      projectId,
      latestRunId: RunId.make(id),
      status: "completed",
      ...patch,
    });
  const host = shell("orchestrator:global:host");
  const lead = shell("orchestrator:lead");
  const other = ProjectId.make("other");
  const waiting = shell("waiting", {
    projectId: other,
    pendingRuntimeRequest: { id: RuntimeRequestId.make("q"), kind: "user_input", createdAt: v2Now },
  });
  const shipped = shell("delivery", { stage: "released" });
  const cached = orchestratorsFromThreads([host, lead], environmentId);
  expect(cached.orchestrators.map((entry) => entry.threadId)).toEqual([lead.id]);
  const arrangement = arrangeOrchestrators([
    [
      environmentId,
      {
        ...cached,
        orchestrators: [
          {
            ...cached.orchestrators[0]!,
            agents: [
              {
                ...agent("delivery", false),
                task: {
                  outcome: "confirmed",
                  target: "Blue phone",
                  nextAction: "Install build 5",
                  waitFor: "install",
                  priorDelivery: { stage: "released", links: [] },
                  attempts: 0,
                  updatedAt: shipped.updatedAt,
                  evidence: [],
                },
              },
            ],
          },
        ],
      },
    ],
  ]);
  const global = arrangement.globalByEnvironmentId.get(environmentId)!;
  const rows = (entry: typeof global, question: EnvironmentThreadShell) =>
    orchestratorWork(
      entry,
      [host, lead, question, shipped, { ...waiting, environmentId: EnvironmentId.make("remote") }],
      arrangement,
      false,
      new Set(),
    );
  const work = rows(global, waiting);
  expect(work.map((row) => row.section).sort()).toEqual(["inbox", "ready"]);
  expect(work.find((row) => row.chat.id === "delivery")?.chat.stage).toBeUndefined();
  expect(
    rows(global, shell("pending", { stage: "testing" })).find((row) => row.chat.id === "pending"),
  ).toMatchObject({ section: "progress", state: "waiting" });
  expect(
    rows(
      global,
      shell("stopped", { settledOverride: "settled", latestRunStopRequested: true }),
    ).find((row) => row.chat.id === "stopped"),
  ).toMatchObject({ section: "history", state: "blocked" });
  expect(rows(arrangement.orchestrators[0]!, waiting).map((row) => row.chat.id)).toEqual([
    shipped.id,
  ]);
  expect(
    rows(global, shell("waiting", { projectId: other })).some(({ section }) => section === "inbox"),
  ).toBe(false);
  expect(
    work.filter((row) => matchesOrchestratorWork(row, "blue phone")).map((row) => row.chat.id),
  ).toEqual([shipped.id]);

  // An orchestrator answering the user is the conversation, so only its agents count as work.
  const active = { status: "running" as const, activeRunId: RunId.make("run") };
  const groupsFor = (entry: typeof global) =>
    orchestratorWorkGroups(
      orchestratorWork(
        entry,
        [shell(host.id, active), shell(lead.id, active), shell("builder", active)],
        arrangement,
        false,
        new Set(),
      ),
    )
      .working.map((row) => row.chat.id)
      .sort();
  expect(groupsFor(arrangement.orchestrators[0]!)).toEqual(["builder"]);
  expect(groupsFor(global)).toEqual(["builder", lead.id]);
  const request = shell(host.id, {
    ...active,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("approval"),
      kind: "permission",
      createdAt: v2Now,
    },
  });
  const inbox = orchestratorWorkGroups(orchestratorWork(global, [request], arrangement, false));
  expect(
    orchestratorInbox(
      [request, waiting, shipped, shell("active", active), shell("failed", { status: "failed" })],
      host.updatedAt,
      new Set(),
    ).map(({ id }) => id),
  ).toEqual([host.id, waiting.id]);
  expect(inbox.inbox.map((item) => item.chat.id)).toEqual([host.id]);
  expect(orchestratorRecentDeliveries(work, 0)).toEqual([]);
});

function workFixture() {
  const ownerThreadId = ThreadId.make("orchestrator:lead");
  const chat = (id: string, env = environmentId) =>
    presentThreadShell(env, {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      projectId,
      title: "Same title",
      updatedAt: v2Now,
    });
  const lead = chat("orchestrator:lead");
  const arrangement = arrangeOrchestrators([
    [environmentId, orchestratorsFromThreads([lead], environmentId)],
  ]);
  const standing = projectStandings(
    [chat("a"), chat("b"), chat("c"), chat("d", EnvironmentId.make("other"))],
    arrangement.ownerByThreadKey,
  );
  return {
    chat,
    lead,
    ownerThreadId,
    standing,
    arrangement,
    input: { projectId, query: "" },
    empty: { items: [], nextCursor: null },
  };
}

function waitFixture() {
  const { lead, chat, arrangement } = workFixture();
  const task = (patch: Partial<OrchestratorTask> = {}): OrchestratorTask => ({
    outcome: "merged",
    attempts: 0,
    updatedAt: lead.updatedAt,
    nextAction: "Merge",
    evidence: [],
    ...patch,
  });
  const owner = arrangement.orchestrators[0]!;
  const node = (id: string, plan: OrchestratorTask) => ({ ...agent(id, false), task: plan });
  const root = (id: string, ...dependsOn: ThreadId[]) => ({
    environmentId,
    threadId: ThreadId.make(id),
    task: task({ dependsOn }),
  });
  return { chat, lead, owner, node, root, task };
}

it("reacts to scoped assignment changes without a root shell or a new page", () => {
  const { chat, lead, node, owner, task, root } = waitFixture();
  const other = EnvironmentId.make("other");
  const cached = root("root");
  const a = chat("a");
  const b = chat("b");
  const targets = [node("a", task()), node("b", task())];
  const assignment = (plan: OrchestratorTask | null) =>
    arrangeOrchestrators([
      [other, { orchestrators: [{ ...owner, agents: [node("root", root("root", b.id).task)] }] }],
      [
        environmentId,
        {
          orchestrators: [
            {
              ...owner,
              agents: [...targets, plan ? node("root", plan) : agent("root", false)],
            },
          ],
        },
      ],
    ]);
  const live = root("root", a.id).task;
  const registry = AtomRegistry.make();
  const shells = Atom.make<readonly EnvironmentThreadShell[]>([a, b]);
  const assignments = Atom.make(assignment(cached.task));
  const index = createWorkDependenciesAtom(environmentId, shells, assignments);
  const changed = vi.fn();
  const stop = registry.subscribe(index, changed);
  const rows = (page = cached) => workBranches(registry.get(index), page, [], false, mSource);
  try {
    expect(selectWorkDependencies(registry.get(index), cached)).toBeNull();
    registry.set(assignments, assignment(live));
    expect(selectWorkDependencies(registry.get(index), cached)).toBe(registry.get(index));
    expect(rows()).toMatchObject([{ target: { environmentId, threadId: a.id } }]);
    expect(
      workBranches(registry.get(index), { ...cached, task: undefined }, [], false, mSource),
    ).toMatchObject([{ target: { environmentId, threadId: a.id } }]);
    const scoped = registry.get(index);
    changed.mockClear();
    registry.set(shells, [a, b, chat("a", other)]);
    registry.set(assignments, assignment(live));
    expect(registry.get(index)).toBe(scoped);
    expect(changed).not.toHaveBeenCalled();
    registry.set(shells, [b, { ...chat("a", other), title: "Other host" }]);
    expect(rows()).toMatchObject([{ title: "Unavailable prerequisite", target: null }]);
    registry.set(shells, [a, b, chat("root")]);
    expect(rows()).toMatchObject([{ target: { environmentId, threadId: a.id } }]);
    registry.set(shells, [a, b]);
    registry.set(assignments, assignment(root("root", b.id).task));
    expect(rows(root("root", a.id))).toMatchObject([{ target: { environmentId, threadId: b.id } }]);
    const newer = { ...live, updatedAt: "2099-01-01T00:00:00.000Z" };
    expect(rows({ ...cached, task: newer })).toMatchObject([{ target: { threadId: a.id } }]);
    registry.set(assignments, assignment(task()));
    expect(rows(root("root", b.id))).toEqual([]);
    registry.set(assignments, assignment(null));
    expect(rows(root("root", a.id))).toEqual([]);
    registry.set(
      assignments,
      arrangeOrchestrators([
        [
          environmentId,
          {
            orchestrators: [
              {
                ...owner,
                agents: targets,
                queue: [
                  {
                    threadId: cached.threadId,
                    title: "Launch",
                    queuedAt: lead.createdAt,
                    task: live,
                  },
                ],
              },
            ],
          },
        ],
      ]),
    );
    expect(rows()).toMatchObject([{ target: { environmentId, threadId: a.id } }]);
  } finally {
    stop();
    registry.dispose();
  }
});

it("shows both blockers once and discloses only the chosen path, even through a cycle", () => {
  const { chat, owner, node, root, task } = waitFixture();
  const work = ThreadId.make("work");
  const alerts = ThreadId.make("alerts");
  const monitor = root("monitor", work, alerts, work);
  const host = {
    ...owner,
    agents: [
      node("monitor", monitor.task),
      node("work", task({ waitFor: "external" })),
      node("alerts", task({ dependsOn: [work, monitor.threadId], launchedDependencies: [work] })),
    ],
  };
  const all = arrangeOrchestrators([[environmentId, { orchestrators: [host] }]]);
  const shells = host.agents.map(({ threadId }) => ({ ...chat(threadId), title: threadId }));
  const index = workDependencyIndex(environmentId, shells, all);
  const rows = workBranches(index, monitor, [], false, mSource);
  expect(rows.map(({ title, status, children }) => [title, status, children])).toEqual([
    ["work", "Waiting on an external dependency", []],
    ["alerts", "Waiting", []],
  ]);
  expect(rows[0]!.toggle).toBeNull();
  expect(rows[0]!.launched).toBe(false);
  const open = workBranches(index, monitor, rows[1]!.toggle!.path, false, mSource);
  expect(open[1]!.children).toMatchObject([
    { target: { environmentId, threadId: work }, launched: true, toggle: null },
    { title: "Circular dependency", target: null, toggle: null, children: [] },
  ]);
  expect(open[1]!.toggle?.path).toEqual([]);
  expect(orchestratorWorkGroups(orchestratorWork(host, shells, all, false)).waiting).toHaveLength(
    3,
  );
});

it("follows a chain across local projects and clears resolved edges and stale page waits", () => {
  const { chat, owner, node, root, task } = waitFixture();
  const middle = ThreadId.make("178");
  const last = ThreadId.make("184");
  const start = root("181", middle);
  const otherProject = ProjectId.make("another");
  const branches = (parent: OrchestratorTask, leaf: OrchestratorTask) => {
    const first = {
      ...owner,
      agents: [node("181", parent), node("178", task({ dependsOn: [last] }))],
    };
    const second = {
      ...owner,
      projectId: otherProject,
      threadId: ThreadId.make("orchestrator:other"),
      agents: [{ ...node("184", leaf), projectId: otherProject }],
    };
    const all = arrangeOrchestrators([[environmentId, { orchestrators: [first, second] }]]);
    const index = workDependencyIndex(
      environmentId,
      [chat("181"), chat("178"), { ...chat("184"), projectId: otherProject }],
      all,
    );
    return workBranches(index, start, [middle], false, mSource);
  };
  expect(branches(start.task, task({ waitFor: "approval" }))).toMatchObject([
    {
      target: { environmentId, threadId: middle },
      children: [{ target: { environmentId, threadId: last }, status: "Waiting for approval" }],
    },
  ]);
  const merged = task({
    evidence: [{ stage: "merged", at: start.task.updatedAt, detail: "Merged" }],
  });
  expect(branches(start.task, merged)).toMatchObject([{ toggle: null, children: [] }]);
  expect(branches(task(), task())).toEqual([]);
});

it("lists Global's own tasks under the project they run in, beside that project's lead", () => {
  const { chat, lead, owner, node, root, task } = waitFixture();
  const other = ProjectId.make("another");
  const host = chat("orchestrator:global:host");
  const queued = ThreadId.make("queued");
  const direct = { ...chat("direct"), projectId: other };
  const cached = orchestratorsFromThreads([host, lead], environmentId);
  const arrangement = arrangeOrchestrators([
    [
      environmentId,
      {
        orchestrators: [owner],
        global: {
          ...cached.global!,
          agents: [{ ...node("direct", task()), projectId: other }],
          queue: [
            {
              threadId: queued,
              title: "Queued work",
              queuedAt: lead.updatedAt,
              projectId: other,
              task: task(),
            },
          ],
        },
      },
    ],
  ]);
  const global = arrangement.globalByEnvironmentId.get(environmentId)!;
  const chats = [host, lead, direct];
  const work = orchestratorWork(global, chats, arrangement, false);
  expect(work.find((row) => row.chat.id === direct.id)).toMatchObject({
    projectId: other,
    ownerThreadId: host.id,
    task: { nextAction: "Merge" },
  });
  expect(orchestratorWork(owner, chats, arrangement, false)).toEqual([]);
  expect(orchestratorQueue(global, arrangement, work)).toMatchObject([{ projectId: other }]);
  expect(orchestratorQueue(owner, arrangement, [])).toEqual([]);

  const standing = projectStandings(chats, arrangement.ownerByThreadKey);
  const offline = (project: ProjectId) =>
    projectWorkPage(
      environmentId,
      { projectId: project, query: "" },
      null,
      standing,
      arrangement,
      false,
    )
      .items.map((row) => row.threadId)
      .sort();
  expect(offline(other)).toEqual([direct.id, queued]);
  expect(offline(projectId)).not.toContain(direct.id);
  expect(offline(projectId)).not.toContain(queued);

  const index = workDependencyIndex(environmentId, chats, arrangement);
  expect(workBranches(index, root("root", direct.id, queued), [], false, mSource)).toMatchObject([
    { target: { environmentId, threadId: direct.id } },
    { target: { environmentId, threadId: host.id }, state: "queued" },
  ]);
});

it("does not reveal a hidden or foreign prerequisite and routes an unstarted launch to its lead", () => {
  const { chat, lead, owner, node, root, task } = waitFixture();
  const other = EnvironmentId.make("remote");
  const queued = ThreadId.make("queued");
  const ids = ["hidden", "archived", "absent", "deleted"].map((id) => ThreadId.make(id));
  const wait = root("root", ...ids, queued);
  const host = {
    ...owner,
    agents: ids.map((id) => node(id, task())),
    queue: [{ threadId: queued, title: "Queued work", queuedAt: lead.updatedAt, task: task() }],
  };
  const all = arrangeOrchestrators([
    [environmentId, { orchestrators: [host] }],
    [other, { orchestrators: [host] }],
  ]);
  const index = workDependencyIndex(
    environmentId,
    [
      lead,
      { ...chat("hidden"), lineage: { ...v2ThreadShell.lineage, sideChat: true } },
      { ...chat("archived"), archivedAt: lead.updatedAt },
      { ...chat("deleted"), deletedAt: lead.updatedAt },
      ...ids.map((id) => ({ ...chat(id, other), title: "Foreign title" })),
    ],
    all,
  );
  const rows = workBranches(index, wait, [], true, mSource);
  expect(rows).toHaveLength(5);
  for (const row of rows.slice(0, 4)) {
    expect(row).toMatchObject({
      title: "Unavailable prerequisite",
      target: null,
      state: "blocked",
      toggle: null,
      children: [],
    });
  }
  expect(rows[4]).toMatchObject({
    title: "Queued work",
    state: "queued",
    target: { environmentId, threadId: owner.threadId },
  });
  expect(workBranches(index, { ...wait, environmentId: other }, [], true, mSource)).toEqual([]);
});

it("joins launches to their own chats and keeps untracked chats on the right page", () => {
  const { lead, ownerThreadId, standing, arrangement, input } = workFixture();
  const queued = {
    threadId: ThreadId.make("a"),
    title: "Same title",
    projectId,
    ownerThreadId,
    updatedAt: lead.updatedAt,
    state: "queued",
    queuedLaunch: true,
  } as const;
  const nextCursor = { threadId: ThreadId.make("b"), updatedAt: lead.updatedAt };
  const first = projectWorkPage(
    environmentId,
    input,
    { items: [queued], nextCursor },
    standing,
    arrangement,
    false,
  ).items;
  expect(first.map((row) => row.threadId)).toEqual(["a", "b"]);
  expect(first[0]?.queuedLaunch).toBeUndefined();
  const second = projectWorkPage(
    environmentId,
    { ...input, cursor: nextCursor },
    { items: [{ ...queued, threadId: ThreadId.make("z") }], nextCursor: null },
    standing,
    arrangement,
    false,
  ).items;
  expect(second.map((row) => row.threadId)).toEqual(["c", "z"]);
});

it("keeps a managed chat in Needs you until its linked child approval resolves", () => {
  const { chat, lead, ownerThreadId, standing, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const request = { ...shell, pendingSubagentRequest: "approval" as const };
  const needsYou = { ...input, state: "needs-you" as const };
  const assigned = {
    ...arrangement.orchestrators[0]!,
    agents: [
      {
        ...agent("a", false),
        task: {
          nextAction: "Review the deployment",
          attempts: 0,
          evidence: [],
          outcome: "verified" as const,
          updatedAt: shell.updatedAt,
        },
      },
    ],
  };
  const managed = arrangeOrchestrators([[environmentId, { orchestrators: [assigned] }]]);
  const pending = projectStandings([request], managed.ownerByThreadKey);
  expect(
    projectWorkPage(environmentId, needsYou, empty, pending, managed, false).items,
  ).toMatchObject([{ threadId: shell.id, ownerThreadId: lead.id, task: assigned.agents[0]!.task }]);
  const linked = presentThreadShell(EnvironmentId.make("linked"), {
    ...v2ThreadShell,
    id: shell.id,
    delegatedFrom: { environmentId, threadId: shell.id, title: shell.title },
    status: "running",
    latestRunId: RunId.make("deploy"),
    activeRunId: RunId.make("deploy"),
    pendingRuntimeRequest: {
      kind: "permission",
      id: RuntimeRequestId.make("deploy"),
      createdAt: v2Now,
    },
  });
  const requests = createOrchestratorRequestRowsAtom({
    childThreadInputsAtom: () => Atom.make([linked]),
    quietThreadShellAtom: (ref) =>
      Atom.make(ref.environmentId === linked.environmentId ? linked : null),
    quietThreadAtom: () => Atom.make(null),
    pendingRequestsAtom: () => Atom.make(null),
    quietVisibleTurnItemsAtom: () => Atom.make([]),
  });
  expect(AtomRegistry.make().get(requests(request))).toMatchObject([
    {
      source: { environmentId: linked.environmentId, id: linked.id },
      status: { phase: "approval" },
    },
  ]);
  expect(AtomRegistry.make().get(requests(shell))).toEqual([]);
  const existing = {
    threadId: shell.id,
    ownerThreadId,
    title: shell.title,
    updatedAt: shell.updatedAt,
    projectId,
    state: "working" as const,
    stageLabel: "Testing",
  };
  const active = { items: [existing], nextCursor: null };
  expect(projectWorkPage(environmentId, input, active, pending, arrangement, false).items).toEqual([
    { ...existing, state: "needs-you" },
  ]);
  expect(
    projectWorkPage(environmentId, needsYou, empty, pending, arrangement, false).items,
  ).toMatchObject([{ threadId: shell.id, state: "needs-you" }]);
  expect(
    projectWorkPage(environmentId, needsYou, empty, standing, arrangement, false).items,
  ).toEqual([]);
  expect(
    projectWorkPage(
      environmentId,
      { ...input, state: "working" },
      active,
      pending,
      arrangement,
      false,
    ).items,
  ).toEqual([]);
});

it("agrees on completed chats, held runs and blocked launches across counts and filters", () => {
  const { chat, ownerThreadId, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const queuedChat = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: shell.id,
    projectId,
    status: "queued",
    latestRunId: RunId.make("queued"),
  });
  const done = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make("owned"),
    projectId,
    status: "completed",
    latestRunId: RunId.make("finished"),
  });
  const launch = { threadId: shell.id, title: shell.title, queuedAt: shell.updatedAt };
  const blocked = {
    ...launch,
    threadId: ThreadId.make("blocked"),
    task: {
      missingDependency: ThreadId.make("missing"),
      nextAction: "Restore prerequisite",
      attempts: 0,
      evidence: [],
      outcome: "verified" as const,
      updatedAt: shell.updatedAt,
    },
  };
  const host = {
    ...arrangement.orchestrators[0]!,
    agents: [agent("owned", false)],
    queue: [launch, blocked],
  };
  const managed = arrangeOrchestrators([[environmentId, { orchestrators: [host] }]]);
  const work = orchestratorWork(host, [queuedChat, done], managed, false);
  const queue = orchestratorQueue({ environmentId, threadId: ownerThreadId }, managed, work);
  expect(work.find((item) => item.chat.id === done.id)).toMatchObject({
    section: "history",
    state: "complete",
  });
  const groups = orchestratorWorkGroups(work, queue);
  expect(groups.ready).toEqual([]);
  expect(groups.progress).toEqual({ working: 0, queued: 1, waiting: 0, blocked: 1 });
  expect(orchestratorWorkGroups(work, queue, "queued").queued.map((row) => row.chat.id)).toEqual([
    shell.id,
  ]);
  expect(
    orchestratorWorkGroups(work, queue, "blocked").pending.blocked.map((row) => row.entry),
  ).toEqual([blocked]);
  const waiting = projectStandings([queuedChat], new Map());
  expect(
    projectWorkPage(
      environmentId,
      { ...input, state: "working" },
      empty,
      waiting,
      arrangement,
      false,
    ).items,
  ).toEqual([]);
  expect(
    projectWorkPage(environmentId, { ...input, state: "queued" }, null, waiting, arrangement, false)
      .items,
  ).toMatchObject([{ threadId: shell.id, state: "queued" }]);
  const held = {
    threadId: shell.id,
    ownerThreadId,
    projectId,
    title: shell.title,
    updatedAt: shell.updatedAt,
    state: "queued" as const,
    reason: "held" as const,
  };
  const page = { items: [held], nextCursor: null };
  expect(projectWorkPage(environmentId, input, page, waiting, arrangement, false).items).toEqual([
    held,
  ]);
});

it.each(["interrupted", "cancelled"] as const)(
  "keeps an unassigned %s chat in Stopped and History",
  (status) => {
    const { arrangement, input } = workFixture();
    const shell = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: ThreadId.make(status),
      projectId,
      latestRunId: RunId.make(status),
      status,
    });
    const work = orchestratorWork(arrangement.orchestrators[0]!, [shell], arrangement, false);
    expect(work).toMatchObject([{ section: "history" }]);
    expect(orchestratorWorkGroups(work).progress.blocked).toBe(0);
    const standing = projectStandings([shell], arrangement.ownerByThreadKey);
    const stopped = {
      threadId: shell.id,
      ownerThreadId: shell.id,
      projectId,
      title: shell.title,
      updatedAt: shell.updatedAt,
      state: "stopped" as const,
    };
    for (const page of [null, { items: [stopped], nextCursor: null }]) {
      const rows = (state: "stopped" | "blocked") =>
        projectWorkPage(environmentId, { ...input, state }, page, standing, arrangement, false)
          .items;
      expect(rows("stopped")).toMatchObject([{ threadId: shell.id, state: "stopped" }]);
      expect(rows("blocked")).toEqual([]);
    }
  },
);

it("retains the lead's own approval offline and excludes routine coordination after resolution", () => {
  const { lead, arrangement, input } = workFixture();
  const running = {
    ...v2ThreadShell,
    id: lead.id,
    projectId,
    status: "running" as const,
    activeRunId: RunId.make("run"),
    latestRunId: RunId.make("run"),
  };
  const offline = (shell: typeof v2ThreadShell) => {
    const standing = projectStandings(
      [presentThreadShell(environmentId, shell)],
      arrangement.ownerByThreadKey,
    );
    return projectWorkPage(environmentId, input, null, standing, arrangement, false).items;
  };
  expect(
    offline({
      ...running,
      pendingRuntimeRequest: {
        kind: "permission",
        id: RuntimeRequestId.make("approval"),
        createdAt: v2Now,
      },
    }),
  ).toMatchObject([{ threadId: lead.id, state: "needs-you" }]);
  expect(offline(running)).toEqual([]);
});

it("replaces an unsent row with sending and then the live task within its environment", () => {
  const { chat, ownerThreadId, standing, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const existing = {
    threadId: shell.id,
    ownerThreadId,
    title: shell.title,
    updatedAt: shell.updatedAt,
    projectId,
    state: "working" as const,
  };
  const active = { items: [existing], nextCursor: null };
  const unsent = {
    environmentId,
    projectId,
    threadId: shell.id,
    title: shell.title,
    createdAt: shell.createdAt,
    phase: "unsent" as const,
  };
  const sending = { ...unsent, phase: "sending" as const };
  const foreign = { ...sending, environmentId: EnvironmentId.make("other") };
  const outbox = [unsent, sending, unsent];
  expect(
    projectWorkPage(environmentId, input, empty, new Map(), arrangement, false, [unsent, foreign])
      .items,
  ).toMatchObject([{ threadId: shell.id, creation: "unsent" }]);
  expect(
    projectWorkPage(environmentId, input, empty, new Map(), arrangement, false, outbox).items,
  ).toMatchObject([{ threadId: shell.id, creation: "sending" }]);
  expect(
    projectWorkPage(environmentId, input, active, standing, arrangement, false, outbox).items[0],
  ).toEqual(existing);
  expect(
    projectWorkPage(
      environmentId,
      { ...input, state: "queued" },
      empty,
      new Map(),
      arrangement,
      false,
      outbox,
    ).items,
  ).toEqual([]);
});

it("keeps one sending row working through a late idle shell until the first run", () => {
  const { chat, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const sending = {
    environmentId,
    projectId,
    threadId: shell.id,
    title: shell.title,
    createdAt: shell.createdAt,
    phase: "sending" as const,
  };
  const idle = { ...v2ThreadShell, projectId, id: shell.id };
  const run = RunId.make("first");
  const running = { ...idle, status: "running" as const, latestRunId: run, activeRunId: run };
  const completed = { ...idle, status: "completed" as const, latestRunId: run };
  const rows = (threads: Array<typeof v2ThreadShell>, state: "working" | "complete") => {
    const standing = projectStandings(
      threads.map((thread) => presentThreadShell(environmentId, thread)),
      arrangement.ownerByThreadKey,
    );
    return projectWorkPage(
      environmentId,
      { ...input, state },
      empty,
      standing,
      arrangement,
      false,
      [sending],
    ).items;
  };
  for (const threads of [[], [idle], [running]]) {
    expect(rows(threads, "working")).toMatchObject([{ threadId: shell.id, state: "working" }]);
  }
  expect(rows([completed], "working")).toEqual([]);
  expect(rows([completed], "complete")).toMatchObject([{ threadId: shell.id, state: "complete" }]);

  const snapshot = { snapshotSequence: 42, threads: [] };
  expect(awaitingFirstRun(sending, environmentId, null, 42)).toBe(true);
  expect(awaitingFirstRun(sending, environmentId, snapshot, 43)).toBe(true);
  expect(awaitingFirstRun(sending, environmentId, snapshot, undefined)).toBe(true);
  expect(awaitingFirstRun(sending, environmentId, { ...snapshot, threads: [idle] }, 42)).toBe(true);
  expect(awaitingFirstRun(sending, environmentId, { ...snapshot, threads: [running] }, 42)).toBe(
    false,
  );
  expect(awaitingFirstRun(sending, environmentId, snapshot, 42)).toBe(false);
  expect(awaitingFirstRun(sending, null, null, undefined)).toBe(false);
  const remote = { ...snapshot, threads: [completed] };
  expect(awaitingFirstRun(sending, EnvironmentId.make("other"), remote, 42)).toBe(true);
});

it("remembers delivered creations across a 40-row cursor while the shell is missing", () => {
  const { chat, ownerThreadId, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const sending = {
    environmentId,
    projectId,
    threadId: shell.id,
    title: shell.title,
    createdAt: shell.createdAt,
    phase: "sending" as const,
  };
  const other = { ...sending, threadId: ThreadId.make("b"), phase: "unsent" as const };
  const items = Array.from({ length: 40 }, (_, index) => ({
    threadId: index === 0 ? shell.id : ThreadId.make("row-" + index.toString().padStart(2, "0")),
    updatedAt: "2026-06-24T12:00:00.000Z",
    title: shell.title,
    ownerThreadId,
    projectId,
    state: "complete" as const,
  }));
  const tail = items[39]!;
  const page = { items, nextCursor: { updatedAt: tail.updatedAt, threadId: tail.threadId } };
  const first = projectWorkPage(environmentId, input, page, new Map(), arrangement, false, [
    sending,
    other,
  ]);
  const cursor = first.nextCursor!;
  const { acknowledged } = first;
  expect(acknowledged.size).toBe(1);
  const second = projectWorkPage(
    environmentId,
    { ...input, cursor },
    empty,
    new Map(),
    arrangement,
    false,
    [sending, other],
    acknowledged,
  );
  expect(first.items).toEqual(items);
  expect(second.items).toMatchObject([{ threadId: other.threadId, creation: "unsent" }]);
  const back = projectWorkPage(
    environmentId,
    input,
    page,
    new Map(),
    arrangement,
    false,
    [sending, other],
    second.acknowledged,
  );
  expect(back.items).toEqual(items);
  const working = projectWorkPage(
    environmentId,
    { ...input, state: "working" },
    empty,
    new Map(),
    arrangement,
    false,
    [sending],
    back.acknowledged,
  );
  expect(working.items).toEqual([]);
  const search = projectWorkPage(
    environmentId,
    { ...input, query: shell.title },
    empty,
    new Map(),
    arrangement,
    false,
    [sending],
    working.acknowledged,
  );
  expect(search.items).toEqual([]);
  expect(search.acknowledged).toBe(acknowledged);
  const idle = projectStandings([shell], new Map());
  const offline = projectWorkPage(
    environmentId,
    input,
    null,
    idle,
    arrangement,
    false,
    [sending],
    search.acknowledged,
  );
  expect(offline.items).toEqual([items[0]]);
  const all = projectWorkPage(
    environmentId,
    input,
    page,
    idle,
    arrangement,
    false,
    [sending],
    offline.acknowledged,
  );
  expect(all.items).toEqual(items);
  const retired = projectWorkPage(
    environmentId,
    input,
    null,
    idle,
    arrangement,
    false,
    [],
    all.acknowledged,
  );
  expect(retired.acknowledged.size).toBe(0);
  expect(retired.items).toMatchObject([{ threadId: shell.id, chatOnly: "idle" }]);
  const remote = EnvironmentId.make("other");
  expect(
    projectWorkPage(
      remote,
      { ...input, cursor },
      empty,
      new Map(),
      arrangement,
      false,
      [{ ...sending, environmentId: remote }],
      acknowledged,
    ).items,
  ).toMatchObject([{ threadId: shell.id, creation: "sending" }]);
});

it.each(["missing", "idle"] as const)(
  "keeps the newer receipt through inspector Back and a stale Working page with a %s shell",
  (arrival) => {
    const { chat, ownerThreadId, arrangement, input, empty } = workFixture();
    const shell = chat("a");
    const project = { environmentId, projectId };
    const creation = {
      ...project,
      threadId: shell.id,
      title: shell.title,
      createdAt: shell.createdAt,
      phase: "sending" as const,
    };
    const working = { ...input, state: "working" as const };
    const first = {
      projectId,
      ownerThreadId,
      threadId: shell.id,
      title: shell.title,
      state: "working" as const,
      updatedAt: "2026-06-21T12:00:00.000Z",
    };
    const other = { ...first, threadId: ThreadId.make("b") };
    const complete = {
      ...first,
      state: "complete" as const,
      updatedAt: "2026-06-22T12:00:00.000Z",
    };
    const cached = { items: [first, other], nextCursor: null };
    const active = projectWorkPage(environmentId, working, cached, new Map(), arrangement, false, [
      creation,
    ]);
    const all = projectWorkPage(
      environmentId,
      input,
      { items: [complete], nextCursor: null },
      new Map(),
      arrangement,
      false,
      [creation],
      active.acknowledged,
    );
    expect(all.items).toEqual([complete]);
    const standing = projectStandings(arrival === "idle" ? [shell] : [], new Map());
    const filtered = projectWorkPage(
      environmentId,
      working,
      { items: [other], nextCursor: null },
      standing,
      arrangement,
      false,
      [creation],
      all.acknowledged,
    );
    expect(filtered.items).toEqual([other]);

    // Only the route remains mounted while the other row is in the inspector.
    const retained = retainProjectWorkReceipts(
      filtered.acknowledged,
      project,
      (ref) => ref.environmentId === environmentId && ref.threadId === shell.id,
    );
    expect(retained).toBe(all.acknowledged);
    const back = projectWorkPage(
      environmentId,
      working,
      cached,
      standing,
      arrangement,
      false,
      [creation],
      retained,
    );
    expect(back.items).toEqual([other]);
    expect(back.acknowledged).toBe(retained);
    const refreshed = projectWorkPage(
      environmentId,
      working,
      empty,
      standing,
      arrangement,
      false,
      [creation],
      back.acknowledged,
    );
    expect(refreshed.items).toEqual([]);
    const offline = projectWorkPage(
      environmentId,
      working,
      null,
      standing,
      arrangement,
      false,
      [creation],
      refreshed.acknowledged,
    );
    expect(offline.items).toEqual([]);
    expect(
      projectWorkPage(
        environmentId,
        input,
        null,
        standing,
        arrangement,
        false,
        [creation],
        offline.acknowledged,
      ).items,
    ).toEqual([complete]);

    const remote = EnvironmentId.make("other");
    expect(
      projectWorkPage(
        remote,
        working,
        cached,
        new Map(),
        arrangement,
        false,
        [{ ...creation, environmentId: remote }],
        retained,
      ).items,
    ).toEqual([first, other]);
    const remoteStanding = projectStandings(
      arrival === "idle" ? [chat("a", remote)] : [],
      new Map(),
    );
    expect(
      projectWorkPage(
        remote,
        working,
        empty,
        remoteStanding,
        arrangement,
        false,
        [{ ...creation, environmentId: remote }],
        retained,
      ).items,
    ).toMatchObject([{ threadId: shell.id, state: "working" }]);
    expect(
      retainProjectWorkReceipts(retained, { ...project, environmentId: remote }, () => true).size,
    ).toBe(0);
    expect(
      retainProjectWorkReceipts(
        retained,
        { ...project, projectId: ProjectId.make("other") },
        () => true,
      ).size,
    ).toBe(0);
    expect(retainProjectWorkReceipts(retained, null, () => true).size).toBe(0);
    expect(retainProjectWorkReceipts(retained, project, () => false).size).toBe(0);

    const newer = { ...first, updatedAt: "2026-06-23T12:00:00.000Z" };
    const run = RunId.make("second");
    const started = DateTime.makeUnsafe(newer.updatedAt);
    const running = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: shell.id,
      projectId,
      status: "running",
      activeRunId: run,
      latestRunId: run,
      updatedAt: started,
      latestRunStartedAt: started,
    });
    expect(
      projectWorkPage(
        environmentId,
        working,
        empty,
        projectStandings([running], new Map()),
        arrangement,
        false,
        [creation],
        retained,
      ).items,
    ).toMatchObject([{ threadId: shell.id, state: "working" }]);
    const resumed = projectWorkPage(
      environmentId,
      working,
      { items: [newer], nextCursor: null },
      standing,
      arrangement,
      false,
      [creation],
      retained,
    );
    expect(resumed.items).toEqual([newer]);
    expect(resumed.acknowledged.get(key("a"))?.row).toEqual(newer);
  },
);

it("uses query freshness in both directions on tied task timestamps and admits a later live run", () => {
  const { chat, ownerThreadId, arrangement, input, empty } = workFixture();
  const shell = chat("a");
  const creation = {
    environmentId,
    projectId,
    threadId: shell.id,
    title: shell.title,
    createdAt: shell.createdAt,
    phase: "sending" as const,
  };
  const working = { ...input, state: "working" as const };
  const first = {
    projectId,
    ownerThreadId,
    threadId: shell.id,
    title: shell.title,
    state: "working" as const,
    updatedAt: "2026-06-22T12:00:00.000Z",
  };
  const complete = { ...first, state: "complete" as const };
  const cached = AsyncResult.success({ items: [first], nextCursor: null }, { timestamp: 10 });
  const all = AsyncResult.success({ items: [complete], nextCursor: null }, { timestamp: 20 });
  const idle = projectStandings([shell], new Map());
  const read = (
    filter: typeof working | typeof input,
    result: AsyncResult.AsyncResult<ProjectTaskPage, unknown>,
    previous?: ProjectWorkReceipts,
  ) =>
    projectWorkPage(
      environmentId,
      filter,
      selectEnvironmentQueryData(result),
      idle,
      arrangement,
      false,
      [creation],
      previous,
      selectEnvironmentQueryTimestamp(result),
    );
  const active = read(working, cached);
  expect(active.items).toEqual([first]);
  const done = read(input, all, active.acknowledged);
  expect(done.items).toEqual([complete]);
  expect(done.acknowledged.get(key("a"))).toEqual({ row: complete, receivedAt: 20 });

  const revalidating = AsyncResult.waiting(cached);
  expect(selectEnvironmentQueryTimestamp(revalidating)).toBe(10);
  const back = read(working, revalidating, done.acknowledged);
  expect(back.items).toEqual([]);
  expect(back.acknowledged).toBe(done.acknowledged);
  const refresh = read(working, AsyncResult.success(empty, { timestamp: 30 }), back.acknowledged);
  expect(refresh.items).toEqual([]);
  expect(refresh.acknowledged).toBe(done.acknowledged);
  const disconnected = AsyncResult.initial<never>();
  const offline = read(working, disconnected, refresh.acknowledged);
  expect(offline.items).toEqual([]);
  expect(offline.acknowledged).toBe(done.acknowledged);
  expect(read(input, disconnected, offline.acknowledged).items).toEqual([complete]);

  // The query can reuse the original Working object for a genuinely fresh response.
  const fresh = AsyncResult.success(cached.value, { timestamp: 40 });
  const reopened = read(working, fresh, offline.acknowledged);
  expect(reopened.items).toEqual([first]);
  expect(reopened.acknowledged.get(key("a"))).toEqual({ row: first, receivedAt: 40 });
  const failed = AsyncResult.fail("offline", { previousSuccess: Option.some(all) });
  expect(selectEnvironmentQueryTimestamp(failed)).toBe(20);
  const retry = read(input, failed, reopened.acknowledged);
  expect(retry.items).toEqual([first]);
  expect(retry.acknowledged).toBe(reopened.acknowledged);
  expect(read(working, disconnected, retry.acknowledged).items).toEqual([first]);

  const run = RunId.make("later");
  const started = DateTime.makeUnsafe("2026-06-22T12:00:00.001Z");
  const running = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: shell.id,
    projectId,
    status: "running",
    activeRunId: run,
    latestRunId: run,
    updatedAt: started,
    latestRunStartedAt: started,
  });
  const resumed = projectWorkPage(
    environmentId,
    working,
    null,
    projectStandings([running], new Map()),
    arrangement,
    false,
    [creation],
    offline.acknowledged,
  );
  expect(resumed.items).toMatchObject([
    { threadId: shell.id, state: "working", updatedAt: running.updatedAt },
  ]);
  expect(resumed.items[0]).not.toHaveProperty("creation");
});

it("paginates a thousand idle chats without a server cursor", () => {
  const { chat, arrangement, input, empty } = workFixture();
  const many = projectStandings(
    Array.from({ length: 1000 }, (_, i) => chat(String(i).padStart(4, "0"))),
    arrangement.ownerByThreadKey,
  );
  const ids = new Set<ThreadId>();
  let page = projectWorkPage(environmentId, input, empty, many, arrangement, false);
  for (let i = 0; i < 25; i++) {
    expect(page.items).toHaveLength(40);
    for (const item of page.items) ids.add(item.threadId);
    if (!page.nextCursor) break;
    page = projectWorkPage(
      environmentId,
      { ...input, cursor: page.nextCursor },
      empty,
      many,
      arrangement,
      false,
    );
  }
  expect(ids.size).toBe(1000);
  expect(page.nextCursor).toBeNull();
});

it("shows the actual task stage alongside delivery evidence and the outstanding goal", () => {
  const item = {
    threadId: ThreadId.make("item"),
    ownerThreadId: ThreadId.make("lead"),
    projectId,
    title: "Staged release",
    updatedAt: "2026-12-15T12:00:00.000Z",
    state: "ready",
    stage: "testing",
    delivery: "implemented",
    task: {
      outcome: "confirmed",
      target: "Phone",
      nextAction: "Verify on Phone",
      attempts: 0,
      evidence: [],
      updatedAt: "2026-12-15T12:00:00.000Z",
    },
    reason: "install",
  } as const;
  expect(projectTaskDetails(item, mSource)).toEqual([
    "Testing",
    "Implemented",
    "Goal: Confirmed on Phone",
    "Awaiting installation",
  ]);
  expect(
    projectTaskDetails(
      { ...item, state: "blocked", reason: "checks", checksUnreported: true },
      mSource,
    ),
  ).toContain("Checks no longer reported");
  const plain = {
    threadId: item.threadId,
    ownerThreadId: item.ownerThreadId,
    projectId,
    title: item.title,
    updatedAt: item.updatedAt,
  };
  expect(projectTaskDetails({ ...plain, state: "complete", stage: "done" }, mSource)).toEqual([]);
  expect(
    projectTaskDetails({ ...plain, state: "complete", stage: "done", delivery: "merged" }, mSource),
  ).toEqual(["Merged"]);
  expect(projectTaskStateLabel("archived", mSource)).toBe("Archived");
  expect(projectTaskStateLabel("stopped", mSource)).toBe("Stopped");
});
