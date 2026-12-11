import {
  type EnvironmentOrchestrator,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type OrchestratorProject, orchestratorProjects } from "../../orchestratorProjects";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import {
  arrangeSidebarOrchestrators,
  folderVisibleOrchestratorRows,
  ORCHESTRATOR_AGENT_PREVIEW_COUNT,
  ORCHESTRATOR_PROJECT_COUNT,
  orchestratorRowStatus,
  pickPrimaryOrchestratorRow,
  resolveOrchestratorFolderDot,
  type OrchestratorRowStatus,
  sidebarOrchestratorThreadKeys,
} from "./SidebarOrchestrators.logic";

const environmentId = EnvironmentId.make("env");

const project = (id: string, overrides: Partial<Project> = {}): Project => ({
  id: ProjectId.make(id),
  environmentId,
  title: id,
  workspaceRoot: `/projects/${id}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  scripts: [],
  ...overrides,
});

const orchestrator = (
  projectId: string,
  agentIds: ReadonlyArray<string> = [],
): EnvironmentOrchestrator => ({
  environmentId,
  threadId: ThreadId.make(`o-${projectId}`),
  projectId: ProjectId.make(projectId),
  title: "Orchestrator",
  createdAt: "2026-12-01T00:00:00.000Z",
  agents: agentIds.map((agentId) => ({
    threadId: ThreadId.make(agentId),
    projectId: ProjectId.make("other"),
    title: agentId,
    addedBy: "user",
    settled: agentId.startsWith("settled"),
  })),
  olderAgentCount: 0,
  contextUpdatedAt: null,
});

const list = (
  projects: ReadonlyArray<Project>,
  orchestrators: ReadonlyArray<EnvironmentOrchestrator> = [],
) =>
  orchestratorProjects({
    groups: buildSidebarProjectSnapshots({
      projects,
      settings: {
        sidebarProjectGroupingMode: "separate",
        sidebarProjectGroupingOverrides: {},
      },
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: (id) => `label ${id}`,
    }),
    environmentIds: [environmentId, EnvironmentId.make("laptop")],
    orchestrators,
  });

const arrange = (
  projects: ReadonlyArray<OrchestratorProject>,
  input: Partial<Parameters<typeof arrangeSidebarOrchestrators>[0]> = {},
) =>
  arrangeSidebarOrchestrators({
    projects,
    statusOf: () => null,
    scopedProjectKeys: null,
    hiddenThreadKeys: new Set(),
    pinnedThreadKeys: new Set(),
    expandedKeys: [],
    showAll: false,
    openThreadKey: null,
    ...input,
  });

describe("orchestratorProjects", () => {
  it("keeps the sidebar's order and leaves out hidden, scratch and unsupported projects", () => {
    const rows = list(
      [
        project("a"),
        project("hidden", { archivedAt: "2026-12-02T00:00:00.000Z" }),
        project("scratch", { isScratch: true }),
        project("far", { environmentId: EnvironmentId.make("old-server") }),
        project("pinned", { pinnedAt: "2026-12-02T00:00:00.000Z" }),
      ],
      [orchestrator("a")],
    );
    expect(rows.map((row) => [row.project.title, row.orchestrator?.threadId])).toEqual([
      ["pinned", undefined],
      ["a", "o-a"],
    ]);
  });

  it("keeps an archived project while it has an orchestrator chat", () => {
    const archivedAt = "2026-12-02T00:00:00.000Z";
    const rows = list(
      [project("opened", { archivedAt }), project("never", { archivedAt }), project("a")],
      [orchestrator("opened")],
    );
    expect(rows.map((row) => row.project.title)).toEqual(["a", "opened"]);
  });

  it("names the environment only for projects that share a name", () => {
    const rows = list([
      project("a"),
      project("b"),
      project("a", { environmentId: EnvironmentId.make("laptop") }),
    ]);
    expect(rows.map((row) => row.environmentLabel)).toEqual(["label env", null, "label laptop"]);
  });
});

describe("arrangeSidebarOrchestrators", () => {
  const ids = Array.from({ length: 20 }, (_, index) => `p${index}`);
  const statuses: Record<string, OrchestratorRowStatus> = {
    p1: { kind: "needs-you", count: 2 },
    p10: { kind: "idle", count: 4 },
    p12: { kind: "working", count: 1 },
    p14: { kind: "failed", count: 1 },
    p16: { kind: "needs-you", count: 1 },
    p17: { kind: "quiet", activeAt: "2026-12-01T00:00:00.000Z" },
  };
  const projectsWithOrchestrators = list(
    ids.map((id) => project(id)),
    ids.map((id) => orchestrator(id, id === "p19" ? ["agent"] : [])),
  );
  const statusOf = (row: OrchestratorProject) => statuses[row.project.title] ?? null;

  it("hides inactive projects without orchestrators when unscoped, while keeping allRows for folders and picker", () => {
    const inactiveProjects = list(
      ids.slice(0, 5).map((id) => project(id)),
      [],
    );
    const arranged = arrange(inactiveProjects, { statusOf });
    expect(arranged.rows).toEqual([]);
    expect(arranged.allRows.map((row) => row.project.title)).toEqual(ids.slice(0, 5));
    expect(arranged.moreCount).toBe(0);
    expect(arranged.needsYouCount).toBe(0);
  });

  it("shows active orchestrators up to the preview count, then only pressing or open ones", () => {
    const first = ids.slice(0, ORCHESTRATOR_PROJECT_COUNT);
    const shown = (openThreadKey: string | null, showAll = false) =>
      arrange(projectsWithOrchestrators, { statusOf, openThreadKey, showAll });
    const short = shown(null);
    expect(short.rows.map((row) => row.project.title)).toEqual([...first, "p12", "p14", "p16"]);
    expect(short).toMatchObject({ moreCount: 9, needsYouCount: 3 });
    expect(shown("env:o-p18").rows.at(-1)?.project.title).toBe("p18");
    expect(shown("env:agent").rows.at(-1)?.project.title).toBe("p19");
    expect(shown(null, true)).toMatchObject({ moreCount: 9, rows: { length: 20 } });
  });

  it("includes scoped projects even before their orchestrator exists", () => {
    const mixed = list([project("p0"), project("p19")], [orchestrator("p19", ["agent"])]);
    const scoped = (key: string) => arrange(mixed, { scopedProjectKeys: new Set([key]) }).rows;
    expect(scoped("env:other")).toEqual([]);
    expect(scoped("env:p0").map((row) => row.project.title)).toEqual(["p0"]);
    expect(scoped("env:p19").map((row) => row.project.title)).toEqual(["p19"]);
  });

  it("lists agents in play once expanded, and always the open one", () => {
    const agentIds = Array.from(
      { length: ORCHESTRATOR_AGENT_PREVIEW_COUNT + 2 },
      (_, index) => `a${index}`,
    );
    const row = list([project("app")], [orchestrator("app", ["settled", ...agentIds])]);
    const keys = (input: Parameters<typeof arrange>[1]) =>
      sidebarOrchestratorThreadKeys(arrange(row, input).rows);
    const expandedKeys = ["env:app"];
    const preview = agentIds.slice(0, ORCHESTRATOR_AGENT_PREVIEW_COUNT).map((id) => `env:${id}`);
    expect(keys({})).toEqual(["env:o-app"]);
    expect(keys({ expandedKeys })).toEqual(["env:o-app", ...preview]);
    expect(keys({ openThreadKey: "env:a9" })).toEqual(["env:o-app", "env:a9"]);
    expect(
      arrange(row, {
        hiddenThreadKeys: new Set([threadKey({ environmentId, threadId: ThreadId.make("a0") })]),
      }).rows[0]?.agents,
    ).toHaveLength(agentIds.length - 1);
  });

  it("keeps attached chats in the tree once and preserves the project status of hidden workers", () => {
    const owner = orchestrator("app", ["working", "attached", "pinned"]);
    const projects = list(
      [project("app")],
      [
        {
          ...owner,
          agents: owner.agents.map((agent) =>
            agent.threadId === "working" ? { ...agent, addedBy: "orchestrator" } : agent,
          ),
        },
      ],
    );
    const { rows } = arrange(projects, {
      expandedKeys: ["env:app"],
      openThreadKey: "env:working",
      pinnedThreadKeys: new Set(["env:pinned", "laptop:attached"]),
      isUnread: (ref) => ref.threadId === "working",
    });

    expect(sidebarOrchestratorThreadKeys(rows)).toEqual(["env:o-app", "env:attached"]);
    expect(rows[0]).toMatchObject({ hasUnread: true, hasOpenAgents: true });
    expect(
      sidebarOrchestratorThreadKeys(folderVisibleOrchestratorRows(rows, true, "env:working")),
    ).toEqual(["env:o-app"]);
  });
});

it("keeps the open chat reachable but removes other agent rows from a collapsed folder", () => {
  const rows = list([project("app")], [orchestrator("app", ["open", "other"])]);
  const visibleKeys = (collapsed: boolean, openThreadKey: string) =>
    sidebarOrchestratorThreadKeys(
      folderVisibleOrchestratorRows(
        arrange(rows, { expandedKeys: ["env:app"], openThreadKey }).allRows,
        collapsed,
        openThreadKey,
      ),
    );

  expect(visibleKeys(false, "env:open")).toEqual(["env:o-app", "env:open", "env:other"]);
  expect(visibleKeys(true, "env:open")).toEqual(["env:o-app", "env:open"]);
  expect(visibleKeys(true, "env:o-app")).toEqual(["env:o-app"]);
  expect(visibleKeys(true, "env:unrelated")).toEqual([]);
});

it("uses every checkout's status for a project folder", () => {
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("o-app"));
  const read = { threadRef, status: { kind: "idle", count: 1 }, hasUnread: false } as const;
  const unread = { ...read, hasUnread: true };
  const waiting = { ...read, status: { kind: "needs-you", count: 1 } } as const;

  expect(resolveOrchestratorFolderDot([read, unread], true)).toBe("unread");
  expect(resolveOrchestratorFolderDot([read, unread], false)).toBeNull();
  expect(resolveOrchestratorFolderDot([read, read], true)).toBeNull();
  expect(resolveOrchestratorFolderDot([unread, waiting], true)).toBe("attention");
  expect(resolveOrchestratorFolderDot([{ ...waiting, threadRef: null }], false)).toBeNull();
});

it("opens the most urgent orchestrator unless a chat in the group is already open", () => {
  const projects = list([project("a"), project("b")], [orchestrator("a"), orchestrator("b")]);
  const rows = arrange(projects, {
    statusOf: (project) => ({
      kind: project.project.title === "a" ? "working" : "needs-you",
      count: 1,
    }),
  }).allRows;

  expect(resolveOrchestratorFolderDot(rows, false)).toBe("attention");
  expect(pickPrimaryOrchestratorRow(rows, null)?.project.title).toBe("b");
  expect(pickPrimaryOrchestratorRow(rows, "env:o-a")?.project.title).toBe("a");
});

it("clears the folder's unread dot when the unread agent leaves its visible rows", () => {
  const agentId = ThreadId.make("agent");
  const rows = list([project("app")], [orchestrator("app", [agentId])]);
  const isUnread = (ref: { threadId: ThreadId }) => ref.threadId === agentId;
  const shown = arrange(rows, { isUnread }).allRows;
  const hidden = arrange(rows, {
    isUnread,
    hiddenThreadKeys: new Set([threadKey({ environmentId, threadId: agentId })]),
  }).allRows;

  expect(resolveOrchestratorFolderDot(shown, true)).toBe("unread");
  expect(resolveOrchestratorFolderDot(hidden, true)).toBeNull();
});

describe("orchestratorRowStatus", () => {
  const chats = (counts: Partial<Record<keyof ProjectStanding["chats"], number>>) => ({
    chats: {
      "needs-you": Array.from({ length: counts["needs-you"] ?? 0 }, () => makeThreadFixture()),
      failed: Array.from({ length: counts.failed ?? 0 }, () => makeThreadFixture()),
      working: Array.from({ length: counts.working ?? 0 }, () => makeThreadFixture()),
      idle: Array.from({ length: counts.idle ?? 0 }, () => makeThreadFixture()),
    },
    lastActiveAt: "2026-12-01T00:00:00.000Z",
  });
  const own = (overrides: Parameters<typeof makeThreadFixture>[0], unread = false) => ({
    shell: makeThreadFixture(overrides),
    unread,
  });
  const finished = {
    runtime: null,
    latestRun: {
      runId: RunId.make("run"),
      status: "completed" as const,
      requestedAt: "2026-12-02T00:00:00.000Z",
      startedAt: "2026-12-02T00:00:00.000Z",
      completedAt: "2026-12-02T00:00:00.000Z",
    },
  } as Parameters<typeof makeThreadFixture>[0];

  it.each([
    [chats({ "needs-you": 2, failed: 1, working: 3, idle: 4 }), null, ["needs-you", 2]],
    [chats({ failed: 1, working: 3, idle: 4 }), null, ["failed", 1]],
    [chats({ working: 3, idle: 4 }), null, ["working", 3]],
    [chats({ idle: 4 }), null, ["idle", 4]],
    // The orchestrator itself waits for an answer.
    [chats({ working: 3 }), own({ hasPendingUserInput: true }), ["needs-you", 1]],
    [chats({ idle: 1 }), own(finished, true), ["idle", 2]],
    [chats({ idle: 1 }), own(finished), ["idle", 1]],
  ] as const)("picks the most pressing state %#", (standing, orchestratorChat, [kind, count]) => {
    expect(orchestratorRowStatus(standing, orchestratorChat)).toEqual({ kind, count });
  });

  it("falls back to the latest activity, the orchestrator's included", () => {
    expect(orchestratorRowStatus(undefined, null)).toBeNull();
    expect(orchestratorRowStatus(chats({}), null)).toEqual({
      kind: "quiet",
      activeAt: "2026-12-01T00:00:00.000Z",
    });
    expect(orchestratorRowStatus(chats({}), own(finished))).toEqual({
      kind: "quiet",
      activeAt: "2026-12-02T00:00:00.000Z",
    });
  });
});
