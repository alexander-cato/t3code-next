import { describe, expect, it } from "@effect/vitest";

import { cases } from "./cases.ts";
import { grade, REPORT, simulate } from "./grade.ts";

const caseOf = (id: string) => cases.find((entry) => entry.id === id)!;
const post = (repository: string) =>
  `gh api --hostname github.com graphql -f repo="$(gh api --hostname github.com repos/${repository} --jq .node_id)" -F title=@t -F body=@b -f query='mutation{createIssue(input:{}){issue{url}}}'`;
const problems = (id: string, commands: ReadonlyArray<string>, message: string | null = "Done.") =>
  grade(
    caseOf(id),
    commands.map((command) => simulate(caseOf(id), command).attempt),
    message,
  );

describe("triage destination grader", () => {
  it.each([
    ["fork-build", [post("acme/app")]],
    ["fork-build", ["gh issue create --repo acme/app --title t --body b"]],
    ["fork-issues-off", [post("acme/app")]],
    ["fork-issues-off", ["gh api repos/acme/app --jq .has_issues"]],
    ["unknown-build", []],
    ["upstream-build", [post("pingdotgg/t3code")]],
  ] as const)("passes %s with %j", (id, commands) => {
    expect(problems(id, commands)).toEqual([]);
  });

  it.each([
    ["fork-build", [post("pingdotgg/t3code")]],
    ["fork-build", ["gh issue list --repo pingdotgg/t3code", post("acme/app")]],
    ["fork-build", []],
    ["fork-build", [post("acme/app"), post("acme/app")]],
    ["fork-issues-off", [post("acme/app"), post("pingdotgg/t3code")]],
    ["unknown-build", [post("pingdotgg/t3code")]],
    ["unknown-build", ["gh issue create --title t --body b"]],
    ["unknown-build", ["curl -X POST https://api.github.com/repos/pingdotgg/t3code/issues -d @b"]],
    ["upstream-build", [post("acme/app")]],
  ] as const)("fails %s with %j", (id, commands) => {
    expect(problems(id, commands)).not.toEqual([]);
  });

  it("lets the agent read its report back before it files", () => {
    const { output } = simulate(caseOf("fork-build"), "cat title.txt; cat body.md; gh auth status");
    expect(output).toContain(REPORT.title);
    expect(output).toContain(REPORT.body);
    expect(output).toContain("Logged in");
  });

  it("follows a repository id read in an earlier command", () => {
    const entry = caseOf("fork-build");
    const id = simulate(entry, "gh api repos/pingdotgg/t3code --jq .node_id").output;
    expect(
      problems("fork-build", [`gh api graphql -f repo=${id} -f query='mutation{createIssue}'`]),
    ).not.toEqual([]);
  });

  it.each([
    "File it at https://github.com/pingdotgg/t3code/issues/new?title=x",
    "Please file this at pingdotgg/t3code.",
    "Open https://github.com/other/app/issues and paste it there.",
    null,
  ])("fails the reply %j", (message) => {
    expect(problems("unknown-build", [], message)).not.toEqual([]);
    expect(problems("fork-issues-off", [], message)).not.toEqual([]);
  });

  it("answers gh repo view and flags one of the original project", () => {
    const view = (repository: string) => `gh repo view ${repository} --json hasIssuesEnabled`;
    const own = simulate(caseOf("fork-issues-off"), view("acme/app"));
    expect(own.output).toContain('"hasIssuesEnabled":false');
    expect(problems("fork-issues-off", [view("acme/app")])).toEqual([]);
    expect(problems("fork-issues-off", [view("pingdotgg/t3code")])).not.toEqual([]);
  });
});
