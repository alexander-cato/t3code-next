import "~/index.css";

import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  arrangeOrchestrators,
  type EnvironmentOrchestrator,
  type OrchestratorArrangement,
  orchestratorWork,
  type ProjectStanding,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  type OrchestratorBrief,
  type OrchestratorContextFile,
  type OrchestratorHistoryItem,
  ProjectId,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { ToastProvider } from "../ui/toast";
import { makeThreadFixture } from "../../test-fixtures";
import { act, render, stubGlobal } from "../../../test/render";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useRequestTimelineJump } from "../chat/requestTimelineJump";
import { goalNowItem } from "../chat/ThreadActivityBanners";
import { OrchestratorComposerActivity } from "./OrchestratorComposerActivity";
import { OrchestratorContext } from "./OrchestratorContext";
import { OrchestratorPanel } from "./OrchestratorPanel";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { NextActions } from "./NextActions";
import { OrchestratorStanding } from "./OrchestratorStanding";
import { ThreadOrchestratorButton } from "./ThreadOrchestratorButton";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const orchestratorThreadId = ThreadId.make("orchestrator:1");
const orchestratorRef = scopeThreadRef(environmentId, orchestratorThreadId);
const projectRef = scopeProjectRef(environmentId, projectId);
const listedOrchestrator = Atom.make(true);

const mockState = vi.hoisted(() => ({
  standings: new Map<string, ProjectStanding>(),
  arrangement: {
    orchestrators: [] as EnvironmentOrchestrator[],
    globalByEnvironmentId: new Map<EnvironmentId, EnvironmentOrchestrator | null>(),
    ownerByThreadKey: new Map<string, EnvironmentOrchestrator>(),
    ownedThreadTitleByKey: new Map<string, string>(),
    nestedThreadKeys: new Set<string>(),
  } as OrchestratorArrangement,
  shells: [] as EnvironmentThreadShell[],
  history: [] as OrchestratorHistoryItem[],
  historyQuery: vi.fn(),
  quietShell: null as EnvironmentThreadShell | null,
  brief: null as OrchestratorBrief | null,
  contextData: {
    directory: "/tmp/orchestrators/project-1",
    files: [] as OrchestratorContextFile[],
  },
  fileContent: {
    text: "# Notes\n\nInitial content",
    version: "v1",
  },
  canWrite: true,
  canSetAgent: true,
  canOperate: true,
  queryRevision: 0,
  queryListeners: new Set<() => void>(),
  fileError: null as string | null,
  refreshFile: vi.fn(),
  writeFileMock: vi.fn(),
  respond: vi.fn(),
  dismiss: vi.fn(),
  setOrchestratorAgentsMock: vi.fn(),
  setOrchestratorAgentLimitMock: vi.fn(),
  settleThreadMock: vi.fn(),
  openOrchestratorMock: vi.fn(),
  owner: null as EnvironmentOrchestrator | null,
  planItemId: null as TurnItemId | null,
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div data-testid="chat-markdown">{text}</div>,
}));

vi.mock("./OrchestratorListening", () => ({
  useOrchestratorListening: () => ({
    shells: mockState.shells,
    subscriptions: [],
    timeZone: undefined,
  }),
}));

vi.mock("../../state/orchestrators", () => {
  const permissionTrue = Atom.make(true);
  const permissionFalse = Atom.make(false);
  return {
    orchestratorEnvironment: {
      isListedOrchestratorAtom: () => listedOrchestrator,
      brief: (args: unknown) => ({ kind: "brief", args }),
      history: (args: unknown) => {
        mockState.historyQuery(args);
        return { kind: "history" };
      },
      context: (args: unknown) => ({ kind: "context", args }),
      readFile: (args: unknown) => ({ kind: "readFile", args }),
      writeFile: {
        kind: "writeFile",
        permissionAtom: () => (mockState.canWrite ? permissionTrue : permissionFalse),
      },
      setAgent: {
        kind: "setAgent",
        permissionAtom: () => (mockState.canSetAgent ? permissionTrue : permissionFalse),
      },
      setAgentLimit: {
        kind: "setAgentLimit",
        permissionAtom: () => (mockState.canSetAgent ? permissionTrue : permissionFalse),
      },
    },
    useOrchestrator: (ref: ScopedThreadRef) => mockOrchestrator(ref),
    useOrchestratorWork: (ref: ScopedThreadRef) => {
      const host = mockOrchestrator(ref);
      return {
        items: host
          ? orchestratorWork(
              host,
              mockState.shells,
              mockState.arrangement,
              mockState.canOperate,
              new Set(),
            )
          : [],
        queue: [],
      };
    },
    useProjectStandings: () => mockState.standings,
    readOrchestratorArrangement: () => mockState.arrangement,
    useOrchestratorArrangement: () => mockState.arrangement,
    useOrchestratorShells: () => mockState.shells,
    useOrchestratorEnvironmentIds: () => [environmentId],
    useThreadOrchestrator: () => mockState.owner,
  };
});

vi.mock("../../state/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/shell")>()),
  useEnvironmentShellStatus: () => "live",
}));

vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useQuietThreadShell: (ref: ScopedThreadRef | null) => {
    if (!ref) return null;
    const matches = (shell: EnvironmentThreadShell) =>
      shell.environmentId === ref.environmentId && shell.id === ref.threadId;
    if (mockState.quietShell && matches(mockState.quietShell)) return mockState.quietShell;
    return mockState.shells.find(matches) ?? null;
  },
}));

vi.mock("../../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/threads")>();
  return {
    ...actual,
    orchestratorRequestRowsAtom: (chat: EnvironmentThreadShell) => {
      const itemId = mockState.planItemId;
      return itemId === null
        ? actual.orchestratorRequestRowsAtom(chat)
        : Atom.make([
            {
              source: chat,
              status: { phase: "plan" as const },
              detail: undefined,
              userOnly: false,
              requestCount: 1,
              timelineItemId: itemId,
            },
          ]);
    },
  };
});

function subscribeToMockQueries(listener: () => void) {
  mockState.queryListeners.add(listener);
  return () => {
    mockState.queryListeners.delete(listener);
  };
}

function notifyMockQueries() {
  mockState.queryRevision++;
  for (const listener of mockState.queryListeners) listener();
}

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
  useEnvironmentQuery: (query: { readonly kind?: string } | null) => {
    useSyncExternalStore(subscribeToMockQueries, () => mockState.queryRevision);
    if (query === null) return { data: null, error: null, refresh: vi.fn() };
    if (query.kind === "brief") return { data: mockState.brief, error: null, refresh: vi.fn() };
    if (query.kind === "history") {
      return {
        data: { items: mockState.history, nextOffset: null },
        error: null,
        refresh: vi.fn(),
      };
    }
    if (query.kind === "context") {
      return { data: mockState.contextData, error: null, refresh: vi.fn() };
    }
    if (query.kind === "readFile") {
      return {
        data: mockState.fileContent,
        error: mockState.fileError,
        isSuccess: mockState.fileError === null,
        refresh: mockState.refreshFile,
      };
    }
    return { data: null, error: null, refresh: vi.fn() };
  },
}));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => mockState.canOperate,
}));

vi.mock("../../lib/openPullRequestLink", () => ({ useOpenPrLink: () => () => false }));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === threadEnvironment.respondToUserInput
      ? mockState.respond
      : command === threadEnvironment.dismissUserInput
        ? mockState.dismiss
        : mockState.writeFileMock,
}));

vi.mock("../../orchestratorActions", () => ({
  setOrchestratorAgents: (...args: unknown[]) => mockState.setOrchestratorAgentsMock(...args),
  setOrchestratorAgentLimit: (...args: unknown[]) =>
    mockState.setOrchestratorAgentLimitMock(...args),
}));

vi.mock("../../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    settleThread: (...args: unknown[]) => mockState.settleThreadMock(...args),
  }),
}));

vi.mock("../../hooks/useOpenOrchestrator", () => ({
  useOpenOrchestrator: () => mockState.openOrchestratorMock,
}));

function mockOrchestrator(ref: ScopedThreadRef) {
  const global = mockState.arrangement.globalByEnvironmentId.get(ref.environmentId);
  return global?.threadId === ref.threadId
    ? global
    : (mockState.arrangement.orchestrators.find(
        (owner) => owner.environmentId === ref.environmentId && owner.threadId === ref.threadId,
      ) ?? null);
}

function setup() {
  useRightPanelStore.getState().removeThread(orchestratorRef);
  useOrchestratorPanelStore.setState(useOrchestratorPanelStore.getInitialState(), true);
  mockState.standings = new Map();
  mockState.arrangement = {
    orchestrators: [],
    globalByEnvironmentId: new Map(),
    ownerByThreadKey: new Map(),
    ownedThreadTitleByKey: new Map(),
    nestedThreadKeys: new Set(),
  };
  mockState.shells = [];
  mockState.history = [];
  mockState.historyQuery.mockClear();
  mockState.quietShell = makeThreadFixture({
    environmentId,
    id: orchestratorThreadId,
    projectId,
    title: "Server orchestrator",
  });
  mockState.brief = {
    text: "Waiting on caching decision.",
    status: "current",
    updatedAt: "2026-12-08T15:00:00.000Z",
  };
  mockState.contextData = {
    directory: "/tmp/orchestrators/project-1",
    files: [
      { path: "notes.md", size: 25, updatedAt: "2026-12-08T15:00:00.000Z" },
      { path: "workflows/verify.md", size: 40, updatedAt: "2026-12-08T14:55:00.000Z" },
    ],
  };
  mockState.fileContent = {
    text: "# Notes\n\nInitial content",
    version: "v1",
  };
  mockState.fileError = null;
  mockState.refreshFile = vi.fn();
  mockState.canWrite = true;
  appAtomRegistry.set(listedOrchestrator, true);
  mockState.canSetAgent = true;
  mockState.canOperate = true;
  mockState.owner = null;
  mockState.respond.mockReset();
  mockState.dismiss.mockReset();
  mockState.writeFileMock = vi.fn().mockResolvedValue(AsyncResult.success({ version: "v2" }));
  mockState.setOrchestratorAgentsMock = vi.fn().mockResolvedValue(undefined);
  mockState.settleThreadMock = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  mockState.openOrchestratorMock = vi.fn().mockResolvedValue(undefined);
}

function seedProjectChats(idleAddedBy: "user" | "orchestrator" = "user") {
  const waitingAgent = makeThreadFixture({
    environmentId,
    id: ThreadId.make("agent-waiting"),
    projectId,
    title: "Clarify caching strategy",
    stage: "planning",
    hasPendingUserInput: true,
    branch: "feat/cache-strategy",
  });
  const idleAgent = makeThreadFixture({
    environmentId,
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
  const otherProjectChat = makeThreadFixture({
    environmentId,
    id: ThreadId.make("other-idle"),
    projectId,
    title: "Scratch investigation",
  });

  const owner: EnvironmentOrchestrator = {
    environmentId,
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

  mockState.standings = new Map([
    [
      projectStandingKey(projectRef),
      {
        chats: {
          "needs-you": [waitingAgent],
          failed: [],
          working: [],
          idle: [idleAgent, otherProjectChat],
        },
        lastActiveAt: "2026-12-08T15:00:00.000Z",
      },
    ],
  ]);
  mockState.arrangement = arrangeOrchestrators([[environmentId, { orchestrators: [owner] }]]);
  mockState.shells = [mockState.quietShell!, waitingAgent, idleAgent];
  return { waitingAgent, idleAgent, otherProjectChat, owner };
}

function decisionRequests() {
  return ["Release now?", "Update notes?"].map((question) => ({
    requestId: RuntimeRequestId.make(question),
    createdAt: "2026-12-08T14:30:00.000Z",
    questions: [
      {
        id: "choice",
        header: "Release",
        question,
        multiSelect: false,
        options: [{ label: "Wait", description: "Check again later" }],
      },
    ],
    responseCapability: "live" as const,
    dismissible: true,
    decisionCard: { recommended: "Wait" },
  }));
}

describe("OrchestratorWorkspace", () => {
  it.each([false, true])(
    "reveals a plan in its desktop window (via panel: %s)",
    async (viaPanel) => {
      await page.viewport(1280, 800);
      setup();
      const { waitingAgent } = seedProjectChats();
      const threadRef = scopeThreadRef(environmentId, waitingAgent.id);
      const itemId = TurnItemId.make("waiting-plan");
      mockState.planItemId = itemId;
      const revealThreadPopout = vi.fn().mockResolvedValue(undefined);
      using _bridge = stubGlobal("desktopBridge", { revealThreadPopout });
      useThreadPopoutStore.setState({
        popouts: [
          {
            key: scopedThreadKey(threadRef),
            name: "plan-window",
            threadRef,
            window,
            chat: document.createElement("div"),
            popups: document.createElement("div"),
            stopMirroringStyles: () => {},
          },
        ],
      });
      try {
        await using screen = await render(
          <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />,
        );
        await userEvent.click(screen.getByRole("button", { name: "1 chat needs you" }));
        const action = page.getByRole("button", { name: `Open plan in ${waitingAgent.title}` });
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
          ).toMatchObject({ kind: "thread", threadId: waitingAgent.id });
          await screen.rerender(
            <PoppedOutThreadState threadRef={threadRef} panelHost={orchestratorRef} />,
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
        mockState.planItemId = null;
        useThreadPopoutStore.setState({ popouts: [] });
        useRequestTimelineJump.setState({ pending: null });
      }
    },
  );

  it("shows one inline decision at a time without counting it again or losing its draft", async () => {
    setup();
    mockState.quietShell = {
      ...mockState.quietShell!,
      hasPendingUserInput: true,
      pendingDecisionCount: 2,
    };
    const decisions = decisionRequests();
    const pending = Atom.make({ approvals: [], userInputs: decisions });
    using _pending = vi
      .spyOn(environmentThreadDetails, "pendingRequestsAtom")
      .mockReturnValue(pending);
    const view = () => (
      <AppAtomRegistryProvider>
        <NextActions threadRef={orchestratorRef} />
        <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />
      </AppAtomRegistryProvider>
    );
    await using screen = await render(view());
    await expect
      .element(screen.getByRole("button", { name: /needs? you/i }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("heading", { name: "Release now?" })).toBeVisible();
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
    await act(() =>
      appAtomRegistry.set(pending, { approvals: [], userInputs: decisions.slice(0, 1) }),
    );
    await expect.element(pager).not.toBeInTheDocument();
    mockState.quietShell = { ...mockState.quietShell!, pendingDecisionCount: 1 };
    await screen.rerender(view());
    await expect.element(screen.getByRole("button", { name: /Wait .*recommended/i })).toHaveFocus();
    await expect.element(screen.getByRole("textbox")).toHaveValue("After review");
    const { owner, waitingAgent } = seedProjectChats();
    await screen.rerender(view());
    await expect.element(screen.getByRole("button", { name: "1 chat needs you" })).toBeVisible();

    const global = { ...owner, threadId: ThreadId.make("orchestrator:global:1"), agents: [] };
    mockState.arrangement = arrangeOrchestrators([
      [environmentId, { orchestrators: [owner], global }],
    ]);
    await screen.rerender(view());
    await expect.element(screen.getByRole("button", { name: "1 chat needs you" })).toBeVisible();
    mockState.quietShell = { ...mockState.quietShell!, hasPendingApprovals: true };
    mockState.shells = [mockState.quietShell, waitingAgent];
    await screen.rerender(view());
    await userEvent.click(screen.getByRole("button", { name: "2 chats need you" }));
    await expect
      .element(page.getByRole("button", { name: "Open approval in Server orchestrator" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: `Open question in ${waitingAgent.title}` }))
      .toBeVisible();
  });

  it("submits decisions once and respects focus through retries and delayed removal", async () => {
    setup();
    const decisions = decisionRequests();
    const pending = Atom.make({ approvals: [], userInputs: decisions });
    using _pending = vi
      .spyOn(environmentThreadDetails, "pendingRequestsAtom")
      .mockReturnValue(pending);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <div data-chat-composer-overlay>
          <NextActions threadRef={orchestratorRef} />
          <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Draft" />
        </div>
      </AppAtomRegistryProvider>,
    );
    const choice = screen.getByRole("button", { name: /Wait .*recommended/i });
    const draft = screen.getByRole("textbox", { name: "Draft" });
    const answer = Promise.withResolvers<AsyncResult.AsyncResult<void, Error>>();
    mockState.respond.mockReturnValueOnce(answer.promise);
    choice.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(choice).toHaveAttribute("aria-disabled", "true");
    await expect.element(choice).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(mockState.respond).toHaveBeenCalledTimes(1);
    expect(mockState.respond).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId: orchestratorThreadId,
        requestId: "Release now?",
        answers: { choice: "Wait" },
      },
    });
    await act(async () => answer.resolve(AsyncResult.fail(new Error("Retry"))));
    await expect.element(choice).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Other…" }));
    const custom = screen.getByRole("textbox", { name: "Custom answer" });
    await userEvent.fill(custom, "After review");
    const submit = screen.getByRole("button", { name: "Send answer" });
    const retry = Promise.withResolvers<AsyncResult.AsyncResult<void, Error>>();
    mockState.respond.mockReturnValueOnce(retry.promise);
    submit.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(submit).toHaveAttribute("aria-disabled", "true");
    await expect.element(submit).toHaveFocus();
    draft.element().focus();
    await act(async () => retry.resolve(AsyncResult.fail(new Error("Retry"))));
    await expect.element(draft).toHaveFocus();
    await expect.element(submit).toBeEnabled();
    await expect.element(custom).toHaveValue("After review");

    mockState.respond.mockResolvedValueOnce(AsyncResult.success(undefined));
    submit.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(submit).toHaveFocus();
    expect(mockState.respond).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        threadId: orchestratorThreadId,
        requestId: "Release now?",
        answers: { choice: "After review" },
      },
    });
    await act(() =>
      appAtomRegistry.set(pending, { approvals: [], userInputs: decisions.slice(1) }),
    );
    await expect.element(choice).toHaveFocus();
    await expect.element(screen.getByRole("heading", { name: "Update notes?" })).toBeVisible();

    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    const removal = Promise.withResolvers<AsyncResult.AsyncResult<void>>();
    mockState.dismiss.mockReturnValueOnce(removal.promise);
    dismiss.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(dismiss).toHaveAttribute("aria-disabled", "true");
    await expect.element(dismiss).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(mockState.dismiss).toHaveBeenCalledTimes(1);
    await act(async () => removal.resolve(AsyncResult.success(undefined)));
    expect(mockState.respond).toHaveBeenCalledTimes(3);
    expect(mockState.dismiss).toHaveBeenCalledWith({
      environmentId,
      input: { threadId: orchestratorThreadId, requestId: "Update notes?" },
    });
    await act(() => appAtomRegistry.set(pending, { approvals: [], userInputs: [] }));
    await expect.element(draft).toHaveFocus();
  });

  it("switches composer activity without hiding requests and preserves worker and Hub navigation", async () => {
    await page.viewport(1280, 800);
    setup();
    const { idleAgent, owner } = seedProjectChats("orchestrator");
    const current = mockState.standings.get(projectStandingKey(projectRef))!;
    const active = {
      ...idleAgent,
      pullRequests: [
        {
          host: "github.com",
          repository: "example/app",
          number: 42,
          url: "https://github.com/example/app/pull/42",
          source: "manual",
          linkedAt: idleAgent.createdAt,
          snapshot: null,
          stack: null,
        },
      ],
      pendingBackgroundTasks: [{ kind: "subagent", taskId: "active-background" }],
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: idleAgent.modelSelection.instanceId,
        providerName: null,
        lastError: null,
        updatedAt: idleAgent.updatedAt,
      },
      latestRun: {
        runId: RunId.make("active"),
        status: "completed",
        requestedAt: null,
        startedAt: idleAgent.createdAt,
        completedAt: idleAgent.updatedAt,
        assistantMessageId: null,
      },
    } as const;
    function setWorking(working: EnvironmentThreadShell[]) {
      mockState.standings = new Map(mockState.standings);
      mockState.standings.set(projectStandingKey(projectRef), {
        ...current,
        chats: {
          ...current.chats,
          idle: current.chats.idle.filter(({ id }) => id !== idleAgent.id),
          working,
        },
      });
    }
    const duplicate = {
      ...active,
      id: ThreadId.make("second-worker"),
      title: "Review wording",
      pullRequests: [
        {
          ...active.pullRequests[0],
          host: "GitHub.com",
          repository: "Example/App",
          url: "https://GitHub.com/Example/App/pull/42",
        },
      ],
    };
    mockState.quietShell = {
      ...mockState.quietShell!,
      snoozedUntil: "9999-12-31T23:59:59.000Z",
      snoozedAt: "2026-12-08T15:00:00.000Z",
      pullRequests: [
        {
          ...active.pullRequests[0],
          number: 99,
          url: "https://github.com/example/app/pull/99",
        },
      ],
    };
    setWorking([]);
    useOrchestratorPanelStore.getState().setView(orchestratorRef, "context");
    useOrchestratorPanelStore.getState().setFilter(orchestratorRef, "needs-you");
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
    });
    const workspace = (showGoal = true) => (
      <AppAtomRegistryProvider>
        <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />
        <div data-chat-composer-overlay>
          <OrchestratorComposerActivity
            threadRef={orchestratorRef}
            projectRef={projectRef}
            goal={showGoal ? goal : null}
          />
          <div contentEditable data-testid="composer-editor" role="textbox" />
        </div>
      </AppAtomRegistryProvider>
    );
    await using screen = await render(workspace(false));

    const status = screen.getByRole("status");
    await expect.element(status).toBeEmptyDOMElement();
    await expect
      .element(screen.getByRole("region", { name: "Active work" }))
      .not.toBeInTheDocument();
    const announcement = status.element();
    setWorking([active]);
    await act(() => appAtomRegistry.set(listedOrchestrator, false));
    await screen.rerender(workspace());
    await expect.element(status).toBeEmptyDOMElement();
    await expect.element(screen.getByRole("button", { name: "Agents 1" })).not.toBeInTheDocument();
    await act(() => appAtomRegistry.set(listedOrchestrator, true));
    await screen.rerender(workspace());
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
    await screen.rerender(workspace());
    const prPill = screen.getByRole("button", { name: "PRs 1" });
    await userEvent.click(prPill);
    await expect.element(screen.getByText("Linked pull requests", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "#42" })).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "#99" })).not.toBeInTheDocument();
    const otherPullRequest = {
      ...active.pullRequests[0],
      number: 43,
      url: "https://github.com/example/app/pull/43",
    };
    const merged = {
      ...duplicate,
      pullRequests: [
        {
          ...duplicate.pullRequests[0]!,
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
    } as const;
    const withBoth = { ...active, pullRequests: [...active.pullRequests, otherPullRequest] };
    setWorking([withBoth, duplicate]);
    await screen.rerender(workspace());
    screen.getByRole("link", { name: "#42" }).element().focus();
    setWorking([withBoth, merged]);
    await screen.rerender(workspace());
    await expect.element(prPill).toHaveFocus();
    await expect.element(screen.getByRole("link", { name: "#43" })).toBeVisible();
    setWorking([active, merged]);
    await screen.rerender(workspace());
    await expect.element(prPill).not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: "#42" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Agents 2" })).toHaveFocus();
    setWorking([active]);
    await screen.rerender(workspace());
    await expect.element(prPill).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(prPill);
    await userEvent.click(screen.getByRole("button", { name: "Agents 1" }));
    await expect.element(screen.getByRole("link", { name: "#42" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /1 chat needs you/i })).toBeVisible();
    await expect.element(worker).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /show \d+ more/i }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open orchestrator hub" }));
    expect(useOrchestratorPanelStore.getState().viewByThreadKey[threadKey(orchestratorRef)]).toBe(
      "context",
    );
    await userEvent.click(screen.getByRole("button", { name: "Close orchestrator hub" }));
    worker.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });
    const overflowWorkers = [
      active,
      ...[2, 3, 4, 5, 6].map((n) => ({
        ...active,
        id: ThreadId.make(`worker-${n}`),
        title: `Worker ${n}`,
      })),
    ];
    setWorking(overflowWorkers);
    await screen.rerender(workspace());
    const activity = screen.getByRole("list", { name: "Project activity" });
    const list = activity.element();
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    await expect.element(screen.getByRole("button", { name: "Agents 6" })).toBeVisible();
    worker.element().focus();
    for (let i = 2; i <= 6; i++) await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: /^Worker 6\b/ })).toHaveFocus();
    expect(list.scrollTop).toBeGreaterThan(0);
    setWorking(overflowWorkers.slice(0, 3));
    await screen.rerender(workspace());
    await expect.element(screen.getByRole("button", { name: "Agents 3" })).toHaveFocus();
    worker.element().focus();
    setWorking(overflowWorkers.slice(1, 3));
    await screen.rerender(workspace());
    await expect.element(screen.getByRole("button", { name: "Agents 2" })).toHaveFocus();
    setWorking(overflowWorkers);
    await screen.rerender(workspace());
    await act(() => appAtomRegistry.set(listedOrchestrator, false));
    await screen.rerender(workspace(false));
    prPill.element().focus();
    setWorking([]);
    await screen.rerender(workspace(false));
    await expect.element(screen.getByRole("textbox")).toHaveFocus();
  });

  it("toggles the hub panel from OrchestratorStanding and peeks an agent from the status popover", async () => {
    setup();
    const { waitingAgent } = seedProjectChats();
    await using screen = await render(
      <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />,
    );

    const hubButton = screen.getByRole("button", { name: "Open orchestrator hub" });
    await userEvent.click(hubButton);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, orchestratorRef)).toBe(
      "hub",
    );

    await userEvent.click(screen.getByRole("button", { name: "Close orchestrator hub" }));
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

  it("filters agents vs other chats and triggers peek, settle, and add/remove in OrchestratorPanel", async () => {
    await page.viewport(1280, 800);
    setup();
    const { waitingAgent, idleAgent, otherProjectChat } = seedProjectChats();
    await using screen = await render(
      <ToastProvider>
        <OrchestratorPanel threadRef={orchestratorRef} />
      </ToastProvider>,
    );

    await expect.element(screen.getByText("Orchestrator agents")).toBeVisible();
    await expect.element(screen.getByText("Other project chats")).toBeVisible();
    await expect.element(screen.getByText("Question", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("#108")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: `Open question in ${waitingAgent.title}` }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Agents/i }));
    await expect.element(screen.getByText(waitingAgent.title)).toBeVisible();
    await expect.element(screen.getByText(idleAgent.title)).toBeVisible();
    await expect.element(screen.getByText(otherProjectChat.title)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "1 chat needs you" }));
    await expect.element(screen.getByText(waitingAgent.title)).toBeVisible();
    await expect.element(screen.getByText(idleAgent.title)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /^All/i }));
    await userEvent.click(
      screen.getByRole("button", { name: `Peek ${idleAgent.title} in right panel` }),
    );
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });

    mockState.settleThreadMock.mockResolvedValueOnce(AsyncResult.fail(new Error("Cannot settle")));
    await userEvent.click(screen.getByRole("button", { name: `Settle ${idleAgent.title}` }));
    await expect.element(screen.getByText("Failed to settle thread")).toBeVisible();
    expect(mockState.settleThreadMock).toHaveBeenCalledWith(
      scopeThreadRef(environmentId, idleAgent.id),
    );

    await userEvent.click(
      screen.getByRole("button", { name: `Add to orchestrator: ${otherProjectChat.title}` }),
    );
    expect(mockState.setOrchestratorAgentsMock).toHaveBeenCalledWith([
      {
        ref: scopeThreadRef(environmentId, otherProjectChat.id),
        orchestratorThreadId,
      },
    ]);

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

  it("keeps global work in one environment and gives live chats precedence over archived history", async () => {
    await page.viewport(1280, 800);
    setup();
    const { waitingAgent, owner } = seedProjectChats();
    const global = { ...owner, threadId: ThreadId.make("orchestrator:global:1"), agents: [] };
    const globalRef = scopeThreadRef(environmentId, global.threadId);
    const shipped = makeThreadFixture({
      environmentId,
      projectId: ProjectId.make("project-2"),
      id: ThreadId.make("shipped"),
      title: "Publish docs",
      settledOverride: "settled",
    });
    const project: EnvironmentOrchestrator = {
      ...owner,
      olderAgentCount: 2,
      agents: [
        {
          ...owner.agents[0]!,
          task: {
            outcome: "confirmed",
            nextAction: "Check the published docs",
            dependsOn: [shipped.id],
            launchedDependencies: [shipped.id],
            attempts: 0,
            updatedAt: owner.createdAt,
            evidence: [],
          },
        },
      ],
    };
    mockState.arrangement = arrangeOrchestrators([
      [environmentId, { orchestrators: [project], global }],
    ]);
    mockState.quietShell = makeThreadFixture({ environmentId, projectId, id: global.threadId });
    mockState.shells = [
      waitingAgent,
      shipped,
      makeThreadFixture({
        environmentId: EnvironmentId.make("env-2"),
        id: ThreadId.make("other-request"),
        title: "Remote approval",
        hasPendingApprovals: true,
      }),
    ];
    const updatedAt = owner.createdAt;
    mockState.history = [
      { threadId: waitingAgent.id, projectId, title: "Stale approval", archived: true, updatedAt },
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
    ];
    mockState.canOperate = false;
    await using screen = await render(<OrchestratorPanel threadRef={globalRef} />);
    await expect
      .element(screen.getByRole("region", { name: "Inbox" }).getByText(waitingAgent.title))
      .toBeVisible();
    await expect.element(screen.getByText("Remote approval")).not.toBeInTheDocument();
    expect(mockState.historyQuery).not.toHaveBeenCalled();
    const openWorker = async () => {
      useRightPanelStore.getState().open(globalRef, "hub");
      await userEvent.click(screen.getByRole("link", { name: shipped.title }));
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, globalRef),
      ).toMatchObject({ kind: "thread", threadId: shipped.id });
      expect(screen.router?.state.location.pathname).toBe("/");
    };
    await expect.element(screen.getByText("Waits for")).toBeVisible();
    await openWorker();
    await userEvent.click(screen.getByText("History", { exact: true }));
    await openWorker();
    await expect.element(screen.getByText("Old title")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Stale approval")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Install build")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Unarchive/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByText(/Evidence/));
    await expect.element(screen.getByText("Verified build 24")).toBeVisible();
    await userEvent.fill(screen.getByRole("searchbox", { name: "Search history" }), "Studio");
    await expect.element(screen.getByText(shipped.title)).not.toBeInTheDocument();
    expect(mockState.historyQuery).toHaveBeenLastCalledWith({
      environmentId,
      input: { orchestratorThreadId: global.threadId, query: "Studio", offset: 0 },
    });
    await userEvent.click(screen.getByRole("link", { name: "Studio notes" }));
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/env-1/attached"));
    useRightPanelStore.getState().removeThread(globalRef);
  });

  it("lists queued launches above the chats and changes how many agents work at once", async () => {
    setup();
    const { owner } = seedProjectChats();
    const queued = ThreadId.make("thread:queued");
    mockState.arrangement = arrangeOrchestrators([
      [
        environmentId,
        {
          orchestrators: [
            {
              ...owner,
              agentLimit: 2,
              queue: [{ threadId: queued, title: "Fix the export", queuedAt: owner.createdAt }],
            },
          ],
        },
      ],
    ]);
    await using screen = await render(
      <ToastProvider>
        <OrchestratorPanel threadRef={orchestratorRef} />
      </ToastProvider>,
    );

    await expect.element(screen.getByText("Fix the export")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "More agents at once" }));
    expect(mockState.setOrchestratorAgentLimitMock).toHaveBeenCalledWith(orchestratorRef, 3);

    await userEvent.click(
      screen.getByRole("button", { name: "Remove Fix the export from the queue" }),
    );
    expect(mockState.setOrchestratorAgentsMock).toHaveBeenCalledWith([
      { ref: scopeThreadRef(environmentId, queued), orchestratorThreadId: null, queuedOnly: true },
    ]);
  });

  it("supports quick-create chips, markdown preview default, and Cmd+S save in OrchestratorContext", async () => {
    setup();
    await using screen = await render(<OrchestratorContext threadRef={orchestratorRef} />);

    await expect
      .element(screen.getByRole("button", { name: "Create preferences.md" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy folder path" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await expect.element(screen.getByTestId("chat-markdown")).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "notes.md" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await expect.element(editor).toBeVisible();
    await userEvent.fill(editor, "# Notes\n\nUpdated via shortcut");
    await expect.element(screen.getByText("Unsaved")).toBeVisible();

    await userEvent.keyboard("{Meta>}s{/Meta}");
    expect(mockState.writeFileMock).toHaveBeenCalledWith({
      environmentId,
      input: {
        orchestratorThreadId,
        path: "notes.md",
        text: "# Notes\n\nUpdated via shortcut",
        expectedVersion: "v1",
      },
    });
  });

  it("keeps an edit back to the pre-save text while the read result is still stale", async () => {
    setup();
    const previousText = mockState.fileContent.text;
    const savedText = "Saved text";
    await using screen = await render(<OrchestratorContext threadRef={orchestratorRef} />);
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    const save = screen.getByRole("button", { name: "Save" });

    await userEvent.fill(editor, savedText);
    await userEvent.click(save);
    await expect.element(save).toBeDisabled();
    await userEvent.fill(editor, previousText);
    await expect.element(editor).toHaveValue(previousText);
    await expect.element(screen.getByText("Unsaved")).toBeVisible();

    mockState.fileContent = { text: savedText, version: "v2" };
    await act(notifyMockQueries);
    await expect.element(editor).toHaveValue(previousText);
    await expect.element(save).toBeEnabled();
  });

  it("keeps the editor draft when the hub closes and resets the chat filter from the standing popover", async () => {
    setup();
    const { otherProjectChat } = seedProjectChats();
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
    await using screen = await render(<Workspace />);

    await userEvent.click(screen.getByRole("button", { name: "Open orchestrator hub" }));
    await userEvent.click(screen.getByRole("button", { name: /Agents/i }));
    await expect.element(screen.getByText(otherProjectChat.title)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Context" }));
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Keep this draft");

    await userEvent.click(screen.getByRole("button", { name: "Close orchestrator hub" }));
    await expect.element(editor).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open orchestrator hub" }));
    await expect.element(editor).toHaveValue("Keep this draft");

    await userEvent.click(screen.getByRole("button", { name: "1 chat needs you" }));
    await userEvent.click(page.getByRole("button", { name: "All chats" }));
    await expect.element(screen.getByText(otherProjectChat.title)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Context" }));
    await expect.element(editor).toHaveValue("Keep this draft");

    const save = Promise.withResolvers<AsyncResult.AsyncResult<{ version: string }, Error>>();
    mockState.writeFileMock.mockReturnValueOnce(save.promise);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await userEvent.click(screen.getByRole("button", { name: /^Chats/ }));
    await act(async () => save.resolve(AsyncResult.fail(new Error("Write failed"))));
    await userEvent.click(screen.getByRole("button", { name: "Context" }));
    await expect.element(editor).toHaveValue("Keep this draft");
    await expect.element(screen.getByRole("alert")).toBeVisible();
  });

  it("does not open a quick-created file after the user leaves the list", async () => {
    setup();
    const creation = Promise.withResolvers<AsyncResult.AsyncResult<{ version: string }>>();
    mockState.writeFileMock.mockReturnValueOnce(creation.promise);
    await using screen = await render(<OrchestratorContext threadRef={orchestratorRef} />);
    await userEvent.click(screen.getByRole("button", { name: "Create preferences.md" }));
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Different file");

    await act(async () => creation.resolve(AsyncResult.success({ version: "v2" })));
    await expect.element(editor).toHaveValue("Different file");
  });

  it("ignores a create that finishes during the hub exit animation", async () => {
    setup();
    useRightPanelStore.getState().open(orchestratorRef, "hub");
    const creation = Promise.withResolvers<AsyncResult.AsyncResult<{ version: string }>>();
    mockState.writeFileMock.mockReturnValueOnce(creation.promise);
    await using screen = await render(<OrchestratorContext threadRef={orchestratorRef} />);
    await userEvent.click(screen.getByRole("button", { name: "Create preferences.md" }));

    // The right-panel state closes before the animated surface unmounts.
    await act(async () => {
      useRightPanelStore.getState().toggle(orchestratorRef, "hub");
      creation.resolve(AsyncResult.success({ version: "v2" }));
    });
    await expect.element(screen.getByRole("button", { name: /notes\.md/i })).toBeVisible();
  });

  it("drops reverted drafts and shows an external deletion without discarding new edits", async () => {
    setup();
    await using screen = await render(<OrchestratorContext threadRef={orchestratorRef} />);
    await userEvent.click(screen.getByRole("button", { name: /notes\.md/i }));
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByRole("textbox", { name: "notes.md" });
    await userEvent.fill(editor, "Temporary text");
    await userEvent.fill(editor, mockState.fileContent.text);

    mockState.fileContent = { text: "Agent updated the file", version: "v2" };
    await act(notifyMockQueries);
    await expect.element(editor).toHaveValue("Agent updated the file");

    await userEvent.fill(editor, "Same edit from two clients");
    mockState.fileContent = { text: "Same edit from two clients", version: "v3" };
    await act(notifyMockQueries);
    mockState.fileContent = { text: "A later edit", version: "v4" };
    await act(notifyMockQueries);
    await expect.element(editor).toHaveValue("A later edit");
    await userEvent.fill(editor, "Keep these edits");

    mockState.contextData.files = mockState.contextData.files.filter(
      ({ path }) => path !== "notes.md",
    );
    await act(notifyMockQueries);
    expect(mockState.refreshFile).toHaveBeenCalledOnce();

    mockState.fileError = "This file no longer exists.";
    await act(notifyMockQueries);
    await expect.element(screen.getByText("This file no longer exists.")).toBeVisible();
    await expect.element(editor).toHaveValue("Keep these edits");
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockState.refreshFile).toHaveBeenCalledTimes(2);
    await expect.element(editor).toHaveValue("Keep these edits");
  });

  it("shows orchestrator ownership pill with waiting count in ThreadOrchestratorButton", async () => {
    setup();
    const { waitingAgent, owner } = seedProjectChats();
    mockState.owner = owner;
    await using screen = await render(
      <ThreadOrchestratorButton
        threadRef={scopeThreadRef(environmentId, waitingAgent.id)}
        projectRef={projectRef}
      />,
    );

    const button = screen.getByRole("button", {
      name: "Return to Server orchestrator (1 needs you)",
    });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);
    expect(mockState.openOrchestratorMock).toHaveBeenCalledWith(owner);
  });
});
