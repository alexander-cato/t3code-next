const assert = require("node:assert/strict");
const test = require("node:test");
const { generateForkReleaseNotes } = require("./fork-release-notes.cjs");

const sha = (number) => number.toString(16).padStart(40, "0");
const current = sha(1);
const previous = sha(2);
const upstream = sha(3);
const olderUpstream = sha(4);
const futureUpstream = sha(5);
const tag = (number) => `v0.1.8-nightly.20261111.${number}`;
const release = (number, body, overrides = {}) => ({
  tag_name: tag(number),
  draft: false,
  published_at: `2026-11-11T${String(number).padStart(2, "0")}:00:00Z`,
  body,
  ...overrides,
});
const commit = (number, message, parents = [{}]) => ({
  sha: sha(number),
  commit: { message },
  parents,
});

function fixture({
  releases = [
    [
      release(2, "- **Upstream improvement.** Restore remote connections."),
      release(1, "- Old highlight."),
    ],
  ],
  relations = {},
  ranges = {},
  additionalRefs = {},
  pulls = {},
  previousRef = "previous",
} = {}) {
  const calls = [];
  const refs = {
    current,
    previous,
    [tag(1)]: olderUpstream,
    [tag(2)]: upstream,
    [tag(3)]: futureUpstream,
    ...additionalRefs,
  };
  const comparisons = {
    [`${upstream}...${current}`]: "ahead",
    [`${upstream}...${previous}`]: "behind",
    [`${olderUpstream}...${current}`]: "ahead",
    [`${olderUpstream}...${previous}`]: "ahead",
    [`${futureUpstream}...${current}`]: "behind",
    ...relations,
  };
  const repos = {
    async listReleases({ page = 1 }) {
      calls.push({ method: "listReleases", page });
      return { data: releases[page - 1] };
    },
    async getCommit(params) {
      calls.push({ method: "getCommit", ...params });
      return { data: { sha: refs[params.ref] } };
    },
    async compareCommitsWithBasehead(params) {
      calls.push({ method: "compare", ...params });
      return {
        data: {
          status: comparisons[params.basehead] ?? "ahead",
          commits: ranges[params.basehead]?.[(params.page ?? 1) - 1] ?? [],
        },
      };
    },
  };
  const pullRequests = {
    async get(params) {
      calls.push({ method: "pulls.get", ...params });
      const pull = pulls[params.pull_number];
      if (!pull || pull.status) {
        const error = new Error(pull?.status ? "Server Error" : "Not Found");
        error.status = pull?.status ?? 404;
        throw error;
      }
      return { data: pull };
    },
  };
  return {
    calls,
    options: {
      repository: "example/fork",
      ref: "current",
      previousRef,
      github: {
        rest: { repos, pulls: pullRequests },
        async paginate(method, params, map = (response) => response.data) {
          calls.push({ method: "paginate", ...params });
          const pages =
            method === repos.listReleases ? releases : (ranges[params.basehead] ?? [[]]);
          const result = [];
          let done = false;
          for (let index = 0; index < pages.length; index++) {
            result.push(
              ...map(await method({ ...params, page: index + 1 }), () => {
                done = true;
              }),
            );
            if (done) break;
          }
          return result;
        },
      },
    },
  };
}

const summary = (notes) => notes.split("<details>")[0];

test("uses only newly incorporated upstream nightlies and new fork-only commits", async () => {
  const forkCommit = commit(10, "feat(desktop): remember the selected provider (#42)");
  const upstreamCommit = commit(11, "feat: an upstream commit outside its nightly");
  const { options } = fixture({
    releases: [
      [release(3, "- Future highlight that has not shipped in this fork.")],
      [
        release(1, "- Old highlight."),
        release(
          2,
          "- **Upstream improvement.** Restore remote connections.\n\n<details><summary>Full changelog</summary>\n- Raw upstream commit.\n</details>",
        ),
      ],
    ],
    ranges: {
      [`${previous}...${current}`]: [[upstreamCommit, forkCommit]],
      [`${upstream}...${current}`]: [[forkCommit]],
    },
  });
  const notes = await generateForkReleaseNotes(options);
  assert.equal(
    summary(notes).trim(),
    "## New\n\n- Remember the selected provider\n\n## Other\n\n- **Upstream improvement.** Restore remote connections.",
  );
  assert.doesNotMatch(
    notes,
    /Future highlight|Raw upstream commit|Old highlight|an upstream commit/,
  );
  assert.match(
    notes,
    new RegExp(`https://github.com/example/fork/compare/${previous}\\.\\.\\.${current}`),
  );
  assert.match(notes, /<details>\s*<summary>Full changelog<\/summary>/);
  assert.doesNotMatch(summary(notes), /Source|https:\/\/github.com/);
});

test("does not repeat upstream highlights on a fork-only rebuild", async () => {
  const forkCommit = commit(10, "fix(web): retain the selected environment");
  const { options } = fixture({
    relations: { [`${upstream}...${previous}`]: "ahead" },
    ranges: {
      [`${previous}...${current}`]: [[forkCommit]],
      [`${upstream}...${current}`]: [[forkCommit]],
    },
  });
  const notes = await generateForkReleaseNotes(options);
  assert.equal(summary(notes).trim(), "## Fixes\n\n- Retain the selected environment");
  assert.match(notes, new RegExp(`/releases/tag/${tag(2)}`));
});

test("shows each merged pull request once, grouped by conventional type", async () => {
  const commits = [
    commit(10, "feat(web): first pass at the template gallery"),
    commit(11, "feat(web): polish gallery cards"),
    commit(12, "Merge pull request #42 from example/gallery", [{}, {}]),
    // An upstream squash-merge number; it must never be resolved against the fork.
    commit(13, "feat(upstream): polish remote media (#9999)"),
    commit(14, "Merge upstream sync", [{}, {}]),
    commit(15, "fix(web): tighten the sidebar rows"),
    commit(16, "chore(desktop): sweep the tray cache"),
    commit(17, "Merge pull request #58 from example/tray", [{}, {}]),
    commit(18, "Merge pull request #60 from example/docs", [{}, {}]),
    commit(19, "perf: late commit with no pull request"),
    commit(20, "fix(web): mystery patch"),
    commit(21, "Merge pull request #70 from example/mystery", [{}, {}]),
    commit(22, "fix: retry internal verification"),
    commit(23, "Merge pull request #179 from example/parallel-nightly", [{}, {}]),
    commit(24, "fix(scripts): share the check budget"),
    commit(25, "perf(test): speed up the suite"),
  ];
  const { options, calls } = fixture({
    releases: [[release(2, "- A nightly highlight."), release(1, "- Old baseline.")]],
    pulls: {
      179: {
        title: "perf(release): package nightly builds alongside main CI",
        merged_at: "2026-12-13T00:00:00Z",
      },
      42: { title: "feat(web): add a template gallery", merged_at: "2026-12-11T00:00:00Z" },
      58: { title: "fix(web): repair the sidebar", merged_at: "2026-12-11T00:00:00Z" },
      60: { title: "docs: refresh the contributor guide", merged_at: "2026-12-11T00:00:00Z" },
    },
    ranges: {
      [`${previous}...${current}`]: [commits],
      [`${upstream}...${current}`]: [commits],
    },
  });
  const notes = summary(await generateForkReleaseNotes(options));
  assert.equal(
    notes.trim(),
    "## New\n\n- Add a template gallery\n\n" +
      "## Fixes\n\n- Repair the sidebar\n- Mystery patch\n\n" +
      "## Performance\n\n- Late commit with no pull request\n\n" +
      "## Other\n\n- A nightly highlight.",
  );
  assert.deepEqual(
    calls
      .filter((call) => call.method === "pulls.get")
      .map((call) => call.pull_number)
      .sort((a, b) => a - b),
    [42, 58, 60, 70, 179],
  );
  assert.doesNotMatch(
    notes,
    /first pass|polish gallery|remote media|9999|tighten|tray cache|contributor guide|Merge|upstream sync/i,
  );
});

test("fails loudly when a pull request lookup errors instead of degrading", async () => {
  const commits = [
    commit(10, "fix(web): mystery patch"),
    commit(11, "Merge pull request #70 from example/mystery", [{}, {}]),
  ];
  const { options } = fixture({
    relations: { [`${upstream}...${previous}`]: "ahead" },
    pulls: { 70: { status: 500 } },
    ranges: {
      [`${previous}...${current}`]: [commits],
      [`${upstream}...${current}`]: [commits],
    },
  });
  await assert.rejects(() => generateForkReleaseNotes(options), /Server Error/);
});

test("omits merge and maintenance noise while preferring explicit release notes", async () => {
  const commits = [
    commit(10, "feat(web): restore thread search (#12)"),
    commit(11, "fix(ci): repair the build"),
    commit(12, "fix(deps): bump packages"),
    commit(13, "docs: update instructions"),
    commit(14, "chore: run checks"),
    commit(15, "test: cover provider selection"),
    commit(16, "Merge upstream\n\nRelease-Note: Incorrect merge highlight.", [{}, {}]),
    commit(17, "feat(build): change the release workflow"),
    commit(18, "fix: update dependencies"),
    commit(
      19,
      "refactor: internal implementation\n\nRelease-Note: Keep remote sessions connected after sleep.",
    ),
    commit(20, "fix: internal repair\n\nRelease-Note: none"),
  ];
  const { options } = fixture({
    relations: { [`${upstream}...${previous}`]: "ahead" },
    ranges: { [`${previous}...${current}`]: [commits], [`${upstream}...${current}`]: [commits] },
  });
  const notes = summary(await generateForkReleaseNotes(options));
  assert.match(notes, /Restore thread search/);
  assert.match(notes, /Keep remote sessions connected after sleep/);
  assert.equal((notes.match(/^- /gm) ?? []).length, 2);
});

test("paginates both commit ranges before intersecting their SHAs", async () => {
  const noise = Array.from({ length: 100 }, (_, index) => commit(index + 100, "chore: internal"));
  const olderForkCommit = commit(300, "feat: already present before this release");
  const forkCommit = commit(301, "perf: load long threads faster");
  const { options, calls } = fixture({
    relations: { [`${upstream}...${previous}`]: "ahead" },
    ranges: {
      [`${previous}...${current}`]: [noise, [forkCommit]],
      [`${upstream}...${current}`]: [[olderForkCommit, ...noise], [forkCommit]],
    },
  });
  assert.equal(
    summary(await generateForkReleaseNotes(options)).trim(),
    "## Performance\n\n- Load long threads faster",
  );
  for (const basehead of [`${previous}...${current}`, `${upstream}...${current}`]) {
    assert.ok(
      calls.some(
        (call) => call.method === "compare" && call.basehead === basehead && call.page === 2,
      ),
    );
  }
});

test("describes a first release using only the newest included upstream baseline", async () => {
  for (const countSummary of ["**3 performance improvements.**", "**3 bug fixes.**"]) {
    const { options } = fixture({
      releases: [[release(2, countSummary), release(1, "- Old highlight.")]],
    });
    delete options.previousRef;
    const notes = await generateForkReleaseNotes(options);
    assert.match(summary(notes), /First CCode release\./);
    assert.ok(summary(notes).includes(countSummary.slice(2)));
    assert.match(summary(notes), /## Other\n\n- \*\*3 /);
    assert.doesNotMatch(summary(notes), /## New|## Fixes|CCode:/);
    assert.doesNotMatch(notes, /Old highlight|compare\/0000000000000000000000000000000000000002/);
  }
});

test("reports a rebuild honestly when no user-facing changes are found", async () => {
  const { options } = fixture({ relations: { [`${upstream}...${previous}`]: "ahead" } });
  assert.match(
    summary(await generateForkReleaseNotes(options)),
    /No user-facing changes were identified since the previous CCode release\./,
  );
});

test("deduplicates and bounds highlights while leaving room for a new upstream highlight", async () => {
  const commits = Array.from({ length: 10 }, (_, index) =>
    commit(10 + index, `fix: repair action ${index}`),
  );
  commits.unshift(
    commit(31, "refactor: internal\n\nRelease-Note: Reopen closed threads after restart."),
  );
  commits.push(commit(30, "fix(web): repair action 9 (#55)"));
  const { options } = fixture({
    ranges: { [`${previous}...${current}`]: [commits], [`${upstream}...${current}`]: [commits] },
  });
  const notes = summary(await generateForkReleaseNotes(options));
  assert.equal((notes.match(/^- /gm) ?? []).length, 7);
  assert.equal((notes.match(/Repair action 9/g) ?? []).length, 1);
  assert.match(notes, /^## Other\n\n- Reopen closed threads after restart\./m);
  assert.match(notes, /Upstream improvement/);
  assert.equal((notes.match(/^- Repair action/gm) ?? []).length, 5);
});

test("collapses repeated change descriptions and drops attribution tails", async () => {
  const repeated = [
    ...Array.from({ length: 13 }, (_, index) =>
      commit(10 + index, "fix(orchestrator): localize needs-you request actions"),
    ),
    commit(30, "fix: enable automatic updates"),
    commit(31, "revert: enable automatic updates"),
    commit(32, "fix: restore pane focus (#55)"),
  ];
  const { options } = fixture({
    releases: [
      [
        release(
          2,
          [
            "* fix(orchestrator): localize needs-you request actions by @dev in https://github.com/pingdotgg/t3code/pull/148",
            "* fix(orchestrator): localize needs-you request actions by @other in https://github.com/pingdotgg/t3code/pull/149",
            "* fix(orchestrator): clarify needs-you requests by @dev in https://github.com/pingdotgg/t3code/pull/150",
            "* fix: restore pane focus (#100) by @dependabot[bot] in https://github.com/pingdotgg/t3code/pull/151",
            "* revert: remember pinned threads by @dev in https://github.com/pingdotgg/t3code/pull/152",
          ].join("\n"),
        ),
        release(1, "- Old highlight."),
      ],
    ],
    ranges: {
      [`${previous}...${current}`]: [repeated],
      [`${upstream}...${current}`]: [repeated],
    },
  });
  const notes = summary(await generateForkReleaseNotes(options));
  assert.equal(
    notes.trim(),
    "## Fixes\n\n" +
      "- Restore pane focus\n" +
      "- Enable automatic updates\n" +
      "- Localize needs-you request actions\n" +
      "- Clarify needs-you requests\n\n" +
      "## Other\n\n" +
      "- Revert enable automatic updates\n" +
      "- Revert remember pinned threads",
  );
  assert.doesNotMatch(notes, /fix\(|by @dev|github\.com\/pingdotgg\/t3code\/pull/);
});

test("ignores invalid release entries and rejects incomplete API responses", async () => {
  const { options } = fixture({
    releases: [
      [
        null,
        {},
        release(3, "- Draft.", { draft: true }),
        release(2, "- Valid."),
        release(1, "- Old highlight."),
      ],
    ],
  });
  assert.match(summary(await generateForkReleaseNotes(options)), /Valid/);
  options.github.rest.repos.getCommit = async () => ({ data: {} });
  await assert.rejects(generateForkReleaseNotes(options), /commit SHA/);
});

test("stops walking historical nightlies once the previous release baseline is found", async () => {
  const { options, calls } = fixture({
    releases: [
      [
        release(2, "- New highlight."),
        release(1, "- Old highlight."),
        release(0, "- Ancient highlight."),
      ],
    ],
  });
  await generateForkReleaseNotes(options);
  assert.ok(!calls.some((call) => call.method === "getCommit" && call.ref === tag(0)));
});

test("fails clearly rather than claiming highlights when the previous baseline is unavailable", async () => {
  const { options } = fixture({ releases: [[release(2, "- New highlight.")]] });
  await assert.rejects(
    generateForkReleaseNotes(options),
    /Could not find a published upstream nightly contained in the previous fork release/,
  );
});

test("stops release pagination after 100 valid published nightly candidates", async () => {
  const candidates = Array.from({ length: 100 }, (_, index) =>
    release(2, "- New highlight.", { tag_name: tag(index + 10) }),
  );
  const { options, calls } = fixture({
    releases: [
      [
        ...candidates.slice(0, 97),
        null,
        release(3, "- Draft.", { draft: true }),
        release(2, "- Stable.", { tag_name: "v0.1.8" }),
      ],
      candidates.slice(97),
      [release(1, "- Previous baseline.")],
    ],
    additionalRefs: Object.fromEntries(candidates.map((release) => [release.tag_name, upstream])),
  });
  await assert.rejects(generateForkReleaseNotes(options), /baseline within 100 candidates/);
  assert.deepEqual(
    calls.filter((call) => call.method === "listReleases").map((call) => call.page),
    [1, 2],
  );
});
