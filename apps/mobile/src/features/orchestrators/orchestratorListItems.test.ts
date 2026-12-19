import { arrangeOrchestrators } from "@t3tools/client-runtime/orchestrator-presentation";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  makeOrchestratorThreadId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildHomeProjectScopes } from "../home/homeThreadList";
import { buildThreadListItems, buildThreadListRowItems } from "../threads/threadList";
import {
  buildOrchestratorListItems,
  withOrchestratorItems,
  type OrchestratorListInput,
} from "./orchestratorListItems";
import { isNestedInOrchestrators } from "./orchestratorSectionItems";

const NOW = "2026-06-02T00:00:00.000Z";
const environmentId = EnvironmentId.make("environment-1");
const projectId = (index: number) => ProjectId.make(`project-${index}`);
/** `project-0` was active last, so it sorts first. */
const projects = Array.from({ length: 12 }, (_, index): EnvironmentProject => {
  const at = `2026-05-${String(30 - index).padStart(2, "0")}T00:00:00.000Z`;
  return {
    environmentId,
    id: projectId(index),
    title: `Project ${index}`,
    workspaceRoot: `/work/${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: at,
    updatedAt: at,
  };
});
const home = projectId(0);
const orchestratorId = makeOrchestratorThreadId("one");

const thread = (id: string, input: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadShellFixture({
    environmentId,
    id: ThreadId.make(id),
    title: id,
    projectId: home,
    ...input,
  });
const agent = (id: string, settled = false) => ({
  threadId: ThreadId.make(id),
  projectId: home,
  title: id,
  addedBy: "user" as const,
  settled,
});
const arrangement = (ownProject: ProjectId, agents: ReadonlyArray<ReturnType<typeof agent>> = []) =>
  arrangeOrchestrators([
    [
      environmentId,
      {
        orchestrators: [
          {
            threadId: orchestratorId,
            projectId: ownProject,
            title: "Orchestrator",
            createdAt: NOW,
            agents,
            olderAgentCount: 0,
            contextUpdatedAt: null,
          },
        ],
      },
    ],
  ]);

const build = ({
  orchestrators,
  ...input
}: Partial<
  Omit<Parameters<typeof buildOrchestratorListItems>[0], "agentRows" | "orchestrators">
> & {
  readonly orchestrators?: Partial<OrchestratorListInput>;
} = {}) =>
  buildOrchestratorListItems({
    orchestrators: {
      arrangement: arrangeOrchestrators([]),
      globalHosts: new Map(),
      projects,
      scopes: buildHomeProjectScopes({
        projects: orchestrators?.projects ?? projects,
        environmentId: null,
        projectGroupingMode: "separate",
      }),
      collapsed: false,
      showsAll: false,
      expandedKeys: [],
      sourceControlWriters: new Set(),
      ...orchestrators,
    },
    threads: [],
    environmentId: null,
    selectedThreadKey: null,
    now: NOW,
    agentRows: (items) =>
      buildThreadListRowItems({
        items,
        pendingTasks: [],
        snoozeLabelNow: NOW,
        snoozeEnvironmentIds: new Set(),
      }),
    ...input,
  });
const keys = (items: ReturnType<typeof build>) => items.map((item) => item.key);
const rows = (items: ReturnType<typeof build>) =>
  items.flatMap((item) => (item.type === "list-orchestrator" ? [item] : []));
const activeAt = (index: number) => {
  const { createdAt } = projects[index]!;
  return { projectId: projectId(index), createdAt, updatedAt: createdAt };
};
const listedProjects = (items: ReturnType<typeof build>) =>
  rows(items).map(({ project }) => Number(project.id.replace("project-", "")));

describe("threads listed under their orchestrator", () => {
  const nested = arrangement(home, [agent("open"), agent("pinned"), agent("done", true)]);
  const threads = [
    thread(orchestratorId),
    thread("open"),
    thread("pinned", { pinnedAt: NOW }),
    thread("done"),
    thread("ordinary"),
  ];

  it("leaves pinned and settled agents in the thread list", () => {
    expect(
      threads
        .filter((shell) => !isNestedInOrchestrators(shell, nested.nestedThreadKeys))
        .map((shell) => shell.id),
    ).toEqual(["pinned", "done", "ordinary"]);
  });

  it("finds agents again while searching", () => {
    const list = (searchQuery: string) =>
      buildThreadListItems({
        threads,
        environmentId: null,
        searchQuery,
        now: NOW,
        settledLimit: 10,
        nestedThreadKeys: nested.nestedThreadKeys,
      }).items.map((item) => item.thread.id);
    expect(list("")).not.toContain("open");
    expect(list("open")).toEqual(["open"]);
  });

  it("lists an expanded project's open agents under keys of their own", () => {
    const input = { threads, projectRefs: [{ environmentId, projectId: home }] };
    expect(
      keys(
        build({
          ...input,
          orchestrators: { arrangement: nested, expandedKeys: ["environment-1:project-0"] },
        }),
      ),
    ).toEqual([
      "list-orchestrators",
      "list-orchestrator:environment-1:project-0",
      "list-agent:environment-1:open",
      "list-agent:environment-1:pinned",
    ]);
    const selected = scopedThreadKey(environmentId, ThreadId.make("open"));
    expect(
      keys(
        build({ ...input, orchestrators: { arrangement: nested }, selectedThreadKey: selected }),
      ).slice(2),
    ).toEqual(["list-agent:environment-1:open"]);
  });
});

describe("project rows", () => {
  it("keeps the global chat separate from its host project and follows the environment filter", () => {
    const other = EnvironmentId.make("environment-2");
    const project = arrangement(home).orchestrators[0]!;
    const globalId = makeOrchestratorThreadId("global:one");
    const orchestrators = {
      projects: [projects[0]!, projects[1]!, { ...projects[0]!, environmentId: other }],
      globalHosts: new Map([
        [environmentId, projects[0]!],
        [other, { ...projects[0]!, environmentId: other }],
      ]),
      arrangement: arrangeOrchestrators([
        [environmentId, { orchestrators: [project], global: { ...project, threadId: globalId } }],
        [other, { orchestrators: [], global: null }],
      ]),
    };
    const listed = rows(build({ orchestrators }));
    expect(listed.filter((row) => row.global).map((row) => row.threadId)).toEqual([globalId, null]);
    expect(listed.find((row) => !row.global && row.project === projects[0])?.threadId).toBe(
      orchestratorId,
    );
    expect(
      rows(build({ orchestrators, environmentId: other })).map((row) => row.project.environmentId),
    ).toEqual([other, other]);
    expect(
      rows(build({ orchestrators, projectRefs: [{ environmentId, projectId: projectId(1) }] })).map(
        (row) => row.threadId,
      ),
    ).toEqual([globalId, null]);
    const requests = rows(
      build({
        orchestrators,
        threads: [
          thread("review", { hasPendingApprovals: true }),
          thread("answer", { projectId: projectId(1), hasPendingUserInput: true }),
          thread(globalId, { hasPendingUserInput: true }),
          thread("review", { environmentId: other, hasPendingApprovals: true }),
        ],
      }),
    ).filter((row) => row.global);
    expect(requests).toMatchObject([
      { threadId: globalId, state: "needs-you", count: 3 },
      { threadId: null, state: "needs-you", count: 1 },
    ]);
    const archivedHost = { ...projects[0]!, archivedAt: NOW };
    const onlyGlobal = arrangeOrchestrators([
      [environmentId, { orchestrators: [], global: { ...project, threadId: globalId } }],
    ]);
    expect(
      rows(
        build({
          orchestrators: {
            projects: [],
            globalHosts: new Map([[environmentId, archivedHost]]),
            arrangement: onlyGlobal,
          },
        }),
      ).map((row) => row.threadId),
    ).toEqual([globalId]);
  });

  it("lists the first 8 projects and any later one with something going on or open", () => {
    const items = build({
      orchestrators: { arrangement: arrangement(projectId(11)) },
      threads: [
        thread("asks", { ...activeAt(9), hasPendingUserInput: true }),
        thread("quiet", activeAt(10)),
      ],
      selectedThreadKey: scopedThreadKey(environmentId, orchestratorId),
    });
    expect(listedProjects(items)).toEqual([9, 0, 1, 2, 3, 4, 5, 6, 7, 11]);
    expect(items.at(-1)).toMatchObject({ type: "list-orchestrators-more", hiddenCount: 2 });
  });

  it("offers fewer again once all are listed", () => {
    const items = build({ orchestrators: { showsAll: true } });
    expect(rows(items)).toHaveLength(12);
    expect(items.at(-1)).toMatchObject({ type: "list-orchestrators-more", hiddenCount: 0 });
    expect(
      build({ orchestrators: { showsAll: true, projects: projects.slice(0, 3) } }).at(-1)?.type,
    ).toBe("list-orchestrator");
  });

  it("shows the most pressing state, counting the orchestrator's own question", () => {
    const status = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      rows(
        build({ orchestrators: { arrangement: arrangement(home), showsAll: true }, threads }),
      ).find((row) => row.project.id === home);
    const idle = thread("idle");
    expect(status([])).toMatchObject({ state: null, lastActiveAt: null });
    expect(status([thread("done", { settledOverride: "settled", createdAt: NOW })])).toMatchObject({
      state: null,
      lastActiveAt: NOW,
    });
    expect(status([idle, thread(orchestratorId)])).toMatchObject({ state: null, count: 0 });
    expect(
      status([
        idle,
        thread("asks", { hasPendingApprovals: true }),
        thread(orchestratorId, { hasPendingUserInput: true }),
      ]),
    ).toMatchObject({ state: "needs-you", count: 2 });
    const finished = (lastVisitedAt: string) =>
      thread(orchestratorId, {
        lastVisitedAt,
        latestRun: {
          runId: RunId.make("run-orchestrator"),
          status: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          assistantMessageId: null,
        },
      });
    expect(status([finished("2000-01-01T00:00:00.000Z")])).toMatchObject({
      state: null,
      count: 0,
    });
    expect(status([finished(NOW)])).toMatchObject({ state: null });
  });

  it("names the environment only for projects that share a name", () => {
    const other = { ...projects[0]!, environmentId: EnvironmentId.make("environment-2") };
    const listed = rows(
      build({ orchestrators: { projects: [projects[0]!, projects[1]!, other] } }),
    );
    expect(
      listed.filter((row) => row.showsEnvironment).map((row) => row.project.environmentId),
    ).toEqual(["environment-1", "environment-2"]);
    expect(listed).toHaveLength(3);
  });

  it("keeps requests visible when quiet projects are collapsed", () => {
    expect(
      build({
        orchestrators: { collapsed: true },
        threads: [thread("asks", { hasPendingUserInput: true })],
      }),
    ).toMatchObject([
      { type: "list-orchestrators", shelf: "needs-you", collapsed: false, count: 1 },
      { type: "list-orchestrator", state: "needs-you" },
      { type: "list-orchestrators", shelf: "projects", collapsed: true },
    ]);
  });

  it("follows the project filter, and lists nothing without projects", () => {
    expect(
      listedProjects(build({ projectRefs: [{ environmentId, projectId: projectId(10) }] })),
    ).toEqual([10]);
    expect(withOrchestratorItems(build({ orchestrators: { projects: [] } }), [])).toEqual([]);
  });
});
