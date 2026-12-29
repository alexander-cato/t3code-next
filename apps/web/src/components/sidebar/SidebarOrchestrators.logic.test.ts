import type { EnvironmentOrchestrator } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { type OrchestratorProject, orchestratorProjects } from "../../orchestratorProjects";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import {
  arrangeSidebarOrchestrators,
  ORCHESTRATOR_PROJECT_COUNT,
  pickPrimaryOrchestratorRow,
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
    standings: new Map(),
    scopedProjectKeys: null,
    hiddenThreadKeys: new Set(),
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
    p10: { kind: "waiting", count: 1, wait: "ci" },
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

  it("lists workspaces before their orchestrator exists", () => {
    const inactiveProjects = list(
      ids.slice(0, 5).map((id) => project(id)),
      [],
    );
    const arranged = arrange(inactiveProjects);
    expect(arranged.rows.map((row) => row.project.title)).toEqual(ids.slice(0, 5));
    expect(arranged.moreCount).toBe(0);
    expect(arranged.needsYouCount).toBe(0);
  });

  it("shows active orchestrators up to the preview count, then only pressing or open ones", () => {
    const first = ids.filter((id) => !statuses[id]).slice(0, ORCHESTRATOR_PROJECT_COUNT);
    const shown = (openThreadKey: string | null, showAll = false) =>
      arrange(projectsWithOrchestrators, { statusOf, openThreadKey, showAll });
    const short = shown(null);
    expect(short.rows.map((row) => row.project.title)).toEqual([
      "p1",
      "p16",
      "p10",
      "p12",
      "p14",
      ...first,
    ]);
    expect(short).toMatchObject({ moreCount: 7, needsYouCount: 3 });
    // Recently used projects keep the list's own order among the ones at work.
    const recent = arrange(projectsWithOrchestrators, {
      statusOf,
      standings: new Map([["env:p11", { recentlyUsed: true }]]),
    });
    // Projects that need the user lead the group of the ones at work: no second list for them.
    expect(recent.shelves[0]?.rows.map((row) => row.project.title)).toEqual([
      "p1",
      "p16",
      "p10",
      "p11",
      "p12",
      "p14",
    ]);
    expect(shown("env:o-p18").rows.at(-1)?.project.title).toBe("p18");
    expect(shown("env:agent").rows.some((row) => row.project.title === "p19")).toBe(false);
    expect(shown(null, true)).toMatchObject({ moreCount: 7, rows: { length: 20 } });
  });

  it("includes scoped projects even before their orchestrator exists", () => {
    const mixed = list([project("p0"), project("p19")], [orchestrator("p19", ["agent"])]);
    const scoped = (key: string) => arrange(mixed, { scopedProjectKeys: new Set([key]) }).rows;
    expect(scoped("env:other")).toEqual([]);
    expect(scoped("env:p0").map((row) => row.project.title)).toEqual(["p0"]);
    expect(scoped("env:p19").map((row) => row.project.title)).toEqual(["p19"]);
  });

  it("keeps the project status and navigation anchor for hidden workers", () => {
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
      openThreadKey: "env:working",
      hiddenThreadKeys: new Set([
        threadKey({ environmentId, threadId: ThreadId.make("attached") }),
      ]),
    });

    expect(sidebarOrchestratorThreadKeys(rows)).toEqual(["env:o-app"]);
    expect(rows[0]).toMatchObject({ hasOpenAgents: true });
  });
});

it("opens the most urgent orchestrator unless a chat in the group is already open", () => {
  const projects = list([project("a"), project("b")], [orchestrator("a"), orchestrator("b")]);
  const rows = arrange(projects, {
    statusOf: (project) => ({
      kind: project.project.title === "a" ? "working" : "needs-you",
      count: 1,
    }),
  }).allRows;

  expect(pickPrimaryOrchestratorRow(rows, null)?.project.title).toBe("b");
  expect(pickPrimaryOrchestratorRow(rows, "env:o-a")?.project.title).toBe("a");
});
