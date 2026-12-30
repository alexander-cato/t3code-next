import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  EMPTY_ORCHESTRATOR_ARRANGEMENT,
  type ProjectWorkRow,
  projectStandings,
} from "./orchestratorPresentation.ts";
import { presentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import {
  globalWork,
  globalWorkNodes,
  workViewNodes,
  type WorkPrompt,
  workProgress,
  workFact,
  workFinishedCount,
  workNodeLabel,
  workStanding,
  workSummary,
  workTree,
  workView,
} from "./projectWork.ts";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project:trailhead");
const now = Date.parse("2026-12-27T15:00:00.000Z");
const id = (name: string) => ThreadId.make(`thread:${name}`);
const codex = ProviderInstanceId.make("codex");

function row(name: string, extra: Partial<ProjectWorkRow> = {}): ProjectWorkRow {
  return {
    threadId: id(name),
    projectId,
    ownerThreadId: id("lead"),
    title: name,
    updatedAt: "2026-12-27T13:00:00.000Z",
    state: "waiting",
    ...extra,
  };
}

const plan = (extra: Partial<NonNullable<ProjectWorkRow["task"]>>) => ({
  outcome: "merged" as const,
  nextAction: "Internal plan text",
  evidence: [],
  attempts: 0,
  updatedAt: "2026-12-27T13:00:00.000Z",
  ...extra,
});

const after = (...names: string[]): Partial<ProjectWorkRow> => ({
  reason: "dependencies",
  task: plan({ dependsOn: names.map(id) }),
});

const context = {
  m: mSource,
  now,
  agentName: (agent: string) => (agent === "codex" ? "Codex" : undefined),
};
const fact = (rows: ProjectWorkRow[], name: string) => {
  const find = (nodes: ReturnType<typeof workTree>): ReturnType<typeof workTree>[number] | null => {
    for (const node of nodes) {
      if (node.row.threadId === id(name)) return node;
      const below = find(node.kids);
      if (below) return below;
    }
    return null;
  };
  const node = find(workTree(rows));
  return node ? (workFact(node, context)?.text ?? null) : undefined;
};

it("draws a chain under its first task and continues a long one at the second level", () => {
  const rows = [
    row("build", { state: "working" }),
    row("docs", after("build")),
    row("release", after("docs")),
    row("announce", after("release")),
    row("elsewhere", after("gone")),
  ];
  const tree = workTree(rows);
  expect(tree.map((node) => node.row.title)).toEqual(["build", "elsewhere"]);
  expect(tree[0]!.kids.map((kid) => [kid.row.title, kid.follows])).toEqual([["docs", "next"]]);
  expect(tree[0]!.kids[0]!.kids.map((kid) => [kid.row.title, kid.follows])).toEqual([
    ["release", "then"],
    ["announce", "dependency"],
  ]);
  expect(fact(rows, "docs")).toBe("Next");
  expect(fact(rows, "announce")).toBe("Another task");
});

it("keeps a cycle, a blocked task and a task with a question out of chains", () => {
  const rows = [
    row("a", after("b")),
    row("b", after("a")),
    row("build", { state: "working" }),
    row("stuck", { ...after("build"), state: "blocked", reason: "dependency-missing" }),
    row("asked", after("build")),
  ];
  expect(workTree(rows, new Set([id("asked")])).map((node) => node.row.title)).toEqual([
    "a",
    "b",
    "build",
    "stuck",
    "asked",
  ]);
});

it("folds a reviewer into the task it checks, unless the reviewer itself needs attention", () => {
  const review = { reviewOf: id("build"), agents: [codex] };
  const rows = [
    row("build", { state: "working", task: plan({}), stage: "review" }),
    row("Review the build", { ...review, state: "working" }),
  ];
  const [node, ...rest] = workTree(rows);
  expect(rest).toEqual([]);
  expect(node!.helpers.map((helper) => helper.title)).toEqual(["Review the build"]);
  expect(workFact(node!, context)).toEqual({ text: "Review by Codex" });
  const loud = [rows[0]!, { ...rows[1]!, state: "blocked" as const }];
  expect(workTree(loud).map((entry) => entry.row.title)).toEqual(["build", "Review the build"]);
  const done = [{ ...rows[0]!, state: "complete" as const }, rows[1]!];
  expect(workTree(done)).toHaveLength(2);
});

it("states one fact from recorded state and never the plan's text", () => {
  const pull = (number: number) => ({
    host: "example.com",
    repository: "org/repo",
    url: `https://example.com/org/repo/pull/${number}`,
    number,
  });
  const pr = pull(312);
  const rows = [
    row("build", { state: "working", stage: "building", since: "2026-12-27T14:48:00.000Z" }),
    row("checks", { reason: "checks", pullRequest: { ...pr, checksDone: 3, checksTotal: 5 } }),
    row("unwatched", { reason: "checks", pullRequest: pr }),
    row("limit", { reason: "usage-reset", resetAt: "2026-12-27T21:00:00.000Z" }),
    row("other", {
      ...after("gone"),
      waitsOn: [
        {
          threadId: id("gone"),
          title: "Export a trip",
          projectId: ProjectId.make("other"),
          projectTitle: "Trips",
          state: "working",
        },
      ],
    }),
    row("failed", { state: "blocked", reason: "checks-failed", pullRequest: pull(88) }),
    row("merged", {
      state: "complete",
      delivery: "merged",
      pullRequest: pull(305),
      deliveredAt: "2026-12-27T13:00:00.000Z",
      updatedAt: "2026-12-27T14:40:00.000Z",
    }),
    row("restart", { state: "blocked", reason: "failed", cause: "restart" }),
    row("newer", { state: "stopped", cause: "a later server's cause" }),
    row("vanished", {
      state: "blocked",
      reason: "checks",
      checksUnreported: true,
      pullRequest: pr,
    }),
    row("merge", { state: "ready", reason: "merge", pullRequest: pr }),
    row("unsure", {
      state: "ready",
      reason: "merge",
      cause: "approval-unknown",
      pullRequest: pr,
    }),
    row("asked", { state: "needs-you", reason: "question", task: plan({}) }),
    row("plain", { task: plan({}) }),
  ];
  expect(fact(rows, "build")).toBe("Building · 12m");
  expect(fact(rows, "restart")).toBe("Restart needs confirmation");
  expect(fact(rows, "newer")).toBe("Stopped");
  expect(fact(rows, "vanished")).toBe("Checks no longer reported");
  expect(fact(rows, "merge")).toBe("Awaiting merge #312");
  expect(fact(rows, "unsure")).toBe("Approval status unknown");
  expect(fact(rows, "checks")).toBe("Checks on #312 · 3 of 5");
  expect(fact(rows, "unwatched")).toBe("Checks on #312");
  expect(fact(rows, "limit")).toMatch(/^Usage resets /);
  expect(fact(rows, "other")).toBe("Depends on Trips · Export a trip");
  expect(workFact(workTree(rows)[5]!, context)).toEqual({
    text: "Checks failed on #88",
    bad: true,
  });
  expect(fact(rows, "merged")).toBe("Merged #305 · 2h ago");
  expect(fact(rows, "asked")).toBeNull();
  expect(fact(rows, "plain")).toBe("Waiting");
});

it("groups the view, folds a long waiting list and says what it waits on", () => {
  const waiting = Array.from({ length: 7 }, (_, index) =>
    row(`wait ${index}`, { reason: index < 4 ? "checks" : "review" }),
  );
  const rows = [
    row("build", { state: "working" }),
    row("docs", after("build")),
    row("stuck", { state: "blocked", reason: "failed" }),
    row("shipped", { state: "complete", delivery: "verified" }),
    row("dropped", { state: "stopped" }),
  ];
  const short = workView(rows, [], "", mSource);
  expect(short.working[0]!.kids).toHaveLength(1);
  expect(short.waiting).toEqual([]);
  expect(short.waitingOpen).toBe(true);
  expect(short.done.map((node) => node.row.title)).toEqual(["shipped"]);
  expect(short.otherOutcomes.map((node) => node.row.title)).toEqual(["dropped"]);
  const long = workView([...rows, ...waiting], [], "", mSource);
  expect(long.waitingCount).toBe(7);
  expect(long.waitingOpen).toBe(false);
  expect(long.waitingDigest).toBe("checks, a review");
  const none = workView([], [], "", mSource);
  expect(none.empty).toBe(true);
  expect(workFinishedCount(none, false, false)).toBe("0");
  expect(workFinishedCount(none, true, false)).toBe("");
  expect(workFinishedCount(short, true, false)).toBe("2+");
});

it("words the standing line and the selected task's summary", () => {
  expect(workStanding(0, 0, mSource)).toEqual({ need: "Nothing needs you", shipped: null });
  expect(workStanding(1, 3, mSource)).toEqual({ need: "1 needs you", shipped: "3 shipped today" });
  expect(workStanding(2, undefined, mSource).need).toBe("2 need you");
  const rows = [
    row("build", { state: "working", stage: "building", since: "2026-12-27T14:48:00.000Z" }),
    row("docs", after("build")),
    row("release", after("docs")),
  ];
  expect(workSummary(workTree(rows)[0]!, context, false)).toBe(
    "Building for 12m. 1 task depends on this.",
  );
  const [failed] = workTree([row("sync", { state: "blocked", reason: "failed" })]);
  expect(workSummary(failed!, context, true)).toBe("Run failed.");
  expect(workSummary(failed!, context, false)).toBe("");
});

it("lists Global work by project, with quiet projects apart", () => {
  const other = ProjectId.make("project:ledger");
  const quiet = ProjectId.make("project:notes");
  const result = globalWork(
    {
      environmentId,
      projectIds: [quiet, other, projectId],
      input: { shippedSince: "2026-12-27T00:00:00.000Z" },
      data: {
        projects: [
          { projectId: quiet, shipped: 0 },
          { projectId: other, shipped: 2 },
          { projectId, shipped: 1 },
        ],
        items: [
          row("wait", { projectId: other, reason: "checks" }),
          row("build", { state: "working" }),
          row("asked", { state: "needs-you" }),
        ],
        nextCursor: null,
      },
      arrangement: EMPTY_ORCHESTRATOR_ARRANGEMENT,
      standings: new Map(),
      canWrite: false,
      prompts: [],
    },
    mSource,
  );
  expect(result.projects.map((project) => project.projectId)).toEqual([projectId, other]);
  expect(result.quiet).toEqual([quiet]);
  expect(result.answers.map((answer) => answer.tasks[0]?.projectId)).toEqual([projectId]);
  expect(globalWorkNodes(result, new Set()).map(({ row }) => row.title)).toEqual([
    "asked",
    "build",
  ]);
  expect(globalWorkNodes(result, new Set([other])).at(-1)?.row.title).toBe("wait");
  expect(result).toMatchObject({ answerCount: 1, shipped: 3 });
  expect(result.projects[1]).toMatchObject({ waitingCount: 1, waitingDigest: "checks" });
});

it("only folds a visible one-hop review with no independent action or dependent", () => {
  const author = row("author", { state: "ready", reason: "review", task: plan({}) });
  const reviewer = row("reviewer", {
    state: "working",
    reviewOf: author.threadId,
    agents: [codex],
  });
  const { reason: _, ...unexplained } = author;
  const unrelated = row("unrelated", { state: "waiting", task: plan({}) });
  for (const target of [
    unexplained,
    { ...unexplained, state: "waiting" as const },
    ...(["review", "checks", "merge"] as const).map((reason) => ({ ...author, reason })),
  ]) {
    const active = workView([unrelated, target, reviewer], [], "", mSource);
    expect(active.waiting).toMatchObject([{ row: unrelated, helpers: [] }]);
    expect(active.working[0]?.helpers).toEqual([reviewer]);
    expect(workNodeLabel(active.working[0]!, mSource)).toBe("Working");
    expect(workFact(active.working[0]!, context)?.text).toBe(
      "reason" in target && target.reason === "checks" ? "Checks" : "Review by Codex",
    );
  }
  const independent: ProjectWorkRow[][] = [
    [reviewer],
    [author, { ...reviewer, reviewOf: reviewer.threadId }],
    [{ ...author, reviewOf: reviewer.threadId }, reviewer],
    [
      author,
      reviewer,
      row("second", { state: "working", agents: [codex], reviewOf: reviewer.threadId }),
    ],
    [{ ...author, projectId: ProjectId.make("other") }, reviewer],
    [{ ...author, ownerThreadId: id("other") }, reviewer],
    [{ ...unexplained, ownerThreadId: id("other") }, reviewer],
    [unexplained, row("not a review", { state: "working", agents: [codex] })],
    [row("author", { state: "working" }), reviewer],
    [author, row("without agent", { state: "working", reviewOf: author.threadId })],
    [author, { ...reviewer, state: "needs-you" as const }],
    [author, { ...reviewer, state: "complete" as const }],
    [author, { ...reviewer, state: "queued" as const, queuedLaunch: true }],
    [author, { ...reviewer, task: plan({ waitFor: "approval" }) }],
    [author, { ...reviewer, state: "waiting" as const, reason: "checks-failed" as const }],
    [author, reviewer, row("dependent", after("reviewer"))],
  ];
  for (const rows of independent) {
    const visible = workViewNodes(workView(rows, [], "", mSource));
    expect(visible.map(({ row }) => row.threadId).sort()).toEqual(
      rows.map((row) => row.threadId).sort(),
    );
  }
});

it("retains the asker and its dependents in one decision block across projects", () => {
  const other = ProjectId.make("other");
  const chat = (name: string, project: ProjectId) =>
    presentThreadShell(environmentId, {
      ...v2ThreadShell,
      id: id(name),
      title: name,
      projectId: project,
    });
  const asking = chat("asker", projectId);
  const subject = chat("subject", other);
  const item = (name: string): WorkPrompt => {
    const question = {
      requestId: RuntimeRequestId.make(name),
      responseCapability: "live" as const,
      dismissible: false,
      createdAt: asking.updatedAt,
      questions: [],
    };
    return {
      kind: "question",
      key: name,
      chat: asking,
      tasks: [subject],
      ref: { environmentId, threadId: asking.id },
      question,
      request: {
        questions: [question],
        approvals: [],
        source: asking,
        status: { phase: "question" },
        detail: undefined,
        userOnly: false,
        requestCount: 1,
        timelineItemId: null,
      },
    };
  };
  const prompts = [item("first"), item("first"), item("second")];
  const items = [
    row("asker", { state: "needs-you" }),
    row("subject", { projectId: other, state: "working" }),
    row("dependent", after("asker")),
  ];
  const view = globalWork(
    {
      environmentId,
      projectIds: [projectId, other],
      input: { shippedSince: "2026-12-27T00:00:00.000Z" },
      data: {
        projects: [
          { projectId, shipped: 0 },
          { projectId: other, shipped: 0 },
        ],
        items,
        nextCursor: null,
      },
      arrangement: EMPTY_ORCHESTRATOR_ARRANGEMENT,
      standings: new Map(),
      canWrite: false,
      prompts,
    },
    mSource,
  );
  expect(view.answerCount).toBe(2);
  expect(view.answers).toHaveLength(1);
  expect(view.answers[0]?.prompts.map(({ ref }) => ref.threadId)).toEqual([asking.id, asking.id]);
  expect(globalWorkNodes(view, new Set()).map((node) => [node.row.title, !!node.needsYou])).toEqual(
    [
      ["asker", true],
      ["dependent", false],
      ["subject", true],
    ],
  );
  expect(view.projects).toEqual([]);
});

it("keeps the 41st result when a newer local chat arrives and preserves a sparse cursor", () => {
  const shippedSince = "2026-12-27T00:00:00.000Z";
  const items = Array.from({ length: 40 }, (_, index) =>
    row(String(index).padStart(2, "0"), { state: "working" }),
  );
  const active = presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: id("live"),
    projectId,
    title: "live",
    status: "running",
    latestRunId: RunId.make("live"),
    activeRunId: RunId.make("live"),
  });
  const base = {
    environmentId,
    projectIds: [projectId],
    arrangement: EMPTY_ORCHESTRATOR_ARRANGEMENT,
    standings: projectStandings([{ ...active, updatedAt: "2026-12-27T14:00:00.000Z" }], new Map()),
    canWrite: false,
    prompts: [],
  };
  const projects = [{ projectId, shipped: 2 }];
  const first = globalWork(
    { ...base, input: { shippedSince }, data: { items, projects, nextCursor: null } },
    mSource,
  );
  expect(first.nextCursor?.threadId).toBe(id("38"));
  expect(first.complete).toBe(false);
  const second = globalWork(
    {
      ...base,
      input: { shippedSince, cursor: first.nextCursor! },
      data: { projects, items: items.slice(-1), nextCursor: null },
    },
    mSource,
  );
  expect(globalWorkNodes(second, new Set()).map(({ row }) => row.threadId)).toEqual([id("39")]);
  const cursor = { updatedAt: items[0]!.updatedAt, threadId: id("50") };
  const sparse = globalWork(
    {
      ...base,
      input: { shippedSince, cursor: first.nextCursor! },
      data: { projects, items: [], nextCursor: cursor },
    },
    mSource,
  );
  expect(sparse.nextCursor).toEqual(cursor);
  expect(workStanding(0, sparse.shipped, mSource, sparse.complete)).toEqual({
    need: "",
    shipped: "2 shipped today",
  });
});

it("keeps held gates and unsuccessful outcomes distinct from completion", () => {
  const rows = [
    row("hold", {
      state: "queued",
      reason: "approval",
      task: plan({ dependsOn: [id("parent")], waitFor: "approval" }),
    }),
    row("parent", { state: "working" }),
    row("ended", { state: "complete", reason: "turn-ended" }),
    row("chat", { state: "complete", chatOnly: "complete" }),
    row("archived", { state: "archived", stage: "testing" }),
  ];
  const view = workView(rows, [], "", mSource);
  expect(view.done).toEqual([]);
  expect(view.waitingDigest).toBe("an approval");
  expect(workViewNodes(view, false, false).map(({ row }) => row.title)).toEqual(["parent"]);
  expect(fact(rows, "chat")).toBe("Turn ended");
  expect(fact(rows, "ended")).toBe("Turn ended");
  expect(fact(rows, "archived")).toBe("Archived");
  expect(
    workProgress(rows[4]!, [{ key: "building", hidden: true }, { key: "testing" }], mSource),
  ).toEqual([{ key: "testing", label: "Testing", current: true, reached: false }]);
});
