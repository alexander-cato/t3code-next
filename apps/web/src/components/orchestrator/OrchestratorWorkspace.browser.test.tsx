import "~/index.css";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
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
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { makeThreadFixture } from "../../test-fixtures";
import { render } from "../../../test/render";
import { OrchestratorContext } from "./OrchestratorContext";
import { OrchestratorPanel } from "./OrchestratorPanel";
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
  writeFileMock: vi.fn(),
  setOrchestratorAgentsMock: vi.fn(),
  settleThreadMock: vi.fn(),
  openOrchestratorMock: vi.fn(),
  owner: null as EnvironmentOrchestrator | null,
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
    },
    useProjectStandings: () => mockState.standings,
    useOrchestratorArrangement: () => mockState.arrangement,
    useOrchestratorShells: () => mockState.shells,
    useOrchestratorEnvironmentIds: () => [environmentId],
    useThreadOrchestrator: () => mockState.owner,
  };
});

vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useQuietThreadShell: () => mockState.quietShell,
}));

vi.mock("../../state/query", () => ({
  formatEnvironmentQueryError: () => "Error",
  useEnvironmentQuery: (query: { readonly kind?: string } | null) => {
    if (query === null) return { data: null, error: null, refresh: vi.fn() };
    if (query.kind === "brief") return { data: mockState.brief, error: null, refresh: vi.fn() };
    if (query.kind === "context") {
      return { data: mockState.contextData, error: null, refresh: vi.fn() };
    }
    if (query.kind === "readFile") {
      return { data: mockState.fileContent, error: null, refresh: vi.fn() };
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
  mockState.standings = new Map();
  mockState.arrangement = {
    orchestrators: [],
    ownerByThreadKey: new Map(),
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
        addedBy: "user",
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
  mockState.arrangement = {
    orchestrators: [owner],
    ownerByThreadKey: new Map([
      [threadKey(scopeThreadRef(environmentId, waitingAgent.id)), owner],
      [threadKey(scopeThreadRef(environmentId, idleAgent.id)), owner],
    ]),
    nestedThreadKeys: new Set(),
  };
  mockState.shells = [mockState.quietShell!, waitingAgent, idleAgent];
  return { waitingAgent, idleAgent, otherProjectChat, owner };
}

describe("OrchestratorWorkspace", () => {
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

    await userEvent.click(screen.getByRole("button", { name: /1 needs you/i }));
    await expect.element(screen.getByText("Question")).toBeVisible();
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
    await using screen = await render(<OrchestratorPanel threadRef={orchestratorRef} />);

    await expect.element(screen.getByText("Orchestrator agents")).toBeVisible();
    await expect.element(screen.getByText("Other project chats")).toBeVisible();
    await expect.element(screen.getByText("Question")).toBeVisible();
    await expect.element(screen.getByText("#108")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Agents/i }));
    await expect.element(screen.getByText(waitingAgent.title)).toBeVisible();
    await expect.element(screen.getByText(otherProjectChat.title)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Needs you 1" }));
    await expect.element(screen.getByText(waitingAgent.title)).toBeVisible();
    await expect.element(screen.getByText(idleAgent.title)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /^All/i }));
    await userEvent.click(
      screen.getByRole("button", { name: `Peek ${idleAgent.title} in right panel` }),
    );
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, orchestratorRef),
    ).toMatchObject({ kind: "thread", threadId: idleAgent.id });

    await userEvent.click(screen.getByRole("button", { name: `Settle ${idleAgent.title}` }));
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
