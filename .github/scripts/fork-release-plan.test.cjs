const assert = require("node:assert/strict");
const test = require("node:test");
const { nextVersion, resolveRelease, requireSuccessfulCI } = require("./fork-release-plan.cjs");
const sha = "a".repeat(40);
const previous = "b".repeat(40);
function fixture() {
  const state = {
    ref: sha,
    protected: true,
    verified: true,
    latest: "success",
    ci: {
      id: 2,
      run_attempt: 1,
      event: "push",
      head_branch: "main",
      head_sha: sha,
      path: ".github/workflows/ci.yml",
      repository: { full_name: "alexander-cato/t3code-next" },
      head_repository: { full_name: "alexander-cato/t3code-next" },
    },
    runs: [],
    artifacts: new Map(),
    current: [{ tag_name: "v0.1.10-nightly.20261114.391" }],
    ancestry: "ahead",
    files: [{ filename: "apps/web/src/index.ts" }],
  };
  const github = {
    rest: {
      repos: {
        getBranch: async () => ({
          data: { protected: state.protected, commit: { sha: state.ref } },
        }),
        getCommit: async ({ ref }) => ({
          data: {
            sha: ref.startsWith("v") ? previous : ref,
            commit: { verification: { verified: state.verified } },
            committer: { login: "web-flow" },
          },
        }),
        listReleases: () => {},
        compareCommitsWithBasehead: async () => ({
          data: { status: state.ancestry, files: state.files },
        }),
        getContent: async () => ({
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from('{"version":"0.1.9"}').toString("base64"),
          },
        }),
      },
      actions: {
        listWorkflowRunArtifacts: () => {},
        listWorkflowRuns: async () => ({
          data: {
            workflow_runs: [
              {
                status: "completed",
                conclusion: state.latest,
                ...state.ci,
              },
              {
                id: 1,
                status: "completed",
                conclusion: "success",
                head_sha: sha,
                head_repository: { full_name: "alexander-cato/t3code-next" },
              },
            ],
          },
        }),
      },
    },
    paginate: async (method, query) => {
      if (method === github.rest.repos.listReleases) return state.current;
      if (method === github.rest.actions.listWorkflowRunArtifacts)
        return state.artifacts.get(query.run_id) ?? [];
      assert.equal(query.workflow_id, "fork-nightly-desktop.yml");
      return state.runs;
    },
  };
  const context = {
    repo: { owner: "alexander-cato", repo: "t3code-next" },
    ref: "refs/heads/main",
    sha,
    eventName: "workflow_dispatch",
    payload: {},
  };
  return { state, github, context, now: new Date("2026-11-14T10:00:00Z") };
}

test("version increases across old and successor releases, including drafts and clock rollback", () => {
  const now = new Date("2026-11-14T10:00:00Z");
  assert.equal(
    nextVersion("0.1.9", [{ tag_name: "v0.1.10-nightly.20261114.391" }], now),
    "0.1.10-nightly.20261114.392",
  );
  assert.equal(
    nextVersion("0.1.9", [{ tag_name: "v0.1.10-nightly.20261115.402", draft: true }], now),
    "0.1.10-nightly.20261115.403",
  );
  assert.equal(
    nextVersion("0.1.9", [{ tag_name: "v0.2.0-nightly.20261114.5" }], now),
    "0.2.0-nightly.20261114.6",
  );
  assert.equal(nextVersion("0.1.9", [{ tag_name: "v0.2.0" }], now), "0.2.1-nightly.20261114.1");
  assert.equal(
    nextVersion("0.1.9", [{ tag_name: "v0.1.10-nightly.20261112.346" }], now),
    "0.1.10-nightly.20261114.1",
  );
});

test("reserves distinct versions for unpublished candidates from separate runs", () => {
  const now = new Date("2026-11-14T10:00:00Z");
  const first = nextVersion("0.1.9", [], now, "10");
  const second = nextVersion("0.1.9", [], now, "11");
  assert.equal(first, "0.1.10-nightly.20261114.100010");
  assert.equal(second, "0.1.10-nightly.20261114.100011");
  assert.throws(() => nextVersion("0.1.9", [{ tag_name: `v${second}` }], now, "10"), /older/);
});

test("accepts a verified normal GitHub merge commit, pins main, and continues the release history", async () => {
  const input = fixture();
  assert.deepEqual(await resolveRelease(input), {
    build: true,
    ref: sha,
    previousRef: undefined,
    version: "0.1.10-nightly.20261114.392",
    tag: "v0.1.10-nightly.20261114.392",
  });
  input.state.ref = previous;
  assert.equal((await resolveRelease(input)).build, false);
  // With no releases here yet, versions still continue above the retired fork's last release.
  const fresh = fixture();
  fresh.state.current = [];
  fresh.now = new Date("2026-11-12T10:00:00Z");
  assert.equal((await resolveRelease(fresh)).version, "0.1.10-nightly.20261112.392");
});

test("rejects an unsigned commit, unprotected main, failed latest CI, and untrusted workflow events", async () => {
  for (const [field, value, pattern] of [
    ["verified", false, /verified/],
    ["protected", false, /protected/],
    ["latest", "failure", /latest CI/],
  ]) {
    const input = fixture();
    input.state[field] = value;
    await assert.rejects(resolveRelease(input), pattern);
  }
  const input = fixture();
  input.context.eventName = "workflow_run";
  input.context.payload.workflow_run = {
    event: "pull_request",
    head_branch: "main",
    conclusion: "success",
    head_repository: { full_name: "attacker/repo" },
    head_sha: sha,
  };
  await assert.rejects(resolveRelease(input), /manual main dispatch/);
  input.context.ref = "refs/heads/feature";
  await assert.rejects(resolveRelease(input), /protected main branch/);
});

test("skips a release when only CI, docs, or notes changed since the previous one, unless forced", async () => {
  const released = (input) => {
    input.state.current = [
      {
        tag_name: "v0.1.10-nightly.20261114.400",
        draft: false,
        published_at: "2026-11-14T00:00:00Z",
      },
    ];
    return input;
  };
  const unshipped = [
    { filename: ".github/workflows/ci.yml" },
    { filename: "docs/operations/development.md" },
    { filename: "AGENTS.md" },
  ];
  for (const [files, build] of [
    [unshipped, false],
    [[...unshipped, { filename: "apps/desktop/src/main.ts" }], true],
    [[{ filename: ".github/scripts/x.cjs", previous_filename: "scripts/x.ts" }], true],
    [Array.from({ length: 300 }, () => ({ filename: "docs/a.md" })), true],
  ]) {
    const input = released(fixture());
    input.state.files = files;
    assert.equal((await resolveRelease(input)).build, build);
  }
  const forced = released(fixture());
  forced.state.files = unshipped;
  assert.equal((await resolveRelease({ ...forced, force: true })).build, true);
});

test("refuses release rollback and fails closed when release history cannot be read", async () => {
  const input = fixture();
  input.state.current = [
    {
      tag_name: "v0.1.10-nightly.20261114.400",
      draft: false,
      published_at: "2026-11-14T00:00:00Z",
    },
  ];
  input.state.ancestry = "behind";
  await assert.rejects(resolveRelease(input), /older than/);
  input.github.paginate = async () => {
    throw new Error("API unavailable");
  };
  await assert.rejects(resolveRelease(input), /API unavailable/);
});

function automatic() {
  const input = fixture();
  input.context.eventName = "workflow_run";
  input.context.payload = { action: "requested", workflow_run: { ...input.state.ci } };
  input.state.ci.status = "in_progress";
  input.state.latest = null;
  return { ...input, ref: sha };
}

test("either completion order gates delivery on the pinned CI run even as main advances", async () => {
  for (const ciFirst of [true, false]) {
    const input = automatic();
    assert.equal((await resolveRelease(input)).ref, sha);
    input.state.ref = previous;
    const finish = () => {
      input.state.ci.status = "completed";
      input.state.latest = "success";
    };
    if (ciFirst) finish();
    let waits = 0;
    const ci = await requireSuccessfulCI({
      ...input,
      wait: () => {
        waits++;
        finish();
      },
    });
    assert.equal(waits, ciFirst ? 0 : 1);
    assert.equal(ci.id, 2);
    assert.equal((await resolveRelease(input)).build, false);
  }
});

test("untrusted triggers and different CI runs cannot start signing or approve delivery", async () => {
  for (const change of [
    { id: 3 },
    { head_sha: previous },
    { head_branch: "feature" },
    { event: "pull_request" },
    { event: "workflow_dispatch" },
    { path: ".github/workflows/other.yml" },
    { repository: { full_name: "other/repo" } },
    { head_repository: { full_name: "other/repo" } },
  ]) {
    const input = automatic();
    Object.assign(input.state.ci, change, { status: "completed", conclusion: "success" });
    await assert.rejects(resolveRelease(input), /mismatched/);
    await assert.rejects(requireSuccessfulCI(input), /mismatched/);
  }
  const input = automatic();
  input.context.payload.action = "completed";
  await assert.rejects(resolveRelease(input), /main CI push/);
});

test("CI failures, cancellations, pending reruns and timeout withhold the candidate", async () => {
  const input = automatic();
  let waits = 0;
  await assert.rejects(requireSuccessfulCI({ ...input, wait: () => waits++ }), /in_progress/);
  assert.equal(waits, 30);
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "neutral"]) {
    Object.assign(input.state.ci, { status: "completed", conclusion });
    await assert.rejects(resolveRelease(input), /did not pass/);
    await assert.rejects(requireSuccessfulCI(input), /did not pass/);
  }
  Object.assign(input.state.ci, { run_attempt: 2, status: "queued", conclusion: null });
  await assert.rejects(requireSuccessfulCI(input), /queued/);
  Object.assign(input.state.ci, { status: "completed", conclusion: "success" });
  assert.equal((await requireSuccessfulCI(input)).run_attempt, 2);
  Object.assign(input.state.ci, { run_attempt: 3, status: "in_progress", conclusion: null });
  const manual = fixture().context;
  await assert.rejects(resolveRelease({ ...input, context: manual, force: true }), /latest CI/);
  await assert.rejects(requireSuccessfulCI({ ...input, context: manual }), /in_progress/);
});

test("only the successful current CI retry can recover a failed first attempt", async () => {
  const input = automatic();
  input.context.payload.action = "completed";
  Object.assign(input.context.payload.workflow_run, { run_attempt: 2, conclusion: "success" });
  Object.assign(input.state.ci, { run_attempt: 2, status: "completed", conclusion: "success" });
  assert.equal((await resolveRelease(input)).build, true);
  input.state.ci.run_attempt = 3;
  assert.equal((await resolveRelease(input)).build, false);
  input.state.ci.conclusion = "cancelled";
  await assert.rejects(resolveRelease(input), /cancelled/);
});

test("a late first success recovers a timed-out build only for its original main tip", async () => {
  const input = automatic();
  assert.equal((await resolveRelease(input)).build, true);
  await assert.rejects(requireSuccessfulCI({ ...input, wait: () => {} }), /in_progress/);
  input.context.payload.action = "completed";
  input.context.payload.workflow_run.conclusion = "success";
  Object.assign(input.state.ci, { status: "completed", conclusion: "success" });
  assert.equal((await resolveRelease(input)).ref, sha);
  assert.equal((await requireSuccessfulCI(input)).run_attempt, 1);
  input.state.ref = previous;
  assert.equal((await resolveRelease(input)).build, false);
  input.context.sha = previous;
  await assert.rejects(resolveRelease(input), /main CI push/);
});

const publicTag = "v0.1.10-nightly.20261114.391";
const candidate = "c".repeat(40);
const internal = [
  ".github/scripts/fork-release-plan.cjs",
  ".github/scripts/fork-release-plan.test.cjs",
  ".github/scripts/fork-release-promotion.cjs",
  ".github/scripts/verify-fork-artifacts.test.cjs",
  ".github/workflows/fork-nightly-desktop.yml",
  "docs/operations/03_release.md",
  "apps/server/src/example.test.ts",
  "apps/web/test/browserSetup.ts",
  "scripts/check-changed.ts",
].map((filename) => ({ filename }));

function withCandidate() {
  const input = automatic();
  const { state, github } = input;
  state.current = [{ tag_name: publicTag, draft: false, published_at: "2026-11-14T01:00:00Z" }];
  const add = (id, source = candidate, baseline = publicTag) => {
    const repository = { full_name: "alexander-cato/t3code-next" };
    const run = {
      id,
      run_number: id,
      run_attempt: 1,
      head_sha: source,
      head_branch: "main",
      repository,
      head_repository: repository,
      event: "workflow_run",
      status: "completed",
      conclusion: "success",
      path: ".github/workflows/fork-nightly-desktop.yml",
      updated_at: "2026-11-14T03:00:00Z",
    };
    const artifact = {
      id,
      name: `fork-desktop-mac-arm64-1_v0.1.10-nightly.20261114.${id}_${baseline}_${source}`,
      created_at: run.updated_at,
      expires_at: "2026-11-28T03:00:00Z",
      digest: `sha256:${"a".repeat(64)}`,
      expired: false,
    };
    state.runs.push(run);
    state.artifacts.set(id, [artifact]);
    return { run, artifact };
  };
  const listCI = github.rest.actions.listWorkflowRuns;
  github.rest.actions.listWorkflowRuns = async (query) => {
    if (query.head_sha === sha) return listCI(query);
    const ci = {
      ...state.ci,
      head_sha: query.head_sha,
      status: "completed",
      conclusion: state.candidateCI ?? "success",
    };
    return { data: { workflow_runs: [ci] } };
  };
  state.sinceCandidate = internal;
  github.rest.repos.compareCommitsWithBasehead = async ({ basehead }) => ({
    data: {
      status: state.statuses?.[basehead] ?? "ahead",
      files: basehead === `${previous}...${sha}` ? state.files : state.sinceCandidate,
    },
  });
  return { ...input, add };
}

test("automatic packaging compares shipped inputs to the candidate but keeps public notes pinned", async () => {
  const input = withCandidate();
  input.add(392);
  assert.equal((await resolveRelease(input)).build, false);
  for (const filename of [
    "apps/server/src/bin.ts",
    "apps/web/src/main.tsx",
    "packages/shared/src/semver.ts",
    "apps/desktop/package.json",
    "pnpm-lock.yaml",
    "scripts/build-desktop-artifact.ts",
    "scripts/sign-macos.ts",
    "scripts/lib/public-config.ts",
    "unknown",
  ]) {
    input.state.sinceCandidate = [...internal, { filename }];
    const plan = await resolveRelease(input);
    assert.equal(plan.build, true, filename);
    assert.equal(plan.previousRef, previous);
    assert.equal(plan.previousTag, publicTag);
  }
  input.state.sinceCandidate = [
    { filename: "docs/file.md", previous_filename: "apps/server/src/bin.ts" },
  ];
  assert.equal((await resolveRelease(input)).build, true);
  input.state.sinceCandidate = Array(300).fill(internal[0]);
  assert.equal((await resolveRelease(input)).build, true);
  input.state.files = internal;
  Object.assign(input.state.ci, { status: "completed", conclusion: "success" });
  assert.equal(
    (await resolveRelease({ ...input, context: fixture().context, force: true })).build,
    true,
  );
});

test("a failed, skipped, expired, mismatched or unrelated build cannot hide pending changes", async () => {
  for (const change of [
    ({ run }) => (run.conclusion = "failure"),
    ({ run }) => (run.conclusion = "cancelled"),
    ({ run }) => (run.event = "workflow_dispatch"),
    ({ run }) => (run.head_repository = { full_name: "other/repo" }),
    ({ run }) => (run.head_sha = sha),
    ({ run }) => run.run_attempt++,
    ({ artifact }) => (artifact.expired = true),
    ({ state }) => state.artifacts.clear(),
    ({ state }) => (state.candidateCI = "failure"),
    ({ state }) => (state.statuses = { [`${previous}...${candidate}`]: "behind" }),
    ({ state }) => (state.statuses = { [`${candidate}...${sha}`]: "diverged" }),
    ({ state }) =>
      state.current.push({
        draft: true,
        body: "<!-- fork-nightly-withdrawn -->",
        target_commitish: candidate,
      }),
  ]) {
    const input = withCandidate();
    change({ ...input.add(392), state: input.state });
    assert.equal((await resolveRelease(input)).build, true);
  }
  const input = withCandidate();
  input.add(392, sha);
  input.add(393).run.conclusion = "cancelled";
  assert.equal((await resolveRelease(input)).build, false);
});

test("promoting A after B was built requires one fresh soak unless a replacement or public already covers B", async () => {
  const input = withCandidate();
  input.add(392, candidate, "first").run.updated_at = "2026-11-14T00:30:00Z";
  assert.equal((await resolveRelease(input)).build, true);
  input.add(393, candidate, "first");
  assert.equal((await resolveRelease(input)).build, true);
  input.add(394);
  assert.equal((await resolveRelease(input)).build, false);
  input.state.artifacts.clear();
  input.state.files = internal;
  assert.equal((await resolveRelease(input)).build, false);
});

test("an internal-only merge during packaging waits for the older result, never for a newer or shipping change", async () => {
  for (const outcome of [
    "success",
    "failure",
    "cancelled",
    "shipping",
    "newer",
    "moved",
    "timeout",
  ]) {
    const input = withCandidate();
    const { run } = input.add(392);
    run.status = "in_progress";
    run.conclusion = null;
    if (outcome === "shipping")
      input.state.sinceCandidate = [{ filename: "apps/server/src/bin.ts" }];
    let waits = 0;
    input.github.rest.actions.getWorkflowRun = async ({ run_id }) => {
      assert.equal(run_id, run.id);
      if (outcome === "timeout") return { data: run };
      run.status = "completed";
      run.conclusion = outcome;
      if (outcome === "moved") input.state.ref = previous;
      return { data: run };
    };
    const plan = await resolveRelease({
      ...input,
      runNumber: outcome === "newer" ? "391" : "393",
      wait: () => waits++,
    });
    assert.equal(
      waits,
      outcome === "timeout" ? 40 : ["shipping", "newer"].includes(outcome) ? 0 : 1,
      outcome,
    );
    assert.equal(plan.build, !["success", "moved"].includes(outcome), outcome);
  }
});
