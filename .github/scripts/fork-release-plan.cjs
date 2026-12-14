const { REPOSITORY } = require("./verify-fork-artifacts.cjs");
const {
  isTrustedRun,
  isCandidateRun,
  isWithdrawn,
  listAutomaticRuns,
  readCandidateArtifact,
} = require("./fork-release-candidates.cjs");
const SHA = /^[a-f0-9]{40}$/;
// Unknown inputs, including build scripts and dependency files, must still build.
const UNSHIPPED = [
  /^(?:\.github|\.agents|\.repos|docs|evals)\//,
  /\.md$/,
  /(?:^|\/)(?:tests?|__tests__|__snapshots__)\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /^scripts\/(?:check-changed(?:-command)?|test-cached|knip-check|i18n-check|prove-scenario|dev-runner|setup-worktree)\.ts$/,
  /^scripts\/(?:metrics|scenarios)\//,
];

function onlyUnshipped(files) {
  const ignored = (path) => UNSHIPPED.some((pattern) => pattern.test(path));
  // The compare API lists at most 300 files, so a full page may hide shipped changes.
  return (
    Array.isArray(files) &&
    files.length < 300 &&
    files.every(
      ({ filename, previous_filename }) =>
        ignored(filename) && (!previous_filename || ignored(previous_filename)),
    )
  );
}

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

async function readPushCI({ github, repository, ref, runId }) {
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
    return undefined;
  }
  return latest;
}

async function latestPushCI(options) {
  const latest = await readPushCI(options);
  if (!latest) {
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

function matchesReleaseBaseline(routing, latest, matches) {
  return (
    routing.previousTag === (latest?.tag_name ?? null) &&
    matches.length <= 1 &&
    matches.every(
      (release) =>
        release.draft &&
        release.prerelease &&
        !isWithdrawn(release) &&
        release.target_commitish === routing.source,
    ) &&
    (!latest || compareVersion(parseNightly(routing.tag), parseNightly(latest.tag_name)) > 0)
  );
}

async function automaticDecision({
  github,
  repository,
  ref,
  releases,
  previous,
  previousRef,
  now,
  runNumber,
}) {
  const runs = await listAutomaticRuns({ github, repository, now, includeActive: true });
  for (const run of runs.sort((a, b) => b.run_number - a.run_number)) {
    if (!isTrustedRun(run, ["workflow_run"]) || !SHA.test(run.head_sha)) continue;
    // Waiting only on lower run numbers prevents cycles. Same-SHA runs already share a lock.
    if (
      ["in_progress", "queued", "waiting"].includes(run.status) &&
      run.run_number < Number(runNumber) &&
      run.head_sha !== ref
    ) {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({
        ...repository,
        basehead: `${run.head_sha}...${ref}`,
      });
      if (data.status === "ahead" && onlyUnshipped(data.files)) return { waitFor: run.id };
    }
    if (
      !isCandidateRun(run, ["workflow_run"]) ||
      (previous && Date.parse(run.updated_at) <= Date.parse(previous.published_at))
    )
      continue;
    const { routing } = await readCandidateArtifact({
      github,
      repository,
      run,
      now,
      allowLegacy: false,
    });
    // An early build against an older tag cannot reach the public feed after another promotion.
    if (
      !routing ||
      routing.source !== run.head_sha ||
      releases.some(
        (release) => isWithdrawn(release) && release.target_commitish === routing.source,
      ) ||
      !matchesReleaseBaseline(
        routing,
        previous,
        releases.filter((release) => release.tag_name === routing.tag),
      )
    )
      continue;
    if (routing.source === ref)
      return { build: false, reason: "This commit already has a successful automatic candidate." };
    if (previousRef) {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({
        ...repository,
        basehead: `${previousRef}...${routing.source}`,
        per_page: 1,
      });
      if (data.status !== "ahead") continue;
    }
    const { data } = await github.rest.repos.compareCommitsWithBasehead({
      ...repository,
      basehead: `${routing.source}...${ref}`,
    });
    if (data.status !== "ahead") continue;
    if (!onlyUnshipped(data.files)) return undefined;
    // Promotion rechecks CI after soak. A later failed rerun leaves this source unpublished.
    const ci = await readPushCI({ github, repository, ref: routing.source });
    if (ci?.status !== "completed" || ci.conclusion !== "success") continue;
    return { build: false, reason: `No shipped changes since candidate ${routing.tag}.` };
  }
}

async function resolveRelease(options) {
  const { github, context, force = false, now = new Date(), runNumber, wait } = options;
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
    if (!force && onlyUnshipped(comparison.files)) {
      return { build: false, reason: "No shipped changes since the previous release." };
    }
  }
  if (run && !force) {
    const decision = await automaticDecision({
      github,
      repository,
      ref,
      releases: current,
      previous,
      previousRef,
      now: now.getTime(),
      runNumber: wait ? runNumber : undefined,
    });
    if (decision?.waitFor) {
      console.log(
        `Only internal changes since active nightly run ${decision.waitFor}. Waiting for its result.`,
      );
      for (let remaining = 40; remaining > 0; remaining--) {
        await wait(30_000);
        const { data } = await github.rest.actions.getWorkflowRun({
          ...repository,
          run_id: decision.waitFor,
        });
        if (data.status === "completed") break;
      }
      // Main, CI and the public baseline can all move while a previous Mac build finishes.
      return resolveRelease({ ...options, wait: undefined });
    }
    if (decision) return decision;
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
  matchesReleaseBaseline,
  resolveRelease,
  requireSuccessfulCI,
};
