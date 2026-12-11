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
  type ProjectStanding,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  type OrchestratorBrief,
  type OrchestratorContextFile,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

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
import { useRequestTimelineJump } from "../chat/requestTimelineJump";
import { OrchestratorContext } from "./OrchestratorContext";
import { OrchestratorPanel } from "./OrchestratorPanel";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { OrchestratorStanding } from "./OrchestratorStanding";
import { ThreadOrchestratorButton } from "./ThreadOrchestratorButton";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const orchestratorThreadId = ThreadId.make("orchestrator:1");
const orchestratorRef = scopeThreadRef(environmentId, orchestratorThreadId);
const projectRef = scopeProjectRef(environmentId, projectId);

const mockState = vi.hoisted(() => ({
  standings: new Map<string, ProjectStanding>(),
  arrangement: {
    orchestrators: [] as EnvironmentOrchestrator[],
    ownerByThreadKey: new Map<string, EnvironmentOrchestrator>(),
    ownedThreadTitleByKey: new Map<string, string>(),
    nestedThreadKeys: new Set<string>(),
  } as OrchestratorArrangement,
  shells: [] as EnvironmentThreadShell[],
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
  OrchestratorListening: () => null,
}));

vi.mock("../../state/orchestrators", () => {
  const permissionTrue = Atom.make(true);
  const permissionFalse = Atom.make(false);
  return {
    orchestratorEnvironment: {
      isListedOrchestratorAtom: () => permissionTrue,
      brief: (args: unknown) => ({ kind: "brief", args }),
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
    useOrchestrator: () =>
      mockState.arrangement.orchestrators.find(
        (orchestrator) => orchestrator.threadId === orchestratorThreadId,
      ) ?? null,
    useProjectStandings: () => mockState.standings,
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
  useQuietThreadShell: () => mockState.quietShell,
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

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockState.writeFileMock,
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

function setup() {
  useRightPanelStore.getState().removeThread(orchestratorRef);
  useOrchestratorPanelStore.setState(useOrchestratorPanelStore.getInitialState(), true);
  mockState.standings = new Map();
  mockState.arrangement = {
    orchestrators: [],
    ownerByThreadKey: new Map(),
    ownedThreadTitleByKey: new Map(),
    nestedThreadKeys: new Set(),
  };
  mockState.shells = [];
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
  mockState.canSetAgent = true;
  mockState.canOperate = true;
  mockState.owner = null;
  mockState.writeFileMock = vi.fn().mockResolvedValue(AsyncResult.success({ version: "v2" }));
  mockState.setOrchestratorAgentsMock = vi.fn().mockResolvedValue(undefined);
  mockState.settleThreadMock = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
  mockState.openOrchestratorMock = vi.fn().mockResolvedValue(undefined);
}

function seedProjectChats() {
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
        addedBy: "user",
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

describe("OrchestratorWorkspace", () => {
  it.each([false, true])(
    "reveals a plan in its desktop window (via panel: %s)",
    async (viaPanel) => {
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
        const action = screen.getByRole("button", { name: `Open plan in ${waitingAgent.title}` });
        if (viaPanel) {
          await act(() => {
            action
              .element()
              .dispatchEvent(
                new MouseEvent("click", { bubbles: true, ctrlKey: true, metaKey: true }),
              );
          });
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
          await userEvent.click(action);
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

  it("links to active chats beside requests and opens overflow without replacing the Hub toggle", async () => {
    setup();
    const { idleAgent } = seedProjectChats();
    const current = mockState.standings.get(projectStandingKey(projectRef))!;
    const active = {
      ...idleAgent,
      latestRun: {
        runId: RunId.make("active"),
        status: "running",
        requestedAt: null,
        startedAt: null,
        completedAt: null,
        assistantMessageId: null,
      },
    } as const;
    function setWorking(working: EnvironmentThreadShell[]) {
      mockState.standings.set(projectStandingKey(projectRef), {
        ...current,
        chats: {
          ...current.chats,
          idle: current.chats.idle.filter(({ id }) => id !== idleAgent.id),
          working,
        },
      });
    }
    setWorking([active]);
    useOrchestratorPanelStore.getState().setView(orchestratorRef, "context");
    useOrchestratorPanelStore.getState().setFilter(orchestratorRef, "needs-you");
    await using screen = await render(
      <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />,
    );

    await expect.element(screen.getByRole("status")).toHaveTextContent("1 chat working");
    await expect.element(screen.getByRole("button", { name: /1 chat needs you/i })).toBeVisible();
    const worker = screen.getByRole("button", {
      name: `${idleAgent.title} Stage: In review, step 5 of 7 Working`,
    });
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
    await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });
    setWorking([
      active,
      ...[2, 3, 4].map((n) => ({
        ...active,
        id: ThreadId.make(`worker-${n}`),
        title: `Worker ${n}`,
      })),
    ]);
    await screen.rerender(
      <OrchestratorStanding threadRef={orchestratorRef} projectRef={projectRef} />,
    );
    await expect
      .element(screen.getByRole("button", { name: /^Worker 4\b/ }))
      .not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    const { viewByThreadKey, filterByThreadKey } = useOrchestratorPanelStore.getState();
    expect(viewByThreadKey[threadKey(orchestratorRef)]).toBe("chats");
    expect(filterByThreadKey[threadKey(orchestratorRef)]).toBe("all");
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
    await expect.element(screen.getByText("Question", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Planning", { exact: true })).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: `Peek ${waitingAgent.title} in right panel` }),
    );
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: waitingAgent.id });
  });

  it("filters agents vs other chats and triggers peek, settle, and add/remove in OrchestratorPanel", async () => {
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
      { ref: scopeThreadRef(environmentId, queued), orchestratorThreadId: null },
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
    await userEvent.click(screen.getByRole("button", { name: "All chats" }));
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
