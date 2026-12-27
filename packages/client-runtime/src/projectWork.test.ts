import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import type { ProjectWorkRow } from "./orchestratorPresentation.ts";
import {
  globalWork,
  workFact,
  workStanding,
  workSummary,
  workTree,
  workView,
} from "./projectWork.ts";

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
    ["announce", "then"],
  ]);
  expect(fact(rows, "docs")).toBe("Next");
  expect(fact(rows, "announce")).toBe("Then");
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
  const review = { task: plan({ helps: id("build") }), agents: [codex] };
  const rows = [
    row("build", { state: "working", stage: "review" }),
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
  const pr = { number: 312 };
  const rows = [
    row("build", { state: "working", stage: "building", since: "2026-12-27T14:48:00.000Z" }),
    row("checks", { reason: "checks", pullRequest: { ...pr, checksDone: 3, checksTotal: 5 } }),
    row("unwatched", { reason: "checks", pullRequest: pr }),
    row("limit", { reason: "usage-reset", resetAt: "2026-12-27T21:00:00.000Z" }),
    row("other", {
      ...after("gone"),
      waitsOn: [{ threadId: id("gone"), title: "Export a trip", projectId }],
    }),
    row("failed", { state: "blocked", reason: "checks-failed", pullRequest: { number: 88 } }),
    row("merged", { state: "complete", delivery: "merged", pullRequest: { number: 305 } }),
    row("asked", { state: "needs-you", reason: "question", task: plan({}) }),
    row("plain", { task: plan({}) }),
  ];
  expect(fact(rows, "build")).toBe("Building · 12m");
  expect(fact(rows, "checks")).toBe("Checks on #312 · 3 of 5");
  expect(fact(rows, "unwatched")).toBe("Checks on #312");
  expect(fact(rows, "limit")).toMatch(/^Usage resets /);
  expect(fact(rows, "other")).toBe("After Export a trip");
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
    row("shipped", { state: "complete" }),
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
  expect(workView([], [], "", mSource).empty).toBe(true);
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
  expect(workSummary(workTree(rows)[0]!, context)).toBe(
    "Building for 12m. 2 tasks start when it finishes.",
  );
});

it("lists Global work by project, with quiet projects apart", () => {
  const other = ProjectId.make("project:ledger");
  const quiet = ProjectId.make("project:notes");
  const result = globalWork(
    [
      { projectId: quiet, rows: [], prompts: [], shipped: 0, more: false },
      {
        projectId: other,
        rows: [row("wait", { projectId: other, reason: "checks" })],
        prompts: [],
        shipped: 2,
        more: false,
      },
      {
        projectId,
        rows: [row("build", { state: "working" }), row("asked", { state: "needs-you" })],
        prompts: [],
        shipped: 1,
        more: true,
      },
    ],
    mSource,
  );
  expect(result.projects.map((project) => project.projectId)).toEqual([projectId, other]);
  expect(result.quiet).toEqual([quiet]);
  expect(result.answers.map((answer) => answer.projectId)).toEqual([projectId]);
  expect(result).toMatchObject({ answerCount: 1, shipped: 3 });
  expect(result.projects[1]).toMatchObject({ waitingCount: 1, waitingDigest: "checks" });
});
