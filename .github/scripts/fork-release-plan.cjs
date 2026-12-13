const { REPOSITORY } = require("./verify-fork-artifacts.cjs");
const SHA = /^[a-f0-9]{40}$/;
const UNSHIPPED = /^(?:\.github|docs)\/|\.md$/;
// The compare API lists at most 300 files, so a full page may hide shipped changes.
const MAX_COMPARE_FILES = 300;
const NIGHTLY = /^v?(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;

function parseNightly(value) {
  const match = NIGHTLY.exec(value);
  return match ? match.slice(1).map(BigInt) : undefined;
}

function compareVersion(left, right) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

// The retired alexander-cato/t3code fork published up to this tag; versions continue above it.
const RETIRED_FORK_LAST_RELEASE = { tag_name: "v0.1.10-nightly.20261112.391" };

function nextVersion(packageVersion, releases, now = new Date(), runNumber) {
  if (!/^\d+\.\d+\.\d+$/.test(packageVersion))
    throw new Error("Expected a stable package version.");
  let core = packageVersion.split(".").map(BigInt);
  core[2] += 1n;
  const nightlies = releases.map((release) => parseNightly(release.tag_name)).filter(Boolean);
  for (const release of releases) {
    const stable = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(release.tag_name);
    if (stable) {
      const publishedCore = stable.slice(1).map(BigInt);
      if (compareVersion(publishedCore, core) >= 0) {
        core = publishedCore;
        core[2] += 1n;
      }
    }
  }
  for (const version of nightlies) {
    if (compareVersion(version.slice(0, 3), core) > 0) core = version.slice(0, 3);
  }
  let date = BigInt(now.toISOString().slice(0, 10).replaceAll("-", ""));
  const sameCore = nightlies.filter((version) => compareVersion(version.slice(0, 3), core) === 0);
  for (const version of sameCore) if (version[3] > date) date = version[3];
  let nextSequence = 1n;
  for (const [, , , releaseDate, sequence] of sameCore) {
    if (releaseDate === date && sequence >= nextSequence) nextSequence = sequence + 1n;
  }
  if (runNumber !== undefined) {
    if (!/^[1-9]\d*$/.test(runNumber)) throw new Error("Invalid build run number.");
    // Unpublished candidates have no release tag, so reserve a run-specific sequence.
    // Keep the prefix above every version this workflow used before candidates existed.
    const candidateSequence = 100_000n + BigInt(runNumber);
    if (candidateSequence < nextSequence) {
      throw new Error("This build run is older than an existing candidate release.");
    }
    nextSequence = candidateSequence;
  }
  return `${core.join(".")}-nightly.${date}.${nextSequence}`;
}

function publishedNightlies(releases) {
  return releases
    .filter((release) => !release.draft && release.published_at && parseNightly(release.tag_name))
    .sort((a, b) => compareVersion(parseNightly(b.tag_name), parseNightly(a.tag_name)));
}

async function latestPushCI({ github, repository, ref, runId }) {
  if (!SHA.test(ref)) throw new Error("Invalid CI source SHA.");
  const { data } = await github.rest.actions.listWorkflowRuns({
    ...repository,
    workflow_id: "ci.yml",
    head_sha: ref,
    branch: "main",
    event: "push",
    per_page: 100,
  });
  const latest = data.workflow_runs.sort((a, b) => b.id - a.id)[0];
  if (
    !latest ||
    !Number.isSafeInteger(latest.id) ||
    latest.id <= 0 ||
    !Number.isSafeInteger(latest.run_attempt) ||
    latest.run_attempt <= 0 ||
    (runId !== undefined && latest.id !== runId) ||
    latest.head_sha !== ref ||
    latest.head_branch !== "main" ||
    latest.event !== "push" ||
    latest.path !== ".github/workflows/ci.yml" ||
    latest.repository?.full_name !== REPOSITORY ||
    latest.head_repository?.full_name !== REPOSITORY
  ) {
    throw new Error("Missing or mismatched latest CI push for the pinned main commit.");
  }
  if (latest.status === "completed" && latest.conclusion === "success") return latest;
  if (
    ["requested", "queued", "waiting", "pending", "in_progress"].includes(latest.status) &&
    latest.conclusion === null
  )
    return latest;
  throw new Error(
    `The latest CI push run ${latest.id} attempt ${latest.run_attempt} did not pass: ${latest.conclusion ?? latest.status}`,
  );
}

async function requireSuccessfulCI({ github, context, ref, wait }) {
  const run = context.payload.workflow_run;
  if (run && (run.head_sha !== ref || !Number.isSafeInteger(run.id))) {
    throw new Error("CI trigger does not match the candidate.");
  }
  for (let remaining = 30; ; remaining--) {
    const ci = await latestPushCI({ github, repository: context.repo, ref, runId: run?.id });
    if (ci.status === "completed") return ci;
    if (!wait || !remaining) {
      throw new Error(
        `CI run ${ci.id} attempt ${ci.run_attempt} did not pass: ${ci.conclusion ?? ci.status}`,
      );
    }
    await wait(20_000);
  }
}

async function resolveRelease({ github, context, force = false, now = new Date(), runNumber }) {
  const repository = context.repo;
  if (
    `${repository.owner}/${repository.repo}` !== REPOSITORY ||
    context.ref !== "refs/heads/main"
  ) {
    throw new Error("Fork releases only run from the successor's protected main branch.");
  }
  const run = context.eventName === "workflow_run" ? context.payload.workflow_run : undefined;
  if (
    context.eventName !== "workflow_dispatch" &&
    !(
      context.eventName === "workflow_run" &&
      run?.event === "push" &&
      run?.head_branch === "main" &&
      (context.payload.action === "requested" ||
        (context.payload.action === "completed" &&
          Number.isSafeInteger(run.run_attempt) &&
          run.run_attempt > 0 &&
          run.conclusion === "success")) &&
      Number.isSafeInteger(run.id) &&
      run.id > 0 &&
      run.head_sha === context.sha &&
      run?.head_repository?.full_name === REPOSITORY
    )
  ) {
    throw new Error("Expected a manual main dispatch or a requested or successful main CI push.");
  }
  const ref = run?.head_sha ?? context.sha;
  if (!SHA.test(ref)) throw new Error("Invalid release source SHA.");
  const { data: main } = await github.rest.repos.getBranch({ ...repository, branch: "main" });
  if (!main.protected) throw new Error("main must remain protected before releasing.");
  if (main.commit.sha !== ref)
    return { build: false, reason: "A newer main commit supersedes this run." };
  const { data: source } = await github.rest.repos.getCommit({ ...repository, ref });
  if (source.sha !== ref || source.commit?.verification?.verified !== true) {
    throw new Error("The pinned source must be a GitHub-verified commit on protected main.");
  }
  const ci = await latestPushCI({ github, repository, ref, runId: run?.id });
  if (
    run &&
    context.payload.action === "completed" &&
    (ci.run_attempt !== run.run_attempt || ci.status !== "completed")
  ) {
    return {
      build: false,
      reason: "This completion does not match the latest finished CI attempt.",
    };
  }
  if (!run && ci.status !== "completed") {
    throw new Error("The latest CI push run for this exact main SHA must succeed before release.");
  }
  const current = await github.paginate(github.rest.repos.listReleases, {
    ...repository,
    per_page: 100,
  });
  const previous = publishedNightlies(current)[0];
  let previousRef;
  if (previous) {
    const { data: previousSource } = await github.rest.repos.getCommit({
      ...repository,
      ref: previous.tag_name,
    });
    previousRef = previousSource.sha;
    if (!SHA.test(previousRef)) throw new Error("Invalid previous release source SHA.");
    if (previousRef === ref && !force)
      return { build: false, reason: "This source already has a release." };
    const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
      ...repository,
      basehead: `${previousRef}...${ref}`,
    });
    if (!["ahead", "identical"].includes(comparison.status))
      throw new Error(
        "Refusing to release source older than or divergent from the previous release.",
      );
    const files = comparison.files;
    if (
      !force &&
      Array.isArray(files) &&
      files.length < MAX_COMPARE_FILES &&
      files.every(
        (file) =>
          UNSHIPPED.test(file.filename) &&
          (!file.previous_filename || UNSHIPPED.test(file.previous_filename)),
      )
    )
      return {
        build: false,
        reason: "Only CI, docs, or notes changed since the previous release.",
      };
  }
  const { data: manifest } = await github.rest.repos.getContent({
    ...repository,
    path: "apps/desktop/package.json",
    ref,
  });
  if (manifest.type !== "file" || manifest.encoding !== "base64")
    throw new Error("Invalid desktop package manifest.");
  const version = nextVersion(
    JSON.parse(Buffer.from(manifest.content, "base64").toString("utf8")).version,
    [...current, RETIRED_FORK_LAST_RELEASE],
    now,
    runNumber,
  );
  return {
    build: true,
    ref,
    previousRef,
    version,
    tag: `v${version}`,
    ...(previous && { previousTag: previous.tag_name }),
  };
}

module.exports = {
  nextVersion,
  parseNightly,
  compareVersion,
  publishedNightlies,
  resolveRelease,
  requireSuccessfulCI,
};
