import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestratorList,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { DateTime } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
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
  orchestratorWork,
  orchestratorWorkGroups,
  orchestratorInbox,
  matchesOrchestratorWork,
  ownThreadPullRequests,
  type ProjectStanding,
  type ProjectWait,
  projectRowStatus,
  projectTaskDetails,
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
    orchestratorCatchUpLabel(host, threads, new Map(), "2026-12-08T14:00:00.000Z", mFallback),
  ).toBe("Since you last read: 1 merged · 0 running · 0 failed");
  expect(orchestratorCatchUpLabel(host, threads, new Map(), at, mFallback)).toBeNull();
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
  const standing = {
    chats: { "needs-you": [], working: [], idle: [ci, review, approval], failed: [] },
    lastActiveAt: null,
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
  expect(orchestratorChatStatusLabel(orchestratorChatStatus(ci), mFallback)).toBe(
    "CI · 2 checks pending",
  );
  expect(orchestratorChatStatus(review).phase).toBe("review");
  expect(orchestratorChatStatusDetail(orchestratorChatStatus(host))).toBe(
    "Sign in to the release registry.",
  );
  expect(orchestratorChatStatusDetail(orchestratorChatStatus(approval))).toBe("Release deploy");

  const label = (rows: ReadonlyArray<EnvironmentThreadShell>, parent = host) =>
    orchestratorProjectActivityLabel(
      orchestratorHubChats({ ...standing, chats: { ...standing.chats, idle: rows } }, parent, true)
        .working,
      mFallback,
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
      thread("orchestrator:a"),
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
  expect(taskChipStageLabel(stage, "Working", mFallback)).toBe("Quality check");
  expect(taskChipStageLabel(stage, "Quality check", mFallback)).toBeNull();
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
  });

  expect(orchestratorAgentState(agent("awaiting-merge", false), awaitingMerge)).toBe("working");
  expect(isChatRunning(awaitingMerge)).toBe(false);
  expect(orchestratorCatchUpLabel(done, [running, awaitingMerge], new Map(), at, mFallback)).toBe(
    "Since you last read: 0 merged · 1 running · 0 failed",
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
  ).toEqual({ kind: "working", count: 2 });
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
    projectWaitingLabel({ kind: "waiting", count, wait }, mFallback);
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
  expect(row([], shell("orchestrator:own", { status: "running" })).row).toEqual({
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
  expect(orchestratorNeedsYouCount(2, mFallback, 1)).toBe("2 requests need you");
  expect(orchestratorNeedsYouCount(2, mFallback, 2)).toBe("2 chats need you");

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
    expect(projectWaitingExactLabel(status, mFallback)).toBe(
      `Wakes ${format({ dateStyle: "full", timeStyle: "short" })}`,
    );
    expect(projectWaitingLabel(status, mFallback, "dated")).toBe(
      `Wakes ${format({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
    );
    expect(
      projectWaitingExactLabel(
        { kind: "waiting", count: 1, wait: { wakeAt: local(1, 12) } },
        mFallback,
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
  expect(projectTaskDetails(item, mFallback)).toEqual([
    "Testing",
    "Implemented",
    "Goal: Confirmed on Phone",
    "Awaiting installation",
  ]);
  const plain = {
    threadId: item.threadId,
    ownerThreadId: item.ownerThreadId,
    projectId,
    title: item.title,
    updatedAt: item.updatedAt,
  };
  expect(projectTaskDetails({ ...plain, state: "complete", stage: "done" }, mFallback)).toEqual([]);
  expect(
    projectTaskDetails(
      { ...plain, state: "complete", stage: "done", delivery: "merged" },
      mFallback,
    ),
  ).toEqual(["Merged"]);
  expect(projectTaskStateLabel("archived", mFallback)).toBe("Archived");
  expect(projectTaskStateLabel("stopped", mFallback)).toBe("Stopped");
});
