import "~/index.css";

import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { type AuthEnvironmentScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type Orchestrator,
  type OrchestratorContextFile,
  OrchestratorError,
  type OrchestratorFileContent,
  type OrchestratorHistoryItem,
  type OrchestratorList,
} from "@t3tools/contracts/orchestrators";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { PreviewSessionLookupError, type PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { readThreadPreviewState } from "../../previewStateStore";
import { ensureLocalApi } from "../../localApi";
import { decisionInboxOpen, openDecisionInbox } from "../../state/questionInbox";
import { DecisionInbox } from "../inbox/DecisionInbox";
import { ToastProvider } from "../ui/toast";
import { act, render, stubGlobal } from "../../../test/render";
import {
  connectTestEnvironment,
  liveValue,
  pendingAnswer,
  type RpcAnswer,
  threadProjection,
  threadShell,
} from "../../../test/testEnvironment";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { useRequestTimelineJump } from "../chat/requestTimelineJump";
import { goalNowItem } from "../chat/ThreadActivityBanners";
import { OrchestratorComposerActivity } from "./OrchestratorComposerActivity";
import { OrchestratorContext } from "./OrchestratorContext";
import { OrchestratorPanel } from "./OrchestratorPanel";
import ProjectTasksPanel from "./ProjectTasksPanel";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { NextActions } from "./NextActions";
import { OrchestratorStanding } from "./OrchestratorStanding";
import { ThreadOrchestratorButton } from "./ThreadOrchestratorButton";

const projectId = ProjectId.make("project-1");
const orchestratorThreadId = ThreadId.make("orchestrator:1");
const globalThreadId = ThreadId.make("orchestrator:global:1");
const ASKED_AT = DateTime.makeUnsafe("2026-12-08T14:30:00.000Z");

const host = threadShell({ id: orchestratorThreadId, projectId, title: "Server orchestrator" });
const waitingAgent = threadShell({
  id: ThreadId.make("agent-waiting"),
  projectId,
  title: "Clarify caching strategy",
  stage: "planning",
  branch: "feat/cache-strategy",
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("caching-question"),
    kind: "user_input",
    createdAt: ASKED_AT,
  },
});
const idleAgent = threadShell({
  id: ThreadId.make("agent-idle"),
  projectId,
  title: "Audit right panel tabs",
  branch: "feat/right-panel",
  pullRequests: [
    {
      host: "github.com",
      repository: "acme/t3code",
      number: 108,
      url: "https://github.com/acme/t3code/pull/108",
      source: "created",
      linkedAt: "2026-12-08T14:00:00.000Z",
      snapshot: {
        state: "open",
        title: "Audit right panel tabs",
        headBranch: "feat/right-panel",
        baseBranch: "main",
        isDraft: false,
        updatedAt: "2026-12-08T14:30:00.000Z",
        syncedAt: "2026-12-08T14:30:00.000Z",
      },
      stack: null,
    },
  ],
});
const otherProjectChat = threadShell({
  id: ThreadId.make("other-idle"),
  projectId,
  title: "Scratch investigation",
});
const projectThreads = [host, waitingAgent, idleAgent, otherProjectChat];

function makeOwner(idleAddedBy: "user" | "orchestrator" = "user"): Orchestrator {
  return {
    threadId: orchestratorThreadId,
    projectId,
    title: "Server orchestrator",
    createdAt: "2026-12-08T12:00:00.000Z",
    agents: [
      {
        threadId: waitingAgent.id,
        projectId,
        title: waitingAgent.title,
        addedBy: "orchestrator",
        settled: false,
      },
      {
        threadId: idleAgent.id,
        projectId,
        title: idleAgent.title,
        addedBy: idleAddedBy,
        settled: false,
      },
    ],
    olderAgentCount: 0,
    contextUpdatedAt: null,
  };
}

const NOTES: OrchestratorFileContent = { text: "# Notes\n\nInitial content", version: "v1" };
const contextFiles: ReadonlyArray<OrchestratorContextFile> = [
  { path: "notes.md", size: 25, updatedAt: "2026-12-08T15:00:00.000Z" },
  { path: "workflows/verify.md", size: 40, updatedAt: "2026-12-08T14:55:00.000Z" },
];

interface WorkspaceOptions {
  readonly previewOpen?: RpcAnswer<typeof WS_METHODS.previewOpen>;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly list?: OrchestratorList;
  readonly taskPage?: RpcAnswer<typeof WS_METHODS.orchestratorsProjectTasks>;
  readonly overview?: RpcAnswer<typeof WS_METHODS.orchestratorsWorkOverview>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** The threads whose detail the server has, such as open questions and plans. */
  readonly details?: ReadonlyArray<OrchestrationV2ThreadProjection>;
  readonly history?: ReadonlyArray<OrchestratorHistoryItem>;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
}

/** An environment whose server runs orchestrators, with a shared context folder on its disk. */
async function connectWorkspace({
  list: initialList = { orchestrators: [makeOwner()] },
  threads = projectThreads,
  projects = [],
  previewOpen,
  taskPage,
  overview,
  details = [],
  history: historyItems = [],
  scopes,
}: WorkspaceOptions = {}) {
  const list = liveValue(initialList);
  const threadDetails = new Map(
    details.map((detail) => [detail.thread.id, liveValue<OrchestrationV2ThreadProjection>(detail)]),
  );
  let sequence = 0;
  const disk = { files: contextFiles, notes: NOTES as OrchestratorFileContent | null };
  const dispatch = vi.fn<RpcAnswer<typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand>>(() =>
    Effect.succeed({ sequence: 0 }),
  );
  const history = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsHistory>>(() =>
    Effect.succeed({ items: [...historyItems], nextOffset: null }),
  );
  const context = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsContext>>(() =>
    Effect.succeed({ directory: "/tmp/orchestrators/project-1", files: [...disk.files] }),
  );
  const readFile = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsReadFile>>(() =>
    disk.notes === null
      ? Effect.fail(new OrchestratorError({ message: "This file no longer exists." }))
      : Effect.succeed(disk.notes),
  );
  const writeFile = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsWriteFile>>(() =>
    Effect.succeed({ version: "v2" }),
  );
  const setAgent = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsSetAgent>>(() => Effect.void);
  const setAgentLimit = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsSetAgentLimit>>(
    () => Effect.void,
  );
  const environment = await connectTestEnvironment({
    capabilities: {
      orchestrators: true,
      issues: projects.length > 0,
      serverBrowser: previewOpen !== undefined,
    },
    projects,
    threads,
    ...(scopes ? { scopes } : {}),
    answers: {
      ...(previewOpen ? { [WS_METHODS.previewOpen]: previewOpen } : {}),
      [WS_METHODS.orchestratorsSubscribe]: () => list.changes,
      [WS_METHODS.orchestratorsHistory]: history,
      ...(taskPage ? { [WS_METHODS.orchestratorsProjectTasks]: taskPage } : {}),
      ...(overview ? { [WS_METHODS.orchestratorsWorkOverview]: overview } : {}),
      [WS_METHODS.orchestratorsContext]: context,
      [WS_METHODS.orchestratorsReadFile]: readFile,
      [WS_METHODS.orchestratorsWriteFile]: writeFile,
      [WS_METHODS.orchestratorsSetAgent]: setAgent,
      [WS_METHODS.orchestratorsSetAgentLimit]: setAgentLimit,
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: dispatch,
      [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: ({ threadId }) =>
        (threadDetails.get(threadId)?.changes ?? Stream.never).pipe(
          Stream.flatMap((projection) =>
            Stream.make(
              { kind: "snapshot" as const, snapshotSequence: ++sequence, projection },
              { kind: "synchronized" as const },
            ),
          ),
        ),
    },
  });
  const { environmentId } = environment;
  const orchestratorRef = scopeThreadRef(environmentId, orchestratorThreadId);
  const listed = orchestratorEnvironment.isListedOrchestratorAtom(orchestratorRef);
  const unmount = appAtomRegistry.mount(listed);
  /** Sends the orchestrators the server lists, once the app has the change. */
  const publishList = async (next: OrchestratorList) => {
    list.set(next);
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(listed)).toBe(
        next.orchestrators.some(({ threadId }) => threadId === orchestratorThreadId),
      ),
    );
  };
  await publishList(initialList);
  return {
    environmentId,
    orchestratorRef,
    projectRef: scopeProjectRef(environmentId, projectId),
    publishList,
    publishThreads: environment.publishThreads,
    publishDetail: (detail: OrchestrationV2ThreadProjection) =>
      threadDetails.get(detail.thread.id)!.set(detail),
    /** Another agent or client changes the folder, and the list says so. Null deletes notes.md. */
    changeNotes: (notes: OrchestratorFileContent | null, at: string) => {
      disk.notes = notes;
      disk.files = contextFiles.flatMap((file) =>
        file.path !== "notes.md" ? [file] : notes ? [{ ...file, updatedAt: at }] : [],
      );
      const current = list.get()!;
      list.set({
        ...current,
        orchestrators: current.orchestrators.map((owner) => ({ ...owner, contextUpdatedAt: at })),
      });
    },
    dispatched: (type: OrchestrationV2Command["type"]) =>
      dispatch.mock.calls.flatMap(([command]) => (command.type === type ? [command] : [])),
    dispatch,
    history,
    context,
    readFile,
    writeFile,
    setAgent,
    setAgentLimit,
    [Symbol.asyncDispose]: async () => {
      unmount();
      await environment[Symbol.asyncDispose]();
    },
  };
}

const inApp = (children: ReactNode) => (
  <AppAtomRegistryProvider>{children}</AppAtomRegistryProvider>
);

const turnItemBase = (id: string, threadId: ThreadId, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "waiting" as const,
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: ASKED_AT,
});

/** The orchestrator's chat while it asks `questions` on decision cards. */
function askingDecisions(
  questions: ReadonlyArray<string>,
  approval = false,
  links = [{ label: "#108", url: "https://github.com/acme/t3code/pull/108" }],
): OrchestrationV2ThreadProjection {
  const request = (id: string) => ({
    id: RuntimeRequestId.make(id),
    nodeId: NodeId.make(`node:${id}`),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending" as const,
    responseCapability: { type: "message" as const },
    createdAt: ASKED_AT,
    resolvedAt: null,
  });
  return threadProjection(host, {
    runtimeRequests: [
      ...questions.map((question) => ({
        ...request(question),
        kind: "user_input" as const,
        orchestratorDecision: true as const,
      })),
      ...(approval
        ? [
            {
              ...request("release-approval"),
              kind: "command" as const,
              responseCapability: {
                type: "live" as const,
                providerSessionId: ProviderSessionId.make("session"),
              },
            },
          ]
        : []),
    ],
    turnItems: questions.map((question, index) => ({
      ...turnItemBase(question, host.id, index),
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(question),
      questions: [
        {
          id: "choice",
          header: "Release",
          question,
          options: [{ label: "Wait", description: "Check again later" }],
        },
      ],
      responseMode: "message" as const,
      decisionCard: {
        recommended: "Wait",
        links,
      },
    })),
  });
}

/** The orchestrator's entry in the thread list while `count` decisions are open. */
const hostAsking = (count: number): OrchestrationV2ThreadShell => ({
  ...host,
  pendingDecisionCount: count,
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("Release now?"),
    kind: "user_input",
    createdAt: ASKED_AT,
    orchestratorDecision: true,
  },
});

const rejected = () =>
  new OrchestrationV2DispatchCommandError({
    commandId: CommandId.make("rejected"),
    commandType: "rejected",
    message: "Retry",
  });

describe("OrchestratorWorkspace", () => {
  it("updates dependencies while the server page stays fixed and the root shell is absent", async () => {
    const owner = makeOwner("orchestrator");
    const rootId = ThreadId.make("delayed");
    const task = {
      outcome: "verified",
      nextAction: "Verify",
      attempts: 0,
      evidence: [],
      updatedAt: owner.createdAt,
    } as const;
    const arrange = (...dependsOn: ThreadId[]): OrchestratorList => ({
      global: null,
      orchestrators: [
        {
          ...owner,
          agents: [
            ...owner.agents.map((agent) => ({ ...agent, task })),
            {
              ...owner.agents[0]!,
              threadId: rootId,
              title: "Delayed",
              task: { ...task, dependsOn },
            },
          ],
        },
      ],
    });
    const taskPage = Effect.succeed({
      items: [
        {
          projectId,
          threadId: rootId,
          ownerThreadId: owner.threadId,
          title: "Delayed",
          state: "waiting" as const,
          updatedAt: owner.createdAt,
          task,
        },
      ],
      nextCursor: null,
    });
    await using workspace = await connectWorkspace({ list: arrange(), taskPage: () => taskPage });
    await using screen = await render(
      inApp(
        <ProjectTasksPanel
          projectRef={workspace.projectRef}
          threadRef={workspace.orchestratorRef}
        />,
      ),
    );
    const heading = screen.getByRole("list", { name: "Waiting on" });
    const first = heading.getByRole("link", { name: `Open prerequisite ${idleAgent.title}` });
    const second = heading.getByRole("link", { name: `Open prerequisite ${waitingAgent.title}` });
    await userEvent.click(screen.getByRole("button", { name: /^Waiting 2/ }));
    await userEvent.click(screen.getByRole("button", { name: /Delayed/ }));
    await expect.element(heading).not.toBeInTheDocument();
    await workspace.publishList(arrange(idleAgent.id, waitingAgent.id));
    await expect.element(first).toBeVisible();
    await expect.element(second).toBeVisible();
    workspace.publishThreads([host, waitingAgent, otherProjectChat]);
    await expect.element(first).not.toBeInTheDocument();
    await expect.element(heading.getByText("Unavailable prerequisite")).toBeVisible();
    await expect.element(second).toBeVisible();
    workspace.publishThreads(projectThreads);
    await expect.element(first).toBeVisible();
    await workspace.publishList(arrange(waitingAgent.id));
    await expect.element(first).not.toBeInTheDocument();
    await expect.element(second).toBeVisible();
    await workspace.publishList(arrange());
    await expect.element(heading).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "reveals a plan in its desktop window (via panel: %s)",
    async (viaPanel) => {
      await page.viewport(1280, 800);
      const itemId = TurnItemId.make("waiting-plan");
      const planId = PlanId.make("caching-plan");
      const planning = threadShell({
        ...waitingAgent,
        interactionMode: "plan",
        hasActionableProposedPlan: true,
        pendingRuntimeRequest: null,
      });
      const planItem = {
        ...turnItemBase(itemId, planning.id, 0),
        status: "completed" as const,
        type: "proposed_plan" as const,
        planId,
        markdown: "# Cache by project",
        streaming: false,
      };
      await using workspace = await connectWorkspace({
        threads: [host, planning, idleAgent, otherProjectChat],
        details: [
          threadProjection(planning, {
            plans: [
              {
                id: planId,
                threadId: planning.id,
                runId: null,
                nodeId: NodeId.make("plan-node"),
                status: "active",
                kind: "proposed_plan",
                markdown: planItem.markdown,
              },
            ],
            turnItems: [planItem],
            visibleTurnItems: [
              {
                position: 0,
                visibility: "local",
                sourceThreadId: planning.id,
                sourceItemId: itemId,
                item: planItem,
              },
            ],
          }),
        ],
      });
      const { environmentId, orchestratorRef, projectRef } = workspace;
      const threadRef = scopeThreadRef(environmentId, planning.id);
      const revealThreadPopout = vi.fn().mockResolvedValue(undefined);
      using _bridge = stubGlobal("desktopBridge", { revealThreadPopout });
      useThreadPopoutStore.setState({
        popouts: [
          {
            key: scopedThreadKey(threadRef),
            name: "plan-window",
            threadRef,
            ChatView: () => null,
            window,
            chat: document.createElement("div"),
            popups: document.createElement("div"),
            stopMirroringStyles: () => {},
          },
        ],
      });
      try {
        await using screen = await render(
          inApp(<OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />),
        );
        await userEvent.click(screen.getByRole("button", { name: "1 chat needs you" }));
        const action = page.getByRole("button", { name: `Open plan in ${planning.title}` });
        await expect.element(action).toBeVisible();
        if (viaPanel) {
          await userEvent.click(action);
          expect(revealThreadPopout).not.toHaveBeenCalled();
          expect(useRequestTimelineJump.getState().pending).toMatchObject({
            itemId,
            destinationKey: scopedThreadKey(orchestratorRef),
          });
          expect(
            selectActiveRightPanelSurface(
              useRightPanelStore.getState().byThreadKey,
              orchestratorRef,
            ),
          ).toMatchObject({ kind: "thread", threadId: planning.id });
          await screen.rerender(
            inApp(<PoppedOutThreadState threadRef={threadRef} panelHost={orchestratorRef} />),
          );
          await userEvent.click(screen.getByRole("button", { name: "Show window" }));
        } else {
          await act(() => {
            action
              .element()
              .dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true, metaKey: true }),
              );
          });
        }
        expect(revealThreadPopout).toHaveBeenCalledWith("plan-window");
        expect(useRequestTimelineJump.getState().pending).toMatchObject({
          threadKey: scopedThreadKey(threadRef),
          itemId,
          destinationKey: "popout",
        });
        expect(screen.router?.state.location.pathname).toBe("/");
      } finally {
        useThreadPopoutStore.setState({ popouts: [] });
        useRequestTimelineJump.setState({ pending: null });
      }
    },
  );

  it("answers a decision once beside the task it names, with separate and one-time approvals in project Work", async () => {
    await page.viewport(700, 1200);
    const owner = makeOwner();
    const question = hostAsking(1);
    const taskPage = Effect.succeed({
      items: [
        {
          projectId,
          threadId: host.id,
          ownerThreadId: host.id,
          title: host.title,
          state: "needs-you" as const,
          reason: "question" as const,
          updatedAt: owner.createdAt,
        },
      ],
      nextCursor: null,
    });
    await using workspace = await connectWorkspace({
      list: { global: null, orchestrators: [{ ...owner, agents: [] }] },
      threads: [question, idleAgent],
      details: [askingDecisions(["Release now?"])],
      taskPage: () => taskPage,
    });
    const { dispatch, dispatched, orchestratorRef, projectRef } = workspace;
    await using screen = await render(
      inApp(
        <>
          <NextActions threadRef={orchestratorRef} />
          <ProjectTasksPanel projectRef={projectRef} threadRef={orchestratorRef} />
        </>,
      ),
    );
    const questionHeading = screen.getByRole("heading", { name: "Release now?" });
    await expect.element(questionHeading).toBeVisible();
    const needs = screen.getByRole("region", { name: "Needs you" });
    await expect
      .element(needs.getByRole("button", { name: new RegExp(idleAgent.title) }))
      .toBeVisible();
    await expect.element(needs.getByText(host.title, { exact: true })).not.toBeInTheDocument();
    workspace.publishDetail(askingDecisions(["Release now?"], true));
    workspace.publishThreads([
      {
        ...question,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("release-approval"),
          kind: "command",
          createdAt: ASKED_AT,
        },
      },
      idleAgent,
    ]);
    const approval = needs.getByRole("region", { name: `Approval from ${host.title}` });
    const approve = approval.getByRole("button", { name: "Approve" });
    await expect.element(approve).toBeEnabled();
    const answer = needs.getByRole("button", { name: /Wait.*Recommended/ });
    const atComposer = screen.getByRole("button", { name: /Wait.*\(recommended\)/ });
    const sending = pendingAnswer<
      { readonly sequence: number },
      OrchestrationV2DispatchCommandError
    >();
    dispatch.mockReturnValueOnce(sending.answer);
    await userEvent.click(answer);
    await expect.element(answer).toHaveAttribute("aria-disabled", "true");
    await expect.element(atComposer).toHaveAttribute("aria-disabled", "true");
    sending.settle(Effect.fail(rejected()));
    await expect.element(needs.getByRole("alert")).toBeVisible();
    await userEvent.click(needs.getByRole("button", { name: "Write a reply" }));
    await userEvent.fill(needs.getByRole("textbox", { name: "Your reply" }), "After review");
    await page.viewport(1024, 1200);
    await userEvent.click(needs.getByRole("button", { name: new RegExp(idleAgent.title) }));
    const pane = screen.getByRole("article", { name: idleAgent.title });
    await expect
      .element(pane.getByRole("textbox", { name: "Your reply" }))
      .toHaveValue("After review");
    await expect
      .element(pane.getByRole("button", { name: `Finish ${idleAgent.title}` }))
      .not.toBeInTheDocument();
    await page.viewport(340, 1200);
    await expect
      .element(needs.getByRole("textbox", { name: "Your reply" }))
      .toHaveValue("After review");
    await userEvent.click(needs.getByRole("button", { name: "Send", exact: true }));
    await userEvent.click(approve);
    await expect.element(approve).toBeDisabled();
    await vi.waitFor(() => expect(dispatched("runtime-request.respond")).toHaveLength(3));
    expect(dispatched("runtime-request.respond").slice(1)).toMatchObject([
      { requestId: "Release now?", answers: { choice: "After review" } },
      { requestId: "release-approval", decision: "accept" },
    ]);
    workspace.publishDetail(askingDecisions([]));
    workspace.publishThreads([host, idleAgent]);
    await expect.element(needs.getByText("Release now?")).not.toBeInTheDocument();

    const requestId = RuntimeRequestId.make("handoff");
    const message = "Check the printable map.\n".repeat(80) + "Leave the draft unpublished.";
    const oneTime = askingDecisions([], true);
    workspace.publishDetail({
      ...oneTime,
      runtimeRequests: oneTime.runtimeRequests.map((request) => ({
        ...request,
        id: requestId,
        kind: "mcp-elicitation" as const,
      })),
      turnItems: [
        {
          ...turnItemBase("handoff", host.id, 0),
          type: "approval_request",
          requestKind: "mcp-elicitation",
          requestId,
          accessRequest: {
            action: "thread-send",
            scopes: [],
            values: [
              { field: "thread", name: "Trail guide", value: "demo:chat:trail" },
              { field: "runtimeMode", value: "full-access" },
              { field: "message", value: message },
            ],
          },
        },
      ],
    });
    workspace.publishThreads([
      {
        ...host,
        pendingRuntimeRequest: { id: requestId, kind: "mcp-elicitation", createdAt: ASKED_AT },
      },
      idleAgent,
    ]);
    const review = approval.getByRole("button", { name: "Review full message" });
    await expect.element(review).toBeVisible();
    await expect
      .element(approval.getByRole("button", { name: "Allow once" }))
      .not.toBeInTheDocument();
    await userEvent.click(review);
    const reader = page.getByRole("dialog", { name: "Send a message?" });
    const allow = reader.getByRole("button", { name: "Allow once" });
    await expect.element(allow).toBeEnabled();
    expect(reader.element().textContent).toContain(message);
    expect(dispatched("runtime-request.respond")).toHaveLength(3);
    await userEvent.click(allow);
    await vi.waitFor(() =>
      expect(dispatched("runtime-request.respond").slice(3)).toMatchObject([
        { requestId, decision: "accept", threadId: host.id },
      ]),
    );
  });

  it("opens a one-time message in full and keeps a restricted inbox session decline-only across navigation", async () => {
    const requestId = RuntimeRequestId.make("release-approval");
    const pending = askingDecisions(["Check the map?"], true);
    const message = "Check the printable map.\n".repeat(80) + "Leave the draft unpublished.";
    const announced = {
      ...pending,
      runtimeRequests: pending.runtimeRequests.map((request) =>
        request.id === requestId ? { ...request, kind: "mcp-elicitation" as const } : request,
      ),
    };
    await using workspace = await connectWorkspace({
      threads: [
        {
          ...hostAsking(1),
          pendingRuntimeRequest: { id: requestId, kind: "mcp-elicitation", createdAt: ASKED_AT },
        },
      ],
      details: [announced],
    });
    await using _screen = await render(inApp(<DecisionInbox />));
    try {
      await act(openDecisionInbox);
      const dialog = page.getByRole("dialog", { name: /Needs you/ });
      const decline = dialog.getByRole("button", { name: "Decline", exact: true });
      await expect.element(dialog).toBeVisible();
      await expect.element(dialog.getByText("Loading permission details…")).toBeVisible();
      await expect
        .element(dialog.getByRole("button", { name: "Approve", exact: true }))
        .not.toBeInTheDocument();
      await expect.element(decline).not.toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: /session/i }))
        .not.toBeInTheDocument();
      workspace.publishDetail({
        ...announced,
        turnItems: [
          ...pending.turnItems,
          {
            ...turnItemBase("handoff", host.id, 1),
            type: "approval_request",
            requestKind: "mcp-elicitation",
            requestId,
            accessRequest: {
              action: "thread-send",
              scopes: ["unavailable:future-scope"],
              values: [
                { field: "thread", name: "Trail guide", value: "demo:chat:trail" },
                { field: "runtimeMode", value: "full-access" },
                { field: "message", value: message },
              ],
            },
          },
        ],
      });
      await vi.waitFor(() => expect(dialog.element().textContent).toContain(message));
      await expect
        .element(dialog.getByRole("button", { name: "Review full message" }))
        .not.toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: "Allow once" }))
        .not.toBeInTheDocument();
      await userEvent.keyboard("j");
      await expect
        .element(dialog.getByText("Check the map?", { exact: true }).last())
        .toBeVisible();
      await userEvent.keyboard("k");
      await expect.element(decline).toBeEnabled();
      expect(workspace.dispatched("runtime-request.respond")).toHaveLength(0);
      await decline.click();
      await vi.waitFor(() =>
        expect(workspace.dispatched("runtime-request.respond")).toMatchObject([
          { requestId, decision: "decline", threadId: host.id },
        ]),
      );
    } finally {
      await act(() => appAtomRegistry.set(decisionInboxOpen, false));
    }
  });

  it("keeps only unconfirmed delivery in the queue and closes it when the visit arrives", async () => {
    const failed: OrchestrationV2ThreadShell = {
      ...idleAgent,
      status: "failed",
      latestRunId: RunId.make("unconfirmed"),
      latestRunCompletedAt: ASKED_AT,
      lastVisitedAt: null,
      lastErrorClass: "validation_error",
      lastErrorCode: "restart_prompt_unconfirmed",
    };
    const other = {
      ...failed,
      id: ThreadId.make("other"),
      latestRunId: RunId.make("other"),
      lastErrorCode: null,
    };
    await using workspace = await connectWorkspace({ threads: [failed, other] });
    await using _screen = await render(inApp(<DecisionInbox />));
    try {
      await act(openDecisionInbox);
      const dialog = page.getByRole("dialog");
      await expect
        .element(dialog.getByRole("heading", { name: "Needs you · 1", exact: true }))
        .toBeVisible();
      // One item has nothing to skip to, so the dialog offers no way to step.
      await expect
        .element(dialog.getByRole("button", { name: /Skip for now/ }))
        .not.toBeInTheDocument();
      await expect.element(dialog.getByText("Message delivery was not confirmed.")).toBeVisible();
      await expect
        .element(
          dialog.getByText("Check the previous turn and any actions it started before continuing."),
        )
        .toBeVisible();
      workspace.publishThreads([{ ...failed, lastVisitedAt: ASKED_AT }, other]);
      await expect.element(dialog).not.toBeInTheDocument();
      await act(openDecisionInbox);
      await expect.element(dialog.getByText("Nothing needs you right now.")).toBeVisible();
    } finally {
      await act(() => appAtomRegistry.set(decisionInboxOpen, false));
    }
  });

  it.each(["mouse", "Enter"])("returns to the same unanswered decision via %s", async (input) => {
    const links = [
      { label: "Page", url: "https://example.test/demo?v=6#playground" },
      { label: "Offline", url: "http://localhost:4321/demo?v=6#playground" },
      { label: "Source", url: `t3-thread://v1/${idleAgent.id}` },
      { label: "#108", url: "https://github.com/acme/t3code/pull/108" },
      { label: "Sibling", url: "https://github.com/acme/sibling/pull/109" },
      { label: "Issue", url: "https://github.com/acme/t3code/issues/110" },
    ];
    await using workspace = await connectWorkspace({
      projects: [
        {
          id: projectId,
          title: "Demo",
          workspaceRoot: "/workspace",
          repositoryIdentity: {
            canonicalKey: "github.com/acme/t3code",
            provider: SourceControlProviderKind.make("github"),
            displayName: "acme/t3code",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/t3code.git",
            },
          },
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(ASKED_AT),
          updatedAt: DateTime.formatIso(ASKED_AT),
        },
      ],
      threads: [hostAsking(2), idleAgent],
      details: [askingDecisions(["Release now?", "Update notes?"], false, links)],
    });
    using external = vi.spyOn(ensureLocalApi().shell, "openExternal").mockResolvedValue(undefined);
    await using screen = await render(
      inApp(
        <ToastProvider>
          <DecisionInbox />
        </ToastProvider>,
      ),
    );
    const dialog = page.getByRole("dialog", { name: /Needs you/ });
    const current = dialog.getByRole("button", { name: /Update notes\?/ });
    try {
      await act(openDecisionInbox);
      await userEvent.click(current);
      await userEvent.fill(dialog.getByRole("textbox", { name: "Custom answer" }), "Keep this");
      await act(() => screen.router!.navigate({ to: "/settings" }));
      await expect.element(current).toHaveAttribute("aria-current", "true");
      // Repeat each in-app destination while already there.
      for (const link of links.flatMap((link) =>
        link.label === "Page" || link.label === "Offline" ? [link] : [link, link],
      )) {
        const target = dialog.getByRole("link", {
          name: link.label === "Source" ? new RegExp(idleAgent.title) : link.label,
        });
        await expect.element(target).toBeVisible();
        const anchor = target.element();
        const outbound = vi.fn((event: MouseEvent) => {
          const allowed = !event.defaultPrevented;
          event.preventDefault();
          return allowed;
        });
        if (link.label === "Page") {
          expect(anchor.getAttribute("href")).toBe(link.url);
          expect(anchor.getAttribute("target")).toBe("_blank");
          window.addEventListener("click", outbound, { once: true });
        }
        if (input === "Enter") {
          anchor.focus();
          await userEvent.keyboard("{Enter}");
        } else {
          await userEvent.click(target);
        }
        if (link.label === "Page") {
          expect(outbound).toHaveReturnedWith(true);
        } else if (link.label === "Offline") {
          await expect
            .element(page.getByText(/localhost:4321 runs on another machine/).first())
            .toBeVisible();
          expect(external).not.toHaveBeenCalled();
          await expect.element(dialog).toBeVisible();
        } else {
          await expect.element(dialog).not.toBeInTheDocument();
          if (link.label === "Source") {
            await vi.waitFor(() =>
              expect(screen.router?.state.location.pathname).toBe(
                `/${workspace.environmentId}/${idleAgent.id}`,
              ),
            );
          } else if (link.label === "Issue") {
            await vi.waitFor(() =>
              expect(screen.router?.state.location).toMatchObject({
                pathname: "/issues",
                search: {
                  key: "110",
                  selectedEnvironmentId: workspace.environmentId,
                  selectedProjectId: projectId,
                },
              }),
            );
          } else {
            await vi.waitFor(() =>
              expect(screen.router?.state.location).toMatchObject({
                pathname: "/pull-requests",
                search: {
                  number: link.label === "Sibling" ? 109 : 108,
                  repository: link.label === "Sibling" ? "acme/sibling" : "acme/t3code",
                  selectedProjectId: projectId,
                  selectedEnvironmentId: workspace.environmentId,
                },
              }),
            );
          }
          await act(openDecisionInbox);
        }
        await expect.element(current).toHaveAttribute("aria-current", "true");
        await expect.element(dialog.getByRole("textbox")).toHaveValue("Keep this");
        expect(workspace.dispatched("runtime-request.respond")).toHaveLength(0);
        expect(workspace.dispatched("thread.user-input.dismiss")).toHaveLength(0);
      }
    } finally {
      await act(() => appAtomRegistry.set(decisionInboxOpen, false));
    }
  });

  it.each(
    ["question", "chat", "reopen", "popout", "remote"].flatMap((change) =>
      ["success", "failure"].map((result) => ({ change, result })),
    ),
  )("ignores a late $result after $change", async ({ change, result }) => {
    const url = "https://example.test/demo?v=6#playground";
    const pending = pendingAnswer<PreviewSessionSnapshot, PreviewSessionLookupError>();
    using external = vi.spyOn(ensureLocalApi().shell, "openExternal").mockResolvedValue(undefined);
    const previewOpen = vi.fn<RpcAnswer<typeof WS_METHODS.previewOpen>>(() => pending.answer);
    await using workspace = await connectWorkspace({
      previewOpen,
      threads: [hostAsking(2), idleAgent, otherProjectChat],
      details: [
        askingDecisions(["Release now?", "Update notes?"], false, [{ label: "Demo", url }]),
      ],
    });
    const settings = getClientSettings();
    __setClientSettingsForTests({ ...settings, browserLinkTarget: "app" });
    try {
      await using remote =
        change === "remote" ? await connectTestEnvironment({ threads: [otherProjectChat] }) : null;
      const active = scopeThreadRef(workspace.environmentId, idleAgent.id);
      const visible =
        change === "chat" || remote
          ? scopeThreadRef(remote?.environmentId ?? workspace.environmentId, otherProjectChat.id)
          : active;
      const root = createRootRoute({ component: DecisionInbox });
      const thread = createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" });
      const router = createRouter({
        routeTree: root.addChildren([thread]),
        history: createMemoryHistory({
          initialEntries: [`/${workspace.environmentId}/${idleAgent.id}`],
        }),
      });
      await using _screen = await render(inApp(<RouterProvider router={router} />), {
        router: false,
      });
      await act(openDecisionInbox);
      const dialog = page.getByRole("dialog", { name: /Needs you/ });
      const demo = dialog.getByRole("link", { name: "Demo" });
      await expect.element(demo).toBeVisible();
      await userEvent.fill(dialog.getByRole("textbox"), "Draft");
      demo.element().focus();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(previewOpen).toHaveBeenCalledWith(
          expect.objectContaining({ threadId: idleAgent.id, url }),
        ),
      );
      const next = dialog.getByRole("button", { name: /Update notes\?/ });
      if (change === "question") await userEvent.click(next);
      if (visible !== active)
        await act(() =>
          router.navigate({
            to: "/$environmentId/$threadId",
            params: visible,
          }),
        );
      if (change === "popout") {
        const popouts = [active, workspace.orchestratorRef].map((threadRef) => ({
          key: scopedThreadKey(threadRef),
          name: "demo-window",
          threadRef,
          ChatView: () => null,
          window,
          chat: document.createElement("div"),
          popups: document.createElement("div"),
          stopMirroringStyles: () => {},
        }));
        await act(() => useThreadPopoutStore.setState({ popouts }));
        const outbound = vi.fn((event: MouseEvent) => {
          const allowed = !event.defaultPrevented;
          event.preventDefault();
          return allowed;
        });
        window.addEventListener("click", outbound, { once: true });
        demo.element().focus();
        await userEvent.keyboard("{Enter}");
        expect(outbound).toHaveReturnedWith(true);
        expect(previewOpen).toHaveBeenCalledTimes(1);
        await act(() => useThreadPopoutStore.setState({ popouts: popouts.slice(0, 1) }));
      }
      if (change === "reopen") {
        await userEvent.keyboard("{Escape}");
        await expect.element(dialog).not.toBeInTheDocument();
        await act(openDecisionInbox);
      }
      const snapshot: PreviewSessionSnapshot = {
        threadId: idleAgent.id,
        tabId: "delayed",
        navStatus: { _tag: "Loading", url, title: "" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-12-08T14:30:00.000Z",
      };
      if (result === "failure") {
        pending.settle(
          Effect.fail(new PreviewSessionLookupError({ threadId: idleAgent.id, tabId: "closed" })),
        );
      } else {
        pending.settle(Effect.succeed(snapshot));
        await vi.waitFor(() =>
          expect(readThreadPreviewState(active).sessions.delayed).toBeDefined(),
        );
        expect(
          selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, active)?.id,
        ).not.toBe("browser:delayed");
      }
      await expect.element(next).toHaveAttribute("aria-current", String(change === "question"));
      expect(router.state.location.pathname).toBe(`/${visible.environmentId}/${visible.threadId}`);
      if (change === "question")
        await userEvent.click(dialog.getByRole("button", { name: /Release now\?/ }));
      await expect.element(dialog.getByRole("textbox")).toHaveValue("Draft");
      const target = change === "popout" || remote ? workspace.orchestratorRef : visible;
      previewOpen.mockReturnValue(
        Effect.succeed({ ...snapshot, threadId: target.threadId, tabId: "current" }),
      );
      demo.element().focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog).not.toBeInTheDocument();
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, target)?.id,
      ).toBe("browser:current");
      await vi.waitFor(() =>
        expect(decodeURIComponent(router.state.location.pathname)).toBe(
          `/${target.environmentId}/${target.threadId}`,
        ),
      );
      expect(external).not.toHaveBeenCalled();
      expect(workspace.dispatched("runtime-request.respond")).toHaveLength(0);
      expect(workspace.dispatched("thread.user-input.dismiss")).toHaveLength(0);
    } finally {
      useThreadPopoutStore.setState({ popouts: [] });
      __setClientSettingsForTests(settings);
      appAtomRegistry.set(decisionInboxOpen, false);
    }
  });

  it("shows one inline decision at a time without counting it again or losing its draft", async () => {
    await using workspace = await connectWorkspace({
      list: { orchestrators: [{ ...makeOwner(), agents: [] }] },
      threads: [hostAsking(2)],
      details: [askingDecisions(["Release now?", "Update notes?"])],
    });
    const { orchestratorRef, projectRef } = workspace;
    await using screen = await render(
      inApp(
        <>
          <NextActions threadRef={orchestratorRef} />
          <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />
        </>,
      ),
    );
    await expect.element(screen.getByRole("heading", { name: "Release now?" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /needs? you/i }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("heading", { name: "Update notes?" }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Other…" }));
    await userEvent.fill(screen.getByRole("textbox"), "After review");
    await userEvent.click(screen.getByRole("button", { name: "Next question" }));
    await expect.element(screen.getByRole("heading", { name: "Update notes?" })).toBeVisible();
    await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Previous question" }));
    await expect.element(screen.getByRole("textbox")).toHaveValue("After review");
    const pager = screen.getByRole("button", { name: "Previous question" });
    pager.element().focus();
    workspace.publishDetail(askingDecisions(["Release now?"]));
    await expect.element(pager).not.toBeInTheDocument();
    workspace.publishThreads([hostAsking(1)]);
    await expect.element(screen.getByRole("button", { name: /Wait .*recommended/i })).toHaveFocus();
    await expect.element(screen.getByRole("textbox")).toHaveValue("After review");
    await workspace.publishList({ orchestrators: [makeOwner()] });
    workspace.publishThreads([hostAsking(1), waitingAgent, idleAgent, otherProjectChat]);
    await expect.element(screen.getByRole("button", { name: "1 chat needs you" })).toBeVisible();

    const global = { ...makeOwner(), threadId: globalThreadId, agents: [] };
    await workspace.publishList({ orchestrators: [makeOwner()], global });
    await expect.element(screen.getByRole("button", { name: "1 ready" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "1 chat needs you" })).toBeVisible();
    workspace.publishDetail(askingDecisions(["Release now?"], true));
    workspace.publishThreads([
      {
        ...hostAsking(1),
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("release-approval"),
          kind: "command",
          createdAt: ASKED_AT,
        },
      },
      waitingAgent,
      idleAgent,
      otherProjectChat,
    ]);
    await userEvent.click(screen.getByRole("button", { name: "2 chats need you" }));
    await expect
      .element(page.getByRole("button", { name: "Open approval in Server orchestrator" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: `Open question in ${waitingAgent.title}` }))
      .toBeVisible();
  });

  it("submits decisions once and respects focus through retries and delayed removal", async () => {
    await using workspace = await connectWorkspace({
      threads: [hostAsking(2)],
      details: [askingDecisions(["Release now?", "Update notes?"])],
    });
    const { dispatch, dispatched, orchestratorRef } = workspace;
    const nextAnswer = () => {
      const { answer, settle } = pendingAnswer<
        { readonly sequence: number },
        OrchestrationV2DispatchCommandError
      >();
      dispatch.mockReturnValueOnce(answer);
      return {
        accept: () => settle(Effect.succeed({ sequence: 0 })),
        reject: () => settle(Effect.fail(rejected())),
      };
    };
    await using screen = await render(
      inApp(
        <div data-chat-composer-overlay>
          <NextActions threadRef={orchestratorRef} />
          <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Draft" />
        </div>,
      ),
    );
    const choice = screen.getByRole("button", { name: /Wait .*recommended/i });
    const draft = screen.getByRole("textbox", { name: "Draft" });
    await expect.element(choice).toBeVisible();
    const answer = nextAnswer();
    choice.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(choice).toHaveAttribute("aria-disabled", "true");
    await expect.element(choice).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(dispatched("runtime-request.respond")).toHaveLength(1));
    expect(dispatched("runtime-request.respond")[0]).toMatchObject({
      threadId: orchestratorThreadId,
      requestId: "Release now?",
      answers: { choice: "Wait" },
    });
    answer.reject();
    await expect.element(choice).not.toHaveAttribute("aria-disabled");
    await expect.element(choice).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Other…" }));
    const custom = screen.getByRole("textbox", { name: "Custom answer" });
    await userEvent.fill(custom, "After review");
    const submit = screen.getByRole("button", { name: "Send answer" });
    const retry = nextAnswer();
    submit.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(submit).toHaveAttribute("aria-disabled", "true");
    await expect.element(submit).toHaveFocus();
    await vi.waitFor(() => expect(dispatched("runtime-request.respond")).toHaveLength(2));
    draft.element().focus();
    retry.reject();
    await expect.element(submit).not.toHaveAttribute("aria-disabled");
    await expect.element(draft).toHaveFocus();
    await expect.element(submit).toBeEnabled();
    await expect.element(custom).toHaveValue("After review");

    submit.element().focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(dispatched("runtime-request.respond")).toHaveLength(3));
    await expect.element(submit).toHaveFocus();
    expect(dispatched("runtime-request.respond")[2]).toMatchObject({
      threadId: orchestratorThreadId,
      requestId: "Release now?",
      answers: { choice: "After review" },
    });
    workspace.publishDetail(askingDecisions(["Update notes?"]));
    await expect.element(screen.getByRole("heading", { name: "Update notes?" })).toBeVisible();
    await expect.element(choice).toHaveFocus();

    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    const removal = nextAnswer();
    dismiss.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(dismiss).toHaveAttribute("aria-disabled", "true");
    await expect.element(dismiss).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(dispatched("thread.user-input.dismiss")).toHaveLength(1));
    removal.accept();
    expect(dispatched("thread.user-input.dismiss")[0]).toMatchObject({
      threadId: orchestratorThreadId,
      requestId: "Update notes?",
    });
    workspace.publishDetail(askingDecisions([]));
    await expect.element(draft).toHaveFocus();
    expect(dispatched("runtime-request.respond")).toHaveLength(3);
    expect(dispatched("thread.user-input.dismiss")).toHaveLength(1);
  });

  it("switches composer activity without hiding requests and preserves worker and Hub navigation", async () => {
    await page.viewport(1280, 800);
    const owner = makeOwner("orchestrator");
    const pullRequest: ThreadPullRequestLink = {
      host: "github.com",
      repository: "example/app",
      number: 42,
      url: "https://github.com/example/app/pull/42",
      source: "manual",
      linkedAt: "2026-12-08T14:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    const active: OrchestrationV2ThreadShell = {
      ...idleAgent,
      pullRequests: [pullRequest],
      pendingBackgroundTasks: [{ kind: "subagent", taskId: "active-background" }],
      latestRunId: RunId.make("active"),
      latestRunStartedAt: idleAgent.createdAt,
    };
    const duplicatePullRequest: ThreadPullRequestLink = {
      ...pullRequest,
      host: "GitHub.com",
      repository: "Example/App",
      url: "https://GitHub.com/Example/App/pull/42",
    };
    const duplicate: OrchestrationV2ThreadShell = {
      ...active,
      id: ThreadId.make("second-worker"),
      title: "Review wording",
      pullRequests: [duplicatePullRequest],
    };
    const snoozedHost: OrchestrationV2ThreadShell = {
      ...host,
      snoozedUntil: DateTime.makeUnsafe("9999-12-31T23:59:59.000Z"),
      snoozedAt: DateTime.makeUnsafe("2026-12-08T15:00:00.000Z"),
      pullRequests: [{ ...pullRequest, number: 99, url: "https://github.com/example/app/pull/99" }],
    };
    const chatsWith = (working: ReadonlyArray<OrchestrationV2ThreadShell>) => [
      snoozedHost,
      waitingAgent,
      otherProjectChat,
      ...working,
    ];
    await using workspace = await connectWorkspace({
      list: { orchestrators: [owner] },
      threads: chatsWith([]),
    });
    const { orchestratorRef, projectRef, publishList } = workspace;
    const setWorking = (working: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      workspace.publishThreads(chatsWith(working));
    useOrchestratorPanelStore.getState().setView(orchestratorRef, "context");
    const onGoalCommand = vi.fn(async () => {});
    const objective =
      "Refine the active work experience with a clearly labeled summary and preserve each action for people using a keyboard or a narrow window.";
    const goal = goalNowItem({
      threadId: orchestratorThreadId,
      goal: {
        objective,
        status: "paused",
        timeUsedSeconds: 37,
        tokensUsed: 1200,
        tokenBudget: 5000,
        checks: 3,
      },
      driver: ProviderDriverKind.make("codex"),
      isWorking: false,
      onSendCommand: onGoalCommand,
      locale: undefined,
    });
    const view = (showGoal: boolean) =>
      inApp(
        <>
          <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />
          <div data-chat-composer-overlay>
            <OrchestratorComposerActivity
              threadRef={orchestratorRef}
              projectRef={projectRef}
              goal={showGoal ? goal : null}
            />
            <div contentEditable data-testid="composer-editor" role="textbox" />
          </div>
        </>,
      );
    await using screen = await render(view(false));

    const status = screen.getByRole("status");
    const prPill = screen.getByRole("button", { name: "PRs 1" });
    await expect.element(screen.getByRole("button", { name: /1 chat needs you/i })).toBeVisible();
    await expect.element(status).toBeEmptyDOMElement();
    await expect
      .element(screen.getByRole("region", { name: "Active work" }))
      .not.toBeInTheDocument();
    const announcement = status.element();
    await publishList({ orchestrators: [] });
    setWorking([active]);
    await screen.rerender(view(true));
    await expect.element(prPill).toBeVisible();
    await expect.element(status).toBeEmptyDOMElement();
    await expect.element(screen.getByRole("button", { name: "Work 1" })).not.toBeInTheDocument();
    await publishList({ orchestrators: [owner] });
    await expect.element(status).toHaveTextContent("1 chat working");
    expect(status.element()).toBe(announcement);
    await expect.element(screen.getByRole("button", { name: /1 chat needs you/i })).toBeVisible();
    const worker = screen.getByRole("button", {
      name: `Owned by ${owner.title} ${idleAgent.title} Stage: In review, step 5 of 7 Working`,
    });
    await expect.element(worker).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Goal", exact: true }));
    await expect.element(screen.getByText("37s", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Goal paused" }));
    const fullGoal = page.getByRole("dialog", { name: "Goal objective" });
    await expect.element(fullGoal.getByText(objective, { exact: true })).toBeVisible();
    await expect
      .element(fullGoal.getByText("1k / 5k tokens · 3 checks", { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    const collapse = screen.getByRole("button", { name: "Collapse activity details" });
    collapse.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("button", { name: "Goal", exact: true })).toHaveFocus();
    expect(onGoalCommand).not.toHaveBeenCalled();
    setWorking([active, duplicate]);
    await expect.element(screen.getByRole("button", { name: "Work 2" })).toBeVisible();
    await userEvent.click(prPill);
    await expect.element(screen.getByText("Linked pull requests", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "#42" })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "#99" })).not.toBeInTheDocument();
    const merged: OrchestrationV2ThreadShell = {
      ...duplicate,
      pullRequests: [
        {
          ...duplicatePullRequest,
          snapshot: {
            state: "merged",
            title: "Review wording",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-09T14:00:00.000Z",
            syncedAt: "2026-12-09T14:00:00.000Z",
          },
        },
      ],
    };
    const withBoth: OrchestrationV2ThreadShell = {
      ...active,
      pullRequests: [
        pullRequest,
        { ...pullRequest, number: 43, url: "https://github.com/example/app/pull/43" },
      ],
    };
    setWorking([withBoth, duplicate]);
    await expect.element(screen.getByRole("link", { name: "#43" })).toBeVisible();
    screen.getByRole("link", { name: "#42" }).element().focus();
    setWorking([withBoth, merged]);
    await expect.element(prPill).toHaveFocus();
    await expect.element(screen.getByRole("link", { name: "#43" })).toBeVisible();
    setWorking([active, merged]);
    await expect.element(prPill).not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "#42" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Work 2" })).toHaveFocus();
    setWorking([active]);
    await expect.element(prPill).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(prPill);
    await userEvent.click(screen.getByRole("button", { name: "Work 1" }));
    await expect.element(screen.getByRole("link", { name: "#42" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /1 chat needs you/i })).toBeVisible();
    await expect.element(worker).not.toBeInTheDocument();
    expect(useOrchestratorPanelStore.getState().viewByThreadKey[threadKey(orchestratorRef)]).toBe(
      "work",
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, orchestratorRef)).toBe(
      "hub",
    );
    await userEvent.click(screen.getByRole("button", { name: "Close Work" }));
    const overflowWorkers = [
      active,
      ...[2, 3, 4, 5, 6].map((n) => ({
        ...active,
        id: ThreadId.make(`worker-${n}`),
        title: `Worker ${n}`,
      })),
    ];
    setWorking(overflowWorkers);
    await expect.element(screen.getByRole("button", { name: "Work 6" })).toBeVisible();
    const shortcut = screen.getByRole("button", { name: "Work 6" });
    shortcut.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, orchestratorRef)).toBe(
      "hub",
    );
    await expect
      .element(screen.getByRole("list", { name: "Project activity" }))
      .not.toBeInTheDocument();
    setWorking(overflowWorkers.slice(0, 3));
    await expect.element(screen.getByRole("button", { name: "Work 3" })).toHaveFocus();
    setWorking(overflowWorkers);
    await expect.element(shortcut).toBeVisible();
    await publishList({ orchestrators: [] });
    await screen.rerender(view(false));
    await expect.element(screen.getByRole("button", { name: "Work 6" })).not.toBeInTheDocument();
    prPill.element().focus();
    setWorking([]);
    await expect.element(screen.getByRole("textbox")).toHaveFocus();
  });

  it("toggles the hub panel from OrchestratorStanding and peeks an agent from the status popover", async () => {
    await using workspace = await connectWorkspace();
    const { orchestratorRef, projectRef } = workspace;
    await using screen = await render(
      inApp(<OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />),
    );

    const hubButton = screen.getByRole("button", { name: "Open Work" });
    await userEvent.click(hubButton);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, orchestratorRef)).toBe(
      "hub",
    );

    await userEvent.click(screen.getByRole("button", { name: "Close Work" }));
    expect(
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /1 chat needs you/i }));
    await expect.element(page.getByText("Question", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Planning", { exact: true })).toBeVisible();
    await userEvent.click(
      page.getByRole("button", { name: `Peek ${waitingAgent.title} in right panel` }),
    );
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: waitingAgent.id });
  });

  it("keeps legacy chats and agents together and supports peek, settle, and add/remove in OrchestratorPanel", async () => {
    await page.viewport(1280, 800);
    await using workspace = await connectWorkspace();
    const { environmentId, orchestratorRef } = workspace;
    await using screen = await render(
      inApp(
        <ToastProvider>
          <OrchestratorPanel threadRef={orchestratorRef} />
        </ToastProvider>,
      ),
    );

    await expect.element(screen.getByText(otherProjectChat.title)).toBeVisible();
    await expect.element(screen.getByText("Question", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("#108")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: `Open question in ${waitingAgent.title}` }))
      .toBeVisible();

    await expect.element(screen.getByText(waitingAgent.title)).toBeVisible();
    await expect.element(screen.getByText(idleAgent.title)).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: `Peek ${idleAgent.title} in right panel` }),
    );
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });

    workspace.dispatch.mockReturnValueOnce(Effect.fail(rejected()));
    await userEvent.click(screen.getByRole("button", { name: `Finish ${idleAgent.title}` }));
    await expect.element(page.getByText("Failed to finish thread")).toBeVisible();
    expect(workspace.dispatched("thread.settle")).toMatchObject([{ threadId: idleAgent.id }]);

    await userEvent.click(
      screen.getByRole("button", { name: `Add to orchestrator: ${otherProjectChat.title}` }),
    );
    await vi.waitFor(() =>
      expect(workspace.setAgent).toHaveBeenCalledWith({
        threadId: otherProjectChat.id,
        orchestratorThreadId,
      }),
    );

    useRightPanelStore.getState().open(orchestratorRef, "hub");
    const attached = screen.getByText(idleAgent.title);
    await act(() => {
      attached.element().dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    });
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });
    expect(screen.router?.state.location.pathname).toBe("/");
    await userEvent.click(attached);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${idleAgent.id}`),
    );
  });

  it("pages and searches Global Work, retries errors and opens the selected worker and PR directly", async () => {
    await page.viewport(1024, 800);
    const owner = makeOwner("orchestrator");
    const global = {
      ...owner,
      threadId: globalThreadId,
      agents: [],
      agentLimit: 6,
      workOverview: true as const,
    };
    const updatedAt = owner.createdAt;
    const pullRequest = {
      host: "example.com",
      repository: "acme/docs",
      number: 411,
      url: "https://example.com/acme/docs/pull/411",
    };
    const row = {
      threadId: idleAgent.id,
      projectId,
      ownerThreadId: owner.threadId,
      title: idleAgent.title,
      updatedAt,
      state: "working" as const,
      stage: "testing",
      pullRequest,
    };
    const later = {
      ...row,
      title: "Fix a failed check",
      threadId: ThreadId.make("later"),
      state: "blocked" as const,
      reason: "checks-failed" as const,
    };
    const cursor = { threadId: row.threadId, updatedAt };
    const projects = [{ projectId, shipped: 1 }];
    let failed = false;
    let open = true;
    const overview = vi.fn<RpcAnswer<typeof WS_METHODS.orchestratorsWorkOverview>>((input) => {
      if (!failed) {
        failed = true;
        return Effect.fail(new OrchestratorError({ message: "Work load failed" }));
      }
      if (input.deliveredSince || input.finishedSince)
        return Effect.succeed({
          projects,
          items: [
            {
              ...row,
              title: "Published docs",
              delivery: "merged",
              state: "complete",
              deliveredAt: input.shippedSince,
              finishedAt: input.shippedSince,
            },
          ],
          nextCursor: null,
        });
      if (!open)
        return Effect.succeed({
          projects: [{ projectId, shipped: 0 }],
          items: [],
          nextCursor: null,
        });
      return Effect.succeed(
        input.query || input.cursor
          ? { projects, items: [later], nextCursor: null }
          : { projects, items: [row], nextCursor: cursor },
      );
    });
    await using workspace = await connectWorkspace({
      list: { global, orchestrators: [owner] },
      threads: [host, threadShell({ id: globalThreadId, projectId }), idleAgent],
      overview,
    });
    const ref = scopeThreadRef(workspace.environmentId, globalThreadId);
    await using screen = await render(inApp(<OrchestratorPanel threadRef={ref} />));
    await expect.element(screen.getByRole("alert").getByText("Work load failed")).toBeVisible();
    await expect.element(screen.getByText("Nothing needs you")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByRole("button", { name: "Next page" })).toBeEnabled();
    const worker = screen.getByRole("button", { name: `Open chat for ${idleAgent.title}` });
    await expect.element(worker).toBeVisible();
    useRightPanelStore.getState().open(ref, "hub");
    await userEvent.click(worker);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });
    await userEvent.click(screen.getByRole("button", { name: "Open pull request #411" }));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, ref),
    ).toMatchObject({ number: 411, repository: "acme/docs" });
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    await expect.element(screen.getByRole("button", { name: /Fix a failed check/ })).toBeVisible();
    expect(overview.mock.calls.at(-1)?.[0].cursor).toEqual(cursor);
    await userEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search tasks" }), "failed");
    await vi.waitFor(() => expect(overview.mock.calls.at(-1)?.[0].query).toBe("failed"));
    expect(overview.mock.calls.at(-1)?.[0].cursor).toBeUndefined();
    await userEvent.click(screen.getByRole("button", { name: "1 shipped today" }));
    await expect.element(screen.getByRole("article", { name: "Published docs" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Back to Work" }));
    await userEvent.click(screen.getByRole("button", { name: "Finished today" }));
    await vi.waitFor(() => expect(overview.mock.calls.at(-1)?.[0].finishedSince).toBeTruthy());
    open = false;
    await userEvent.click(screen.getByRole("button", { name: "Back to Work" }));
    await expect.element(screen.getByText("No tasks yet")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Finished today" }));
    await expect.element(screen.getByRole("article", { name: "Published docs" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Work options" }));
    await expect.element(page.getByRole("menuitem", { name: /Shared files/ })).toBeVisible();
    await expect
      .element(page.getByRole("group", { name: "Agents at once" }))
      .not.toBeInTheDocument();
  });

  it("keeps global work in one environment and gives live chats precedence over archived history", async () => {
    await page.viewport(1280, 800);
    const owner = makeOwner();
    const updatedAt = owner.createdAt;
    const shipped = threadShell({
      id: ThreadId.make("shipped"),
      projectId: ProjectId.make("project-2"),
      title: "Publish docs",
      settledOverride: "settled",
    });
    const project: Orchestrator = {
      ...owner,
      olderAgentCount: 2,
      agents: [
        {
          threadId: shipped.id,
          title: shipped.title,
          projectId: shipped.projectId,
          addedBy: "orchestrator",
          settled: true,
          task: {
            outcome: "confirmed",
            nextAction: "Verify",
            attempts: 0,
            updatedAt,
            evidence: [],
          },
        },
        {
          ...owner.agents[0]!,
          task: {
            outcome: "confirmed",
            nextAction: "Check the published docs",
            dependsOn: [shipped.id],
            launchedDependencies: [shipped.id],
            attempts: 0,
            updatedAt,
            evidence: [],
          },
        },
      ],
    };
    await using workspace = await connectWorkspace({
      list: {
        orchestrators: [project],
        global: { ...owner, threadId: globalThreadId, agents: [] },
      },
      threads: [threadShell({ id: globalThreadId, projectId }), waitingAgent, shipped],
      scopes: [AuthOrchestrationReadScope],
      history: [
        {
          threadId: waitingAgent.id,
          projectId,
          title: "Stale approval",
          archived: true,
          updatedAt,
        },
        {
          threadId: shipped.id,
          projectId: shipped.projectId,
          title: "Old title",
          updatedAt,
          addedBy: "orchestrator",
        },
        {
          threadId: ThreadId.make("attached"),
          projectId,
          title: "Studio notes",
          updatedAt,
          addedBy: "user",
        },
        {
          threadId: ThreadId.make("archived"),
          projectId,
          title: "Install build",
          archived: true,
          updatedAt,
          task: {
            outcome: "confirmed",
            target: "Studio",
            nextAction: "Complete",
            attempts: 0,
            updatedAt,
            evidence: [
              { stage: "confirmed", target: "Studio", detail: "Verified build 24", at: updatedAt },
            ],
          },
        },
      ],
    });
    await using _remote = await connectTestEnvironment({
      capabilities: { orchestrators: true },
      threads: [
        threadShell({
          id: ThreadId.make("other-request"),
          projectId,
          title: "Remote approval",
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("remote-approval"),
            kind: "command",
            createdAt: ASKED_AT,
          },
        }),
      ],
    });
    const { environmentId } = workspace;
    const globalRef = scopeThreadRef(environmentId, globalThreadId);
    await using screen = await render(inApp(<OrchestratorPanel threadRef={globalRef} />));
    await expect
      .element(screen.getByRole("region", { name: "Needs you" }).getByText(waitingAgent.title))
      .toBeVisible();
    await expect.element(screen.getByText("Remote approval")).not.toBeInTheDocument();
    await expect.element(screen.getByText(/Update the server to see all work/)).toBeVisible();
    expect(workspace.history).not.toHaveBeenCalled();
    const openWorker = async () => {
      useRightPanelStore.getState().open(globalRef, "hub");
      await userEvent.click(screen.getByRole("link", { name: shipped.title }));
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, globalRef),
      ).toMatchObject({ kind: "thread", threadId: shipped.id });
      expect(screen.router?.state.location.pathname).toBe("/");
    };
    await userEvent.click(screen.getByRole("button", { name: "Work options" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Finished work and history" }));
    await expect.element(screen.getByText("Install build")).toBeVisible();
    await openWorker();
    await expect.element(screen.getByText("Old title")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Stale approval")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Unarchive/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByText(/Evidence/));
    await expect.element(screen.getByText("Verified build 24")).toBeVisible();
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search history" }), "Studio");
    await expect.element(screen.getByText(shipped.title)).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(workspace.history).toHaveBeenLastCalledWith({
        orchestratorThreadId: globalThreadId,
        query: "Studio",
        offset: 0,
      }),
    );
    await userEvent.click(screen.getByRole("link", { name: "Studio notes" }));
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/attached`),
    );
  });

  it("lists queued launches above the chats and changes how many agents work at once", async () => {
    const owner = makeOwner();
    const queued = ThreadId.make("thread:queued");
    await using workspace = await connectWorkspace({
      list: {
        orchestrators: [
          {
            ...owner,
            agentLimit: 2,
            queue: [{ threadId: queued, title: "Fix the export", queuedAt: owner.createdAt }],
          },
        ],
      },
    });
    await using screen = await render(
      inApp(
        <ToastProvider>
          <OrchestratorPanel threadRef={workspace.orchestratorRef} />
        </ToastProvider>,
      ),
    );

    await expect.element(screen.getByText("Fix the export")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "More agents at once" }));
    await vi.waitFor(() =>
      expect(workspace.setAgentLimit).toHaveBeenCalledWith({ orchestratorThreadId, agentLimit: 3 }),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Remove Fix the export from the queue" }),
    );
    await vi.waitFor(() =>
      expect(workspace.setAgent).toHaveBeenCalledWith({
        threadId: queued,
        orchestratorThreadId: null,
        queuedOnly: true,
      }),
    );
  });

  it("supports quick-create chips, markdown preview default, and Cmd+S save in OrchestratorContext", async () => {
    await using workspace = await connectWorkspace();
    await using screen = await render(
      inApp(<OrchestratorContext threadRef={workspace.orchestratorRef} />),
    );

    await expect
      .element(screen.getByRole("button", { name: "Create preferences.md" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy folder path" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await expect.element(screen.getByRole("heading", { name: "Notes" })).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "notes.md" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await expect.element(editor).toBeVisible();
    await userEvent.fill(editor, "# Notes\n\nUpdated via shortcut");
    await expect.element(screen.getByText("Unsaved")).toBeVisible();

    await userEvent.keyboard("{Meta>}s{/Meta}");
    await vi.waitFor(() =>
      expect(workspace.writeFile).toHaveBeenCalledWith({
        orchestratorThreadId,
        path: "notes.md",
        text: "# Notes\n\nUpdated via shortcut",
        expectedVersion: "v1",
      }),
    );
  });

  it("keeps an edit back to the pre-save text while the read result is still stale", async () => {
    await using workspace = await connectWorkspace();
    const savedText = "Saved text";
    await using screen = await render(
      inApp(<OrchestratorContext threadRef={workspace.orchestratorRef} />),
    );
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    const save = screen.getByRole("button", { name: "Save" });
    await expect.element(editor).toHaveValue(NOTES.text);

    const reread = pendingAnswer<OrchestratorFileContent>();
    const reads = workspace.readFile.mock.calls.length;
    workspace.readFile.mockReturnValueOnce(reread.answer);
    await userEvent.fill(editor, savedText);
    await userEvent.click(save);
    await vi.waitFor(() => expect(workspace.readFile).toHaveBeenCalledTimes(reads + 1));
    await expect.element(save).toBeDisabled();
    await userEvent.fill(editor, NOTES.text);
    await expect.element(editor).toHaveValue(NOTES.text);
    await expect.element(screen.getByText("Unsaved")).toBeVisible();

    reread.settle(Effect.succeed({ text: savedText, version: "v2" }));
    await expect.element(save).toBeEnabled();
    await expect.element(editor).toHaveValue(NOTES.text);
  });

  it("keeps the editor draft when Work closes and reopens from the standing popover", async () => {
    await using workspace = await connectWorkspace();
    const { orchestratorRef, projectRef } = workspace;
    function Workspace() {
      const hubOpen = useRightPanelStore(
        (state) => selectActiveRightPanel(state.byThreadKey, orchestratorRef) === "hub",
      );
      return (
        <>
          <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />
          {hubOpen ? <OrchestratorPanel threadRef={orchestratorRef} /> : null}
        </>
      );
    }
    await using screen = await render(inApp(<Workspace />));

    await userEvent.click(screen.getByRole("button", { name: "Open Work" }));
    await expect.element(screen.getByText(otherProjectChat.title)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Work options" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Shared files/ }));
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Keep this draft");

    await userEvent.click(screen.getByRole("button", { name: "Close Work" }));
    await expect.element(editor).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open Work" }));
    await expect.element(screen.getByText(otherProjectChat.title)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "1 chat needs you" }));
    await userEvent.click(page.getByRole("button", { name: "All chats" }));
    await expect.element(screen.getByText(otherProjectChat.title)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Work options" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Shared files/ }));
    await expect.element(editor).toHaveValue("Keep this draft");

    const save = pendingAnswer<{ readonly version: string }, OrchestratorError>();
    workspace.writeFile.mockReturnValueOnce(save.answer);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await userEvent.click(screen.getByRole("button", { name: "Back to Work" }));
    await expect.element(editor).not.toBeInTheDocument();
    save.settle(Effect.fail(new OrchestratorError({ message: "Write failed" })));
    await userEvent.click(screen.getByRole("button", { name: "Work options" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Shared files/ }));
    await expect
      .element(screen.getByRole("alert").getByText("Write failed", { exact: true }))
      .toBeVisible();
    await expect.element(editor).toHaveValue("Keep this draft");
  });

  it("does not open a quick-created file after the user leaves the list", async () => {
    await using workspace = await connectWorkspace();
    const creation = pendingAnswer<{ readonly version: string }>();
    workspace.writeFile.mockReturnValueOnce(creation.answer);
    await using screen = await render(
      inApp(<OrchestratorContext threadRef={workspace.orchestratorRef} />),
    );
    await userEvent.click(screen.getByRole("button", { name: "Create preferences.md" }));
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Different file");

    const reads = workspace.context.mock.calls.length;
    creation.settle(Effect.succeed({ version: "v2" }));
    // A finished create reads the folder again.
    await vi.waitFor(() => expect(workspace.context).toHaveBeenCalledTimes(reads + 1));
    await userEvent.click(editor);
    await expect.element(editor).toHaveValue("Different file");
  });

  it("ignores a create that finishes during the hub exit animation", async () => {
    await using workspace = await connectWorkspace();
    const { orchestratorRef } = workspace;
    useRightPanelStore.getState().open(orchestratorRef, "hub");
    const creation = pendingAnswer<{ readonly version: string }>();
    workspace.writeFile.mockReturnValueOnce(creation.answer);
    await using screen = await render(inApp(<OrchestratorContext threadRef={orchestratorRef} />));
    const create = screen.getByRole("button", { name: "Create preferences.md" });
    await userEvent.click(create);
    await expect.element(create).toBeDisabled();

    // The right-panel state closes before the animated surface unmounts.
    await act(() => {
      useRightPanelStore.getState().toggle(orchestratorRef, "hub");
      creation.settle(Effect.succeed({ version: "v2" }));
    });
    await expect.element(create).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: /notes\.md/i })).toBeVisible();
  });

  it("drops reverted drafts and shows an external deletion without discarding new edits", async () => {
    await using workspace = await connectWorkspace();
    await using screen = await render(
      inApp(<OrchestratorContext threadRef={workspace.orchestratorRef} />),
    );
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Temporary text");
    await userEvent.fill(editor, NOTES.text);

    workspace.changeNotes(
      { text: "Agent updated the file", version: "v2" },
      "2026-12-08T15:01:00.000Z",
    );
    await expect.element(editor).toHaveValue("Agent updated the file");

    await userEvent.fill(editor, "Same edit from two clients");
    await expect.element(screen.getByText("Unsaved")).toBeVisible();
    workspace.changeNotes(
      { text: "Same edit from two clients", version: "v3" },
      "2026-12-08T15:02:00.000Z",
    );
    await expect.element(screen.getByText("Unsaved")).not.toBeInTheDocument();
    workspace.changeNotes({ text: "A later edit", version: "v4" }, "2026-12-08T15:03:00.000Z");
    await expect.element(editor).toHaveValue("A later edit");
    await userEvent.fill(editor, "Keep these edits");

    const reads = workspace.readFile.mock.calls.length;
    workspace.changeNotes(null, "2026-12-08T15:04:00.000Z");
    await expect.element(screen.getByText("This file no longer exists.")).toBeVisible();
    expect(workspace.readFile).toHaveBeenCalledTimes(reads + 1);
    await expect.element(editor).toHaveValue("Keep these edits");
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(workspace.readFile).toHaveBeenCalledTimes(reads + 2));
    await expect.element(editor).toHaveValue("Keep these edits");
  });

  it("shows orchestrator ownership pill with waiting count in ThreadOrchestratorButton", async () => {
    await using workspace = await connectWorkspace();
    const { environmentId, projectRef } = workspace;
    await using screen = await render(
      inApp(
        <ThreadOrchestratorButton
          threadRef={scopeThreadRef(environmentId, waitingAgent.id)}
          projectRef={projectRef}
        />,
      ),
    );

    const button = screen.getByRole("button", {
      name: "Return to Server orchestrator (1 needs you)",
    });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        `/${environmentId}/${encodeURIComponent(orchestratorThreadId)}`,
      ),
    );
  });
});
