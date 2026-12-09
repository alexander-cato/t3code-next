import { EnvironmentId, type OrchestratorList, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  arrangeOrchestrators,
  nestedThreadKeysIn,
  orchestratorAgentState,
  orchestratorsFromThreads,
  projectStandingKey,
  projectStandings,
} from "./orchestratorPresentation.ts";
import { threadKey } from "./state/entities.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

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

it("counts a project's own chats, and agents for the project whose orchestrator runs them", () => {
  const elsewhere = ProjectId.make("elsewhere");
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
  expect([...standings.keys()]).toEqual([projectStandingKey({ environmentId, projectId })]);
  const standing = standings.get(projectStandingKey({ environmentId, projectId }));
  expect(standing?.chats.idle.map(({ id }) => id)).toEqual(["mine", "agent"]);
  expect(standing?.chats["needs-you"]).toEqual([]);
  expect(standing?.lastActiveAt).toBe("2026-12-09T00:00:00.000Z");
});
