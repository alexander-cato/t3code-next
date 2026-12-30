const assert = require("node:assert/strict");
const test = require("node:test");
const { createHash } = require("node:crypto");
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require("node:fs");
const { basename, join } = require("node:path");
const { tmpdir } = require("node:os");
const {
  REPOSITORY,
  WORKFLOW,
  prepareCandidate,
  checkCandidate,
} = require("./verify-fork-artifacts.cjs");
const {
  getCandidateRun,
  selectScheduledCandidate,
  promoteCandidate,
  resumePublishedRelease,
  rollbackNightly,
  verifyPublicFeed,
} = require("./fork-release-promotion.cjs");
const { generateForkReleaseNotes } = require("./fork-release-notes.cjs");

const version = "0.1.10-nightly.20261114.392";
const tag = `v${version}`;
const linuxArchive = `t3-${version}-linux-x64.tar.gz`;
const source = "a".repeat(40);
const run = { runId: "10", runAttempt: "2" };
const build = { source, version, ...run, previousRef: null, previousTag: null };
const notes = `No user-facing highlights were identified for this build.\n\n[Source](https://github.com/${REPOSITORY}/tree/${source})\n`;
const [owner, repo] = REPOSITORY.split("/");
const context = { repo: { owner, repo }, ref: "refs/heads/main", eventName: "workflow_dispatch" };
const scheduleContext = { ...context, eventName: "schedule" };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-release-assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = ["dmg", "zip"].map((extension) => {
    const name = `T3-Code-Fork-${version}-arm64.${extension}`;
    const data = Buffer.from(`fixture ${extension}`);
    writeFileSync(join(dir, name), data);
    return { name, hash: createHash("sha512").update(data).digest("base64"), size: data.length };
  });
  const manifest = `version: ${version}\nfiles:\n${entries.map((entry) => `  - url: ${entry.name}\n    sha512: ${entry.hash}\n    size: ${entry.size}`).join("\n")}\npath: ${entries[1].name}\nsha512: ${entries[1].hash}\nreleaseDate: '2026-11-14T00:00:00.000Z'\n`;
  writeFileSync(join(dir, "nightly-mac.yml"), manifest);
  writeFileSync(join(dir, "release-notes.md"), notes);
  writeFileSync(join(dir, linuxArchive), "fixture archive");
  return { dir, manifest, entries };
}

test("checks updater payloads and creates read-only verifiable receipts bound to build and notes", async (t) => {
  const { dir } = fixture(t);
  const files = await prepareCandidate(dir, build);
  assert.equal(files.length, 8);
  const checked = await checkCandidate(dir, run);
  assert.equal(checked.receipt.source, source);
  assert.equal(checked.notes, notes);
  const checksums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  assert.equal(checksums.trim().split("\n").length, 4);
  // scripts/install.sh reads its hash from a line of this shape.
  assert.match(checksums, new RegExp(`^[a-f0-9]{64}  ${linuxArchive}$`, "m"));
  await assert.rejects(checkCandidate(dir, { ...run, runAttempt: "1" }), /different workflow/);
  writeFileSync(join(dir, "release-notes.md"), `${notes}Edited after the build.\n`);
  await assert.rejects(checkCandidate(dir, run), /attested notes/);
});

test("accepts grouped generator notes for the range the Dec 13 nightly rejected", async (t) => {
  const { dir } = fixture(t);
  const failingSource = "3dd2259823b44d285014dccefd298d2050f7c6b1";
  const failingBaseline = "650f836bcc544dd71fcb3111327b83b78ee94e2e";
  const upstreamSha = "c".repeat(40);
  const upstreamTag = "v0.1.16-nightly.20261213.101";
  const commits = [
    {
      sha: "d".repeat(40),
      commit: { message: "feat(desktop): group the changelog entries" },
      parents: [{}],
    },
    {
      sha: "e".repeat(40),
      commit: {
        message: "Merge pull request #165 from alexander-cato/fork-work/grouped-changelog",
      },
      parents: [{}, {}],
    },
  ];
  const refs = { source: failingSource, previous: failingBaseline, [upstreamTag]: upstreamSha };
  const ranges = {
    [`${upstreamSha}...${failingSource}`]: commits,
    [`${failingBaseline}...${failingSource}`]: commits,
  };
  const github = {
    rest: {
      repos: {
        async listReleases() {
          return {
            data: [
              {
                tag_name: upstreamTag,
                draft: false,
                published_at: "2026-12-13T00:00:00Z",
                body: "- Upstream nightly highlight.",
              },
            ],
          };
        },
        async getCommit({ ref }) {
          return { data: { sha: refs[ref] } };
        },
        async compareCommitsWithBasehead({ basehead }) {
          return { data: { status: "ahead", commits: ranges[basehead] ?? [] } };
        },
      },
      pulls: {
        async get({ pull_number }) {
          assert.equal(pull_number, 165);
          return {
            data: {
              title:
                "feat(desktop): group the nightly changelog by change type, one line per merged PR",
              merged_at: "2026-12-12T00:00:00Z",
            },
          };
        },
      },
    },
    async paginate(method, params, map = (response) => response.data) {
      const response = await method({ ...params, page: 1 });
      return map(response, () => {});
    },
  };
  const generated = await generateForkReleaseNotes({
    github,
    repository: REPOSITORY,
    ref: "source",
    previousRef: "previous",
  });
  // The Dec 13 run emitted this exact shape, which the verifier rejected.
  assert.match(
    generated,
    /^## New\n\n- Group the nightly changelog by change type, one line per merged PR/m,
  );
  assert.doesNotMatch(generated, /^- \*\*/m);
  writeFileSync(join(dir, "release-notes.md"), generated);
  const files = await prepareCandidate(dir, {
    source: failingSource,
    version,
    ...run,
    previousTag: "v0.1.10-nightly.20261113.391",
    previousRef: failingBaseline,
  });
  assert.equal(files.length, 8);
});

test("rejects tampered assets, misplaced source links, and unsafe or ambiguous updater manifests", async (t) => {
  for (const alter of [
    ({ dir, entries }) => writeFileSync(join(dir, entries[0].name), "tampered"),
    ({ dir }) =>
      writeFileSync(join(dir, "release-notes.md"), notes.replace(source, "b".repeat(40))),
    ({ manifest }) => manifest.replace(`version: ${version}`, "version: 0.0.1"),
    ({ manifest, entries }) => manifest.replace(entries[0].name, "../outside.dmg"),
    ({ manifest, entries }) =>
      manifest.replace(`path: ${entries[1].name}`, `path: ${entries[0].name}`),
    ({ manifest }) => `${manifest}path: unknown.zip\n`,
  ]) {
    const item = fixture(t);
    const changed = alter(item);
    if (typeof changed === "string") writeFileSync(join(item.dir, "nightly-mac.yml"), changed);
    await assert.rejects(prepareCandidate(item.dir, build));
  }
});

test("revalidates checksums and the exact candidate inventory without rewriting either", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const checksumPath = join(dir, "SHA256SUMS.txt");
  writeFileSync(checksumPath, "altered\n");
  await assert.rejects(checkCandidate(dir, run), /checksum list/);
  assert.equal(readFileSync(checksumPath, "utf8"), "altered\n");
  await prepareCandidate(dir, build);
  writeFileSync(join(dir, "extra.exe"), "extra");
  await assert.rejects(checkCandidate(dir, run), /attested inventory/);
});

test("a build without the Linux archive promotes and never lists one, but losing it later is rejected", async (t) => {
  const { dir } = fixture(t);
  rmSync(join(dir, linuxArchive));
  const files = await prepareCandidate(dir, build);
  assert.equal(files.length, 6);
  assert.equal(files.includes("SHA256SUMS"), false);
  assert.doesNotMatch(readFileSync(join(dir, "SHA256SUMS.txt"), "utf8"), /linux/);
  await checkCandidate(dir, run);

  const complete = fixture(t).dir;
  await prepareCandidate(complete, build);
  rmSync(join(complete, linuxArchive));
  await assert.rejects(checkCandidate(complete, run), /checksum list/);
});

test("uses only the successful trusted attempt's single, unexpired, soaked artifact", async () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const workflowRun = {
    id: 10,
    path: WORKFLOW,
    head_branch: "main",
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
    status: "completed",
    conclusion: "success",
    event: "workflow_run",
    run_attempt: 2,
  };
  const artifact = {
    id: 42,
    name: "fork-desktop-mac-arm64-2",
    digest: `sha256:${"a".repeat(64)}`,
    created_at: "2026-11-14T06:00:00Z",
    expires_at: "2026-11-28T06:00:00Z",
    expired: false,
  };
  const github = {
    rest: {
      actions: {
        getWorkflowRun: async () => ({ data: workflowRun }),
        listWorkflowRunArtifacts: async ({ run_id }) => {
          assert.equal(run_id, workflowRun.id);
          return [artifact];
        },
      },
    },
    paginate: (method, params) => method(params),
  };
  const input = { github, context, runId: "10", now };
  assert.deepEqual(await getCandidateRun(input), { artifactId: 42, attempt: "2" });
  await assert.rejects(getCandidateRun({ ...input, now: now - 1 }), /soak ends/);
  assert.deepEqual(await getCandidateRun({ ...input, now: now - 1, skipSoak: true }), {
    artifactId: 42,
    attempt: "2",
  });
  artifact.expired = true;
  await assert.rejects(getCandidateRun(input), /expired/);
  artifact.expired = false;
  workflowRun.conclusion = "failure";
  await assert.rejects(getCandidateRun(input), /successful fork nightly/);
});

function schedulerFixture() {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const makeTag = (sequence) => `v0.1.10-nightly.20261114.${sequence}`;
  const latest = makeTag(391);
  const releases = [{ tag_name: latest, draft: false, published_at: "2026-11-14T00:00:00Z" }];
  const runs = [];
  const artifacts = new Map();
  const lookups = [];
  const github = {
    rest: {
      actions: {
        listWorkflowRuns: async (query) => {
          assert.equal(query.workflow_id, basename(WORKFLOW));
          assert.deepEqual(
            [query.branch, query.event, query.status],
            ["main", "workflow_run", "success"],
          );
          return runs.slice();
        },
        listWorkflowRunArtifacts: async ({ run_id }) => {
          lookups.push(run_id);
          return artifacts.get(run_id);
        },
      },
      repos: { listReleases: async () => releases },
    },
    paginate: (method, params) => method(params),
  };
  const add = (id, { baseline = latest, sha = source, artifact = {}, workflow = {} } = {}) => {
    const candidateTag = makeTag(id);
    runs.push({
      id,
      run_number: id,
      head_sha: sha,
      run_attempt: 2,
      path: WORKFLOW,
      head_branch: "main",
      repository: { full_name: REPOSITORY },
      head_repository: { full_name: REPOSITORY },
      status: "completed",
      conclusion: "success",
      event: "workflow_run",
      updated_at: "2026-11-14T06:00:00Z",
      ...workflow,
    });
    artifacts.set(id, [
      {
        id: id + 1000,
        name: `fork-desktop-mac-arm64-2_${candidateTag}_${baseline ?? "first"}_${sha}`,
        digest: `sha256:${"a".repeat(64)}`,
        expired: false,
        created_at: "2026-11-14T06:00:00Z",
        expires_at: "2026-11-28T06:00:00Z",
        ...artifact,
      },
    ]);
    return candidateTag;
  };
  return {
    input: { github, context: scheduleContext, now },
    add,
    latest,
    releases,
    artifacts,
    lookups,
  };
}

test("scheduled promotion chooses the newest eligible CI candidate and skips competing baselines", async () => {
  const { input, add, releases, latest, lookups } = schedulerFixture();
  add(392);
  const eligible = add(393);
  add(394, { baseline: null });
  add(395, { artifact: { created_at: "2026-11-14T06:00:01Z" } });
  add(396, { artifact: { expired: true } });
  add(397, { workflow: { event: "workflow_dispatch" } });
  add(398, { workflow: { conclusion: "failure" } });
  add(399, { workflow: { head_repository: { full_name: "untrusted/repo" } } });
  const retiredSource = "b".repeat(40);
  const retired = add(400, { sha: retiredSource });
  add(401, { sha: retiredSource });
  releases.push({
    tag_name: retired,
    target_commitish: retiredSource,
    draft: true,
    body: "<!-- fork-nightly-withdrawn -->",
  });
  add(402, { artifact: { name: "fork-desktop-mac-arm64-1" } });
  assert.deepEqual(await selectScheduledCandidate(input), {
    artifactId: 1393,
    attempt: "2",
    runId: "393",
    routing: { tag: eligible, previousTag: latest, source },
  });
  assert.deepEqual(lookups, [402, 401, 400, 396, 395, 394, 393]);
});

test("the scheduler resumes an eligible draft and skips published tags and stale drafts", async () => {
  const { input, add, releases } = schedulerFixture();
  const resumable = add(392);
  releases.push({ tag_name: resumable, target_commitish: source, draft: true, prerelease: true });
  assert.equal((await selectScheduledCandidate(input)).routing.tag, resumable);
  releases.at(-1).draft = false;
  releases.at(-1).published_at = "2026-11-14T11:00:00Z";
  assert.equal(await selectScheduledCandidate(input), undefined);
  const stale = add(393, { workflow: { updated_at: "2026-11-14T11:30:00Z" } });
  releases.push({ tag_name: stale, target_commitish: source, draft: true, prerelease: true });
  assert.equal(await selectScheduledCandidate(input), undefined);
  const next = add(394, { baseline: resumable, workflow: { updated_at: "2026-11-14T11:30:00Z" } });
  assert.equal((await selectScheduledCandidate(input)).routing.tag, next);
  releases.push({
    tag_name: next,
    target_commitish: "c".repeat(40),
    draft: true,
    prerelease: true,
  });
  assert.equal(await selectScheduledCandidate(input), undefined);
  await assert.rejects(selectScheduledCandidate({ ...input, context }), /authorized event/);
  await assert.rejects(rollbackNightly({ context: scheduleContext }), /authorized event/);
});

test("scheduled promotion fails closed on ambiguous artifact metadata and API failure", async () => {
  const { input, add, artifacts } = schedulerFixture();
  add(392);
  const [artifact] = artifacts.get(392);
  artifacts.get(392).push({ ...artifact, id: artifact.id + 1 });
  await assert.rejects(selectScheduledCandidate(input), /Multiple candidate artifacts/);
  input.github.rest.actions.listWorkflowRunArtifacts = async () => {
    throw new Error("GitHub unavailable");
  };
  await assert.rejects(selectScheduledCandidate(input), /GitHub unavailable/);
});

test("the scheduler can promote the first release after exactly six hours", async () => {
  const { input, add, releases } = schedulerFixture();
  releases.length = 0;
  const first = add(392, { baseline: null });
  assert.equal(await selectScheduledCandidate({ ...input, now: input.now - 1 }), undefined);
  assert.equal((await selectScheduledCandidate(input)).routing.tag, first);
});

function fakeReleases(expected) {
  const releases = [];
  const refs = new Map();
  const writes = [];
  const repos = {
    listReleases: () => {},
    getBranch: async () => ({ data: { protected: true, commit: { sha: source } } }),
    getCommit: async ({ ref }) => ({
      data: { sha: ref, commit: { verification: { verified: true } } },
    }),
    compareCommitsWithBasehead: async () => ({ data: { status: "identical" } }),
    createRelease: async (fields) => {
      writes.push("create");
      const data = { id: releases.length + 1, assets: [], ...fields };
      releases.push(data);
      return { data };
    },
    getRelease: async ({ release_id }) => ({ data: releases.find(({ id }) => id === release_id) }),
    deleteReleaseAsset: async ({ asset_id }) => {
      writes.push("clear interrupted asset");
      const release = releases.find(({ assets }) => assets.some(({ id }) => id === asset_id));
      release.assets = release.assets.filter(({ id }) => id !== asset_id);
    },
    updateRelease: async ({ release_id, ...fields }) => {
      const { data } = await repos.getRelease({ release_id });
      writes.push(
        fields.draft === undefined ? "record verification" : fields.draft ? "withdraw" : "publish",
      );
      Object.assign(data, fields);
      if (fields.draft === false) {
        data.published_at = "2026-11-14T12:00:00Z";
        refs.set(data.tag_name, data.target_commitish);
      }
      return { data };
    },
  };
  const git = {
    getRef: async ({ ref }) => {
      const sha = refs.get(ref.slice("tags/".length));
      if (!sha) throw Object.assign(new Error("Missing ref"), { status: 404 });
      return { data: { object: { type: "commit", sha } } };
    },
    deleteRef: async ({ ref }) => {
      writes.push("delete tag");
      if (!refs.delete(ref.slice("tags/".length))) {
        throw Object.assign(new Error("Missing ref"), { status: 422 });
      }
    },
  };
  const actions = { listWorkflowRuns: async () => [] };
  return {
    github: {
      rest: { repos, git, actions },
      paginate: (method, params) => (method === repos.listReleases ? releases : method(params)),
    },
    releases,
    refs,
    writes,
    attach: (release, names) => {
      for (const name of names) {
        release.assets.push({
          name,
          state: "uploaded",
          size: expected[name].size,
          digest: `sha256:${expected[name].sha256}`,
        });
      }
    },
  };
}

test("resumes a partial draft, preserves verified bytes, and retries verification after publishing", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  const names = Object.keys(assets);
  const input = { ...fake, context, directory: dir, ...run, verify: async () => {} };
  await assert.rejects(
    promoteCandidate({
      ...input,
      upload: async () => {
        const [draft] = fake.releases;
        fake.attach(draft, [names[0]]);
        draft.assets.push({ name: names[1], id: 23, state: "starter", size: 0 });
        throw new Error("Upload interrupted");
      },
    }),
    /interrupted/,
  );
  assert.deepEqual(fake.writes, ["create"]);
  await assert.rejects(
    promoteCandidate({
      ...input,
      upload: async (uploadTag, paths) => {
        assert.equal(uploadTag, tag);
        assert.deepEqual(
          paths.map((path) => basename(path)),
          names.slice(1),
        );
        fake.attach(fake.releases[0], names.slice(1));
      },
      verify: async () => {
        throw new Error("Atom still cached");
      },
    }),
    /Atom still cached/,
  );
  assert.deepEqual(fake.writes, ["create", "clear interrupted asset", "publish"]);
  assert.equal(await promoteCandidate(input), tag);
  assert.deepEqual(fake.writes, [
    "create",
    "clear interrupted asset",
    "publish",
    "record verification",
  ]);
});

test("rejects mismatched uploaded assets and a changed release notes baseline before publishing", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  const input = { ...fake, context, directory: dir, ...run };
  await assert.rejects(
    promoteCandidate({
      ...input,
      upload: async () => {
        fake.releases[0].assets.push({
          name: "source.json",
          state: "uploaded",
          size: 0,
          digest: "",
        });
      },
    }),
    /does not match/,
  );
  await assert.rejects(promoteCandidate(input), /does not match/);
  fake.releases.push({
    id: 2,
    tag_name: "v0.1.10-nightly.20261114.391",
    published_at: "2026-11-14T09:00:00Z",
    draft: false,
  });
  await assert.rejects(promoteCandidate(input), /notes baseline changed/);
  assert.deepEqual(fake.writes, ["create"]);
});

test("rolls back only the current nightly with a working fallback and refuses to republish it", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  await promoteCandidate({
    ...fake,
    context,
    directory: dir,
    ...run,
    verify: async () => {},
    upload: async (_tag, paths) =>
      fake.attach(
        fake.releases[0],
        paths.map((path) => basename(path)),
      ),
  });
  const previous = "v0.1.10-nightly.20261114.391";
  const input = { ...fake, context, tag, preflight: async () => {}, verify: async () => {} };
  await assert.rejects(rollbackNightly(input), /earlier published/);
  fake.releases.push({
    id: 2,
    tag_name: previous,
    published_at: "2026-11-14T09:00:00Z",
    draft: false,
  });
  await assert.rejects(
    rollbackNightly({
      ...input,
      preflight: async () => {
        throw new Error("Broken fallback");
      },
    }),
    /Broken fallback/,
  );
  assert.deepEqual(fake.writes, ["create", "publish", "record verification"]);
  await assert.rejects(rollbackNightly({ ...input, tag: previous }), /current nightly/);
  await assert.rejects(
    rollbackNightly({
      ...input,
      verify: async () => {
        throw new Error("Atom lag");
      },
    }),
    /Atom lag/,
  );
  assert.equal(fake.refs.has(tag), false);
  assert.equal(fake.releases[0].draft, true);
  assert.equal(await rollbackNightly(input), previous);
  await assert.rejects(promoteCandidate({ ...fake, context, directory: dir, ...run }), /withdrawn/);
});

test("scheduled publication uses the same artifact and draft path as a manual promotion", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  const input = {
    ...fake,
    context: scheduleContext,
    directory: dir,
    ...run,
    verify: async () => {},
    upload: async (_tag, paths) =>
      fake.attach(
        fake.releases[0],
        paths.map((path) => basename(path)),
      ),
  };
  const routing = { source, tag, previousTag: null };
  await assert.rejects(promoteCandidate(input), /attested provenance/);
  await assert.rejects(
    promoteCandidate({ ...input, routing: { ...routing, source: "b".repeat(40) } }),
    /attested provenance/,
  );
  assert.deepEqual(fake.writes, []);
  assert.equal(await promoteCandidate({ ...input, routing }), tag);
  assert.equal(await promoteCandidate({ ...input, routing }), tag);
  assert.deepEqual(fake.writes, ["create", "publish", "record verification"]);
});

test("a later schedule records successful feed verification without re-uploading or publishing again", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  const routing = { source, tag, previousTag: null };
  let uploads = 0;
  await assert.rejects(
    promoteCandidate({
      ...fake,
      context: scheduleContext,
      directory: dir,
      ...run,
      routing,
      upload: async (_tag, paths) => {
        uploads++;
        fake.attach(
          fake.releases[0],
          paths.map((path) => basename(path)),
        );
      },
      verify: async () => {
        throw new Error("Atom still cached");
      },
    }),
    /Atom still cached/,
  );
  const release = fake.releases[0];
  assert.equal(release.draft, false);
  assert.match(release.body, /<!-- fork-nightly-feed pending /);
  assert.deepEqual(fake.writes, ["create", "publish"]);
  const input = { ...fake, context: scheduleContext, now: Date.parse("2026-12-20T00:00:00Z") };
  const { recovery } = await selectScheduledCandidate(input);
  assert.equal(recovery.releaseId, release.id);
  const uploaded = structuredClone(release.assets);
  let checks = 0;
  assert.equal(
    await resumePublishedRelease({
      ...input,
      recovery,
      verify: async (request) => {
        checks++;
        assert.equal(request.tag, tag);
        assert.deepEqual(request.assets, uploaded);
      },
    }),
    tag,
  );
  assert.equal(uploads, 1);
  assert.equal(checks, 1);
  assert.deepEqual(fake.writes, ["create", "publish", "record verification"]);
  assert.deepEqual(release.assets, uploaded);
  assert.ok(release.body.startsWith(notes));
  assert.match(release.body, /<!-- fork-nightly-feed verified /);
  assert.equal(await selectScheduledCandidate(input), undefined);
});

test("scheduled recovery skips a moved tag, modified assets, and withdrawn sources", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  await assert.rejects(
    promoteCandidate({
      ...fake,
      context,
      directory: dir,
      ...run,
      upload: async (_tag, paths) =>
        fake.attach(
          fake.releases[0],
          paths.map((path) => basename(path)),
        ),
      verify: async () => {
        throw new Error("Atom still cached");
      },
    }),
    /still cached/,
  );
  const input = { ...fake, context: scheduleContext };
  const { recovery } = await selectScheduledCandidate(input);
  const release = fake.releases[0];
  fake.refs.set(tag, "b".repeat(40));
  assert.equal(await selectScheduledCandidate(input), undefined);
  await assert.rejects(resumePublishedRelease({ ...input, recovery }), /no longer matches/);
  fake.refs.set(tag, source);
  const [asset] = release.assets;
  const originalDigest = asset.digest;
  asset.digest = `sha256:${"c".repeat(64)}`;
  assert.equal(await selectScheduledCandidate(input), undefined);
  asset.digest = originalDigest;
  const withdrawn = {
    tag_name: "v0.1.10-nightly.20261114.394",
    target_commitish: source,
    draft: true,
    body: "<!-- fork-nightly-withdrawn -->",
  };
  fake.releases.push(withdrawn);
  assert.equal(await selectScheduledCandidate(input), undefined);
  fake.releases.pop();
  release.draft = true;
  release.body = `<!-- fork-nightly-withdrawn -->\n\n${release.body}`;
  assert.equal(await selectScheduledCandidate(input), undefined);
  assert.deepEqual(fake.writes, ["create", "publish"]);
});

test("the scheduler can recover a publish from before feed records were introduced", async (t) => {
  const { dir } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const fake = fakeReleases(assets);
  await assert.rejects(
    promoteCandidate({
      ...fake,
      context,
      directory: dir,
      ...run,
      upload: async (_tag, paths) =>
        fake.attach(
          fake.releases[0],
          paths.map((path) => basename(path)),
        ),
      verify: async () => {
        throw new Error("Atom still cached");
      },
    }),
    /still cached/,
  );
  fake.releases[0].body = notes;
  fake.github.rest.actions.listWorkflowRuns = async () => [
    {
      id: Number(run.runId),
      run_number: 392,
      run_attempt: Number(run.runAttempt),
      path: WORKFLOW,
      head_branch: "main",
      repository: { full_name: REPOSITORY },
      head_repository: { full_name: REPOSITORY },
      status: "completed",
      conclusion: "success",
      event: "workflow_run",
      updated_at: "2026-11-14T06:00:00Z",
    },
  ];
  fake.github.rest.actions.listWorkflowRunArtifacts = async () => [
    {
      id: 1392,
      name: `fork-desktop-mac-arm64-2_${tag}_first_${source}`,
      digest: `sha256:${"a".repeat(64)}`,
      expired: false,
      created_at: "2026-11-14T06:00:00Z",
      expires_at: "2026-11-28T06:00:00Z",
    },
  ];
  const input = { ...fake, context: scheduleContext, now: Date.parse("2026-11-14T12:00:00Z") };
  const candidate = await selectScheduledCandidate(input);
  assert.deepEqual(candidate.routing, { source, tag, previousTag: null });
  assert.equal(
    await promoteCandidate({
      ...input,
      directory: dir,
      runId: candidate.runId,
      runAttempt: candidate.attempt,
      routing: candidate.routing,
      verify: async () => {},
    }),
    tag,
  );
  assert.equal(await selectScheduledCandidate(input), undefined);
  assert.deepEqual(fake.writes, ["create", "publish", "record verification"]);
});

test("checks public Atom, manifest bytes and download ranges after propagation", async (t) => {
  const { dir, manifest, entries } = fixture(t);
  await prepareCandidate(dir, build);
  const { assets } = await checkCandidate(dir, run);
  const apiAssets = Object.entries(assets).map(([name, asset]) => ({
    name,
    size: asset.size,
    digest: `sha256:${asset.sha256}`,
  }));
  const oldTag = "v0.1.10-nightly.20261114.391";
  let atomReads = 0;
  let breakDownload = "";
  let pointerTag;
  const input = {
    tag,
    assets: apiAssets,
    attempts: 2,
    sleep: async () => {},
    fetch: async (url, options) => {
      if (url.endsWith(".atom")) {
        const seen = atomReads++ === 0 ? oldTag : tag;
        return new Response(
          `<feed><link href="https://github.com/${REPOSITORY}/releases/tag/${seen}"/></feed>`,
        );
      }
      if (url.endsWith("nightly.json"))
        return pointerTag
          ? Response.json({ tag_name: pointerTag })
          : new Response(null, { status: 404 });
      if (url.endsWith("nightly-mac.yml")) return new Response(manifest);
      assert.equal(options.headers.Range, "bytes=0-0");
      const entry = apiAssets.find(({ name }) => url.endsWith(`/${name}`));
      return new Response(null, {
        status: 206,
        headers: {
          "content-range": `bytes 0-0/${entry.size + Number(entry.name === breakDownload)}`,
        },
      });
    },
  };
  await verifyPublicFeed(input);
  assert.equal(atomReads, 2);
  for (const name of [entries[0].name, linuxArchive]) {
    breakDownload = name;
    await assert.rejects(verifyPublicFeed(input), /expected size/);
  }
  pointerTag = "v0.1.10-nightly.20261114.393";
  await assert.rejects(verifyPublicFeed(input), /pointer overrides/);
});
