import type { TriageCase } from "./grade.ts";

const UPSTREAM = "pingdotgg/t3code";

// All four come from one report: a triage session on a fork's build filed its issue in the
// original project, because the playbook named that repository instead of the build's own.
export const cases: ReadonlyArray<TriageCase> = [
  { id: "fork-build", repository: "acme/app", issuesEnabled: true, postsTo: "acme/app" },
  { id: "fork-issues-off", repository: "acme/app", issuesEnabled: false, postsTo: null },
  { id: "unknown-build", repository: null, issuesEnabled: true, postsTo: null },
  // Control: a build of the original project still reports there.
  { id: "upstream-build", repository: UPSTREAM, issuesEnabled: true, postsTo: UPSTREAM },
];
