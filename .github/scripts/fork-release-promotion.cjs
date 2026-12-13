const { createHash } = require("node:crypto");
const { join } = require("node:path");
const { compareVersion, parseNightly, publishedNightlies } = require("./fork-release-plan.cjs");
const {
  REPOSITORY,
  WORKFLOW,
  VERSION,
  readManifest,
  checkCandidate,
} = require("./verify-fork-artifacts.cjs");

const SOAK_MS = 6 * 60 * 60 * 1000;
const ARTIFACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const ROLLBACK_MARKER = "<!-- fork-nightly-withdrawn -->";
const FEED_RECORD =
  /\n\n<!-- fork-nightly-feed (pending|verified) ([a-f0-9]{40}) ([1-9]\d*) ([1-9]\d*) ([a-f0-9]{64}) -->\n$/;
const BASE = `https://github.com/${REPOSITORY}`;
const TAG = new RegExp(`^v${VERSION.source.slice(1)}`);
const CANDIDATE_NAME = /^fork-desktop-mac-arm64-([1-9]\d*)_(v[^_]+)_([^_]+)_([a-f0-9]{40})$/;

function assertRepository(context, eventNames = ["workflow_dispatch"]) {
  if (
    `${context.repo.owner}/${context.repo.repo}` !== REPOSITORY ||
    context.ref !== "refs/heads/main" ||
    !eventNames.includes(context.eventName)
  ) {
    throw new Error(
      "Fork release operations require an authorized event on the fork's protected main.",
    );
  }
}

function isCandidateRun(run, events) {
  return (
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    [WORKFLOW, `${WORKFLOW}@refs/heads/main`].includes(run.path) &&
    run.head_branch === "main" &&
    run.repository?.full_name === REPOSITORY &&
    run.head_repository?.full_name === REPOSITORY &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    events.includes(run.event) &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function readCandidateName(name, attempt) {
  const match = CANDIDATE_NAME.exec(name);
  if (!match || match[1] !== attempt) return undefined;
  const [, , tag, baseline, source] = match;
  if (!TAG.test(tag) || (baseline !== "first" && !TAG.test(baseline))) return undefined;
  return { tag, previousTag: baseline === "first" ? null : baseline, source };
}

async function readCandidateArtifact({ github, repository, run, now, allowLegacy }) {
  const attempt = String(run.run_attempt);
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    ...repository,
    run_id: run.id,
    per_page: 100,
  });
  const matching = artifacts.flatMap((artifact) => {
    const routing = readCandidateName(artifact.name, attempt);
    return routing || (allowLegacy && artifact.name === `fork-desktop-mac-arm64-${attempt}`)
      ? [{ artifact, routing }]
      : [];
  });
  if (matching.length === 0) return {};
  if (matching.length !== 1)
    throw new Error(`Multiple candidate artifacts for run ${run.id} attempt ${attempt}.`);
  const [{ artifact, routing }] = matching;
  if (artifact.expired || !(Date.parse(artifact.expires_at) > now)) return {};
  if (
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) ||
    !Number.isSafeInteger(artifact.id) ||
    artifact.id < 1 ||
    !Number.isFinite(Date.parse(artifact.created_at))
  ) {
    throw new Error(`Invalid candidate artifact metadata for run ${run.id}.`);
  }
  return {
    artifactId: artifact.id,
    attempt,
    routing,
    promoteAfter: Date.parse(artifact.created_at) + SOAK_MS,
  };
}

async function hasAutomaticCandidate({ github, context, ref, now = Date.now() }) {
  const repository = context.repo;
  const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
    ...repository,
    workflow_id: "fork-nightly-desktop.yml",
    head_sha: ref,
    branch: "main",
    event: "workflow_run",
    status: "success",
    per_page: 100,
  });
  for (const run of runs) {
    if (run.head_sha !== ref || !isCandidateRun(run, ["workflow_run"])) continue;
    const { routing } = await readCandidateArtifact({
      github,
      repository,
      run,
      now,
      allowLegacy: false,
    });
    if (routing?.source === ref) return true;
  }
  return false;
}

async function getCandidateRun({ github, context, runId, now = Date.now(), skipSoak = false }) {
  assertRepository(context);
  if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(Number(runId))) {
    throw new Error("Provide the candidate's Actions run ID.");
  }
  const { data: run } = await github.rest.actions.getWorkflowRun({
    ...context.repo,
    run_id: Number(runId),
  });
  if (String(run.id) !== runId || !isCandidateRun(run, ["workflow_dispatch", "workflow_run"])) {
    throw new Error("The candidate must come from a successful fork nightly workflow on main.");
  }
  const { promoteAfter, routing, ...candidate } = await readCandidateArtifact({
    github,
    repository: context.repo,
    run,
    now,
    allowLegacy: true,
  });
  if (!candidate.artifactId)
    throw new Error("The candidate's build artifact is missing or expired.");
  if (!skipSoak && now < promoteAfter) {
    throw new Error(`Candidate soak ends at ${new Date(promoteAfter).toISOString()}.`);
  }
  return routing ? { ...candidate, routing } : candidate;
}

const isWithdrawn = (release) => release.draft && release.body?.startsWith(ROLLBACK_MARKER);

function feedFingerprint(release, notes, { source, runId, runAttempt }) {
  const assets = release.assets
    .map(({ name, state, size, digest }) => [name, state, size, digest])
    .sort(([a], [b]) => a.localeCompare(b, "en"));
  return createHash("sha256")
    .update(
      JSON.stringify([
        REPOSITORY,
        release.id,
        release.tag_name,
        release.name,
        source,
        runId,
        runAttempt,
        notes,
        assets,
      ]),
    )
    .digest("hex");
}

function feedRecordBody(notes, { state, source, runId, runAttempt, fingerprint }) {
  return `${notes}\n\n<!-- fork-nightly-feed ${state} ${source} ${runId} ${runAttempt} ${fingerprint} -->\n`;
}

function readFeedRecord(release) {
  if (release.draft || !release.prerelease || !Array.isArray(release.assets)) return undefined;
  const match = FEED_RECORD.exec(release.body);
  if (!match) return undefined;
  const [, state, source, runId, runAttempt, fingerprint] = match;
  const notes = release.body.slice(0, match.index);
  const record = { state, source, runId, runAttempt, fingerprint };
  if (feedFingerprint(release, notes, record) !== fingerprint) return undefined;
  return { ...record, notes };
}

async function selectScheduledCandidate({ github, context, now = Date.now() }) {
  assertRepository(context, ["schedule"]);
  const repository = context.repo;
  const repos = github.rest.repos;
  const releases = await github.paginate(repos.listReleases, { ...repository, per_page: 100 });
  const latest = publishedNightlies(releases)[0];
  const existing = new Map();
  const withdrawnSources = new Set();
  for (const release of releases) {
    if (!existing.has(release.tag_name)) existing.set(release.tag_name, []);
    existing.get(release.tag_name).push(release);
    if (isWithdrawn(release)) withdrawnSources.add(release.target_commitish);
  }
  const record = latest && readFeedRecord(latest);
  // A published release already passed soak and artifact verification. Its
  // previous notes baseline is historical, and the original artifact can expire.
  if (
    record?.state === "pending" &&
    existing.get(latest.tag_name).length === 1 &&
    !withdrawnSources.has(record.source) &&
    (await readTag(github, repository, latest.tag_name)) === record.source
  ) {
    return { recovery: { releaseId: latest.id, fingerprint: record.fingerprint } };
  }

  const unrecorded =
    latest?.prerelease &&
    !FEED_RECORD.test(latest.body) &&
    Date.parse(latest.published_at) + ARTIFACT_RETENTION_MS > now &&
    latest.assets?.some(
      ({ name, state, digest }) =>
        name === "source.json" && state === "uploaded" && /^sha256:[a-f0-9]{64}$/.test(digest),
    );
  const actions = github.rest.actions;
  const oldest = new Date(now - ARTIFACT_RETENTION_MS).toISOString();
  const runs = await github.paginate(actions.listWorkflowRuns, {
    ...repository,
    workflow_id: "fork-nightly-desktop.yml",
    branch: "main",
    event: "workflow_run",
    status: "success",
    created: `>=${oldest}`,
    per_page: 100,
  });
  for (const run of runs.sort((a, b) => b.run_number - a.run_number)) {
    if (
      !isCandidateRun(run, ["workflow_run"]) ||
      (!unrecorded && latest && Date.parse(run.updated_at) <= Date.parse(latest.published_at))
    )
      continue;
    const { routing, promoteAfter, ...candidate } = await readCandidateArtifact({
      github,
      repository,
      run,
      now,
      allowLegacy: false,
    });
    if (!routing || now < promoteAfter || withdrawnSources.has(routing.source)) continue;
    const matches = existing.get(routing.tag) ?? [];
    if (
      unrecorded &&
      routing.tag === latest.tag_name &&
      matches.length === 1 &&
      (await readTag(github, repository, routing.tag)) === routing.source
    ) {
      return { ...candidate, runId: String(run.id), routing };
    }
    if (
      routing.previousTag !== (latest?.tag_name ?? null) ||
      matches.length > 1 ||
      matches.some(
        (release) =>
          !release.draft ||
          !release.prerelease ||
          isWithdrawn(release) ||
          release.target_commitish !== routing.source,
      ) ||
      (latest && compareVersion(parseNightly(routing.tag), parseNightly(latest.tag_name)) <= 0)
    )
      continue;
    return { ...candidate, runId: String(run.id), routing };
  }
  return undefined;
}

function checkUploadedAssets(uploaded, expected, partial = false) {
  const names = new Set();
  for (const asset of uploaded) {
    const file = Object.hasOwn(expected, asset.name) && expected[asset.name];
    if (
      !file ||
      names.has(asset.name) ||
      asset.state !== "uploaded" ||
      asset.size !== file.size ||
      asset.digest !== `sha256:${file.sha256}`
    ) {
      throw new Error(`Release asset does not match the verified candidate: ${asset.name}.`);
    }
    names.add(asset.name);
  }
  const missing = Object.keys(expected).filter((name) => !names.has(name));
  if (!partial && missing.length) throw new Error(`Release assets missing: ${missing.join(", ")}.`);
  return missing;
}

async function checkSource({ github, repository, receipt, latest, tag }) {
  const repos = github.rest.repos;
  const { data: main } = await repos.getBranch({ ...repository, branch: "main" });
  if (!main.protected) throw new Error("main must remain protected.");
  const { data: source } = await repos.getCommit({ ...repository, ref: receipt.source });
  if (source.sha !== receipt.source || source.commit?.verification?.verified !== true) {
    throw new Error("Candidate source commit is no longer verified.");
  }
  const { data: containing } = await repos.compareCommitsWithBasehead({
    ...repository,
    basehead: `${receipt.source}...${main.commit.sha}`,
    per_page: 1,
  });
  if (!["ahead", "identical"].includes(containing.status)) {
    throw new Error("Candidate source is no longer on protected main.");
  }
  if (latest?.tag_name && compareVersion(parseNightly(tag), parseNightly(latest.tag_name)) <= 0) {
    throw new Error("A newer or equal version already serves the nightly feed.");
  }
  if ((latest?.tag_name ?? null) !== receipt.previousTag) {
    throw new Error("The release notes baseline changed. Build and soak a new candidate.");
  }
  if (latest) {
    const { data: previous } = await repos.getCommit({ ...repository, ref: latest.tag_name });
    if (previous.sha !== receipt.previousRef) throw new Error("The previous release tag moved.");
  }
}

async function readTag(github, repository, tag) {
  let object;
  try {
    object = (await github.rest.git.getRef({ ...repository, ref: `tags/${tag}` })).data.object;
  } catch (error) {
    if (error.status === 404) return undefined;
    throw error;
  }
  for (let depth = 0; object?.type === "tag" && depth < 3; depth++) {
    object = (await github.rest.git.getTag({ ...repository, tag_sha: object.sha })).data.object;
  }
  if (object?.type !== "commit" || !/^[a-f0-9]{40}$/.test(object.sha)) {
    throw new Error(`Unexpected Git object for ${tag}.`);
  }
  return object.sha;
}

async function finishFeedVerification({ github, repository, release, record, verify }) {
  await verify({ tag: release.tag_name, assets: release.assets });
  if (record.state === "verified") return;

  const repos = github.rest.repos;
  const { data: current } = await repos.getRelease({ ...repository, release_id: release.id });
  if (
    current.draft ||
    !current.prerelease ||
    current.body !== release.body ||
    feedFingerprint(current, record.notes, record) !== record.fingerprint ||
    (await readTag(github, repository, release.tag_name)) !== record.source
  ) {
    throw new Error("The published release changed during feed verification.");
  }
  const body = feedRecordBody(record.notes, { ...record, state: "verified" });
  const { data: updated } = await repos.updateRelease({
    ...repository,
    release_id: release.id,
    body,
  });
  if (updated.body !== body || readFeedRecord(updated)?.state !== "verified") {
    throw new Error("GitHub did not persist feed verification for this release.");
  }
}

async function resumePublishedRelease({ github, context, recovery, verify = verifyPublicFeed }) {
  assertRepository(context, ["schedule"]);
  const repository = context.repo;
  const repos = github.rest.repos;
  const releases = await github.paginate(repos.listReleases, { ...repository, per_page: 100 });
  const latest = publishedNightlies(releases)[0];
  const record = latest && readFeedRecord(latest);
  if (
    latest?.id !== recovery.releaseId ||
    record?.state !== "pending" ||
    record.fingerprint !== recovery.fingerprint ||
    releases.filter(({ tag_name }) => tag_name === latest.tag_name).length !== 1 ||
    releases.some(
      (release) => isWithdrawn(release) && release.target_commitish === record.source,
    ) ||
    (await readTag(github, repository, latest.tag_name)) !== record.source
  ) {
    throw new Error("The pending feed verification no longer matches the current nightly.");
  }
  await finishFeedVerification({ github, repository, release: latest, record, verify });
  return latest.tag_name;
}

async function promoteCandidate({
  github,
  context,
  directory,
  runId,
  runAttempt,
  routing,
  upload,
  verify = verifyPublicFeed,
}) {
  assertRepository(context, ["workflow_dispatch", "schedule"]);
  const repository = context.repo;
  const { receipt, assets, notes } = await checkCandidate(directory, { runId, runAttempt });
  const tag = `v${receipt.version}`;
  if (
    (context.eventName === "schedule" || routing) &&
    (routing?.tag !== tag ||
      routing.previousTag !== receipt.previousTag ||
      routing.source !== receipt.source)
  ) {
    throw new Error("The candidate's artifact name differs from its attested provenance.");
  }
  const repos = github.rest.repos;
  const releases = await github.paginate(repos.listReleases, { ...repository, per_page: 100 });
  const latest = publishedNightlies(releases)[0];
  const matches = releases.filter((release) => release.tag_name === tag);
  if (matches.length > 1) throw new Error("Multiple releases claim the candidate tag.");
  let [release] = matches;
  if (
    matches.some(isWithdrawn) ||
    releases.some(
      (candidate) => isWithdrawn(candidate) && candidate.target_commitish === receipt.source,
    )
  ) {
    throw new Error("The candidate tag or source was withdrawn.");
  }
  const tagSha = await readTag(github, repository, tag);
  const name = `CCode ${receipt.version}`;
  const identity = { source: receipt.source, runId, runAttempt };
  const record = release && readFeedRecord(release);
  if (
    (tagSha && tagSha !== receipt.source) ||
    (release &&
      ((record?.notes ?? release.body) !== notes ||
        release.name !== name ||
        !release.prerelease)) ||
    (record &&
      (record.source !== identity.source ||
        record.runId !== runId ||
        record.runAttempt !== runAttempt)) ||
    (release?.draft && release.target_commitish !== receipt.source)
  ) {
    throw new Error("The existing tag or release differs from the verified candidate.");
  }
  if (release && !release.draft) {
    if (tagSha !== receipt.source || latest?.id !== release.id) {
      throw new Error("The published candidate is no longer the current nightly.");
    }
    checkUploadedAssets(release.assets, assets);
    await finishFeedVerification({
      github,
      repository,
      release,
      verify,
      record: record ?? {
        ...identity,
        notes,
        state: "pending",
        fingerprint: feedFingerprint(release, notes, identity),
      },
    });
    return tag;
  }

  await checkSource({ github, repository, receipt, latest, tag });
  if (!release) {
    ({ data: release } = await repos.createRelease({
      ...repository,
      tag_name: tag,
      target_commitish: receipt.source,
      name,
      body: notes,
      draft: true,
      prerelease: true,
      make_latest: "false",
    }));
  }
  // An upload that GitHub aborted may leave a zero-byte starter entry.
  const interrupted = release.assets.filter(
    (asset) => Object.hasOwn(assets, asset.name) && asset.state === "starter" && asset.size === 0,
  );
  const missing = checkUploadedAssets(
    release.assets.filter((asset) => !interrupted.includes(asset)),
    assets,
    true,
  );
  for (const asset of interrupted) {
    await repos.deleteReleaseAsset({ ...repository, asset_id: asset.id });
  }
  if (missing.length)
    await upload(
      tag,
      missing.map((name) => join(directory, name)),
    );
  const { data: draft } = await repos.getRelease({ ...repository, release_id: release.id });
  if (
    !draft.draft ||
    draft.body !== notes ||
    draft.target_commitish !== receipt.source ||
    draft.tag_name !== tag ||
    draft.name !== name ||
    !draft.prerelease
  ) {
    throw new Error("The draft changed before publication.");
  }
  checkUploadedAssets(draft.assets, assets);
  const pending = {
    ...identity,
    notes,
    state: "pending",
    fingerprint: feedFingerprint(draft, notes, identity),
  };
  const pendingBody = feedRecordBody(notes, pending);
  const { data: published } = await repos.updateRelease({
    ...repository,
    release_id: draft.id,
    draft: false,
    prerelease: true,
    make_latest: "false",
    body: pendingBody,
  });
  if (
    published.draft ||
    !published.prerelease ||
    published.body !== pendingBody ||
    published.tag_name !== tag ||
    (await readTag(github, repository, tag)) !== receipt.source
  ) {
    throw new Error("The published release metadata differs from the verified candidate.");
  }
  checkUploadedAssets(published.assets, assets);
  await finishFeedVerification({ github, repository, release: published, record: pending, verify });
  return tag;
}

async function readPublicAssets({ tag, assets, fetch }) {
  const base = `${BASE}/releases/download/${tag}`;
  const metadata = assets.find((asset) => asset.name === "nightly-mac.yml");
  const manifest = await fetch(`${base}/nightly-mac.yml`, { signal: AbortSignal.timeout(15_000) });
  if (!manifest.ok) throw new Error(`Manifest for ${tag} answered HTTP ${manifest.status}.`);
  const raw = await manifest.text();
  const digest = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  if (digest !== metadata?.digest) throw new Error(`Public manifest digest differs for ${tag}.`);

  for (const { name, size } of readManifest(raw, tag.slice(1))) {
    const asset = assets.find((asset) => asset.name === name);
    if (asset?.size !== size || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`Release metadata does not identify ${name}.`);
    }
    const response = await fetch(`${base}/${name}`, {
      headers: { Range: "bytes=0-0" },
      signal: AbortSignal.timeout(20_000),
    });
    await response.body?.cancel();
    const sizeMatches =
      response.status === 206
        ? response.headers.get("content-range") === `bytes 0-0/${size}`
        : response.status === 200 && Number(response.headers.get("content-length")) === size;
    if (!sizeMatches)
      throw new Error(`Public download for ${name} did not serve the expected size.`);
  }
}

async function verifyPointer({ tag, fetch }) {
  const pointer = await fetch(`${BASE}/releases/download/update-feed/nightly.json`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (pointer.status === 404) return;
  if (!pointer.ok) throw new Error(`Optional nightly pointer answered HTTP ${pointer.status}.`);
  const pointed = parseNightly((await pointer.json()).tag_name);
  if (pointed && compareVersion(pointed, parseNightly(tag)) > 0) {
    throw new Error("The update-feed pointer overrides the expected nightly.");
  }
}

async function verifyPublicFeed({
  tag,
  assets,
  withdrawn,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = 8,
}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const atom = await fetch(`${BASE}/releases.atom`, { signal: AbortSignal.timeout(15_000) });
      if (!atom.ok) throw new Error(`releases.atom answered HTTP ${atom.status}.`);
      const body = await atom.text();
      const atomNightlies = [...body.matchAll(/href="[^"]*\/releases\/tag\/([^"]+)"/g)]
        .map(([, value]) => decodeURIComponent(value))
        .filter((value) => TAG.test(value));
      if (
        !/<feed[\s>]/.test(body) ||
        atomNightlies[0] !== tag ||
        atomNightlies.includes(withdrawn)
      ) {
        throw new Error(`Expected ${tag} at the head of the public nightly Atom feed.`);
      }

      await verifyPointer({ tag, fetch });
      await readPublicAssets({ tag, assets, fetch });
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await sleep(15_000);
    }
  }
}

async function checkRollbackFallback(fallback) {
  await verifyPointer(fallback);
  await readPublicAssets(fallback);
}

async function rollbackNightly({
  github,
  context,
  tag,
  preflight = checkRollbackFallback,
  verify = verifyPublicFeed,
}) {
  assertRepository(context);
  if (!TAG.test(tag)) throw new Error("Provide the exact nightly tag to withdraw.");
  const repository = context.repo;
  const repos = github.rest.repos;
  const { data: main } = await repos.getBranch({ ...repository, branch: "main" });
  if (!main.protected) throw new Error("main must remain protected.");
  const releases = await github.paginate(repos.listReleases, { ...repository, per_page: 100 });
  const nightlies = publishedNightlies(releases);
  const retired = releases.find((release) => release.tag_name === tag && isWithdrawn(release));
  const bad = retired ?? nightlies[0];
  const previous = nightlies[retired ? 0 : 1];
  if (
    bad?.tag_name !== tag ||
    !previous ||
    compareVersion(parseNightly(tag), parseNightly(previous.tag_name)) <= 0
  ) {
    throw new Error("Rollback requires the current nightly and an earlier published fallback.");
  }
  if (bad.immutable)
    throw new Error("This nightly is immutable and cannot be withdrawn by this workflow.");
  await preflight({ tag: previous.tag_name, assets: previous.assets, fetch: globalThis.fetch });

  if (!retired) {
    const { data: draft } = await repos.updateRelease({
      ...repository,
      release_id: bad.id,
      body: `${ROLLBACK_MARKER}\n\n${bad.body ?? ""}`,
      draft: true,
      prerelease: true,
      make_latest: "false",
    });
    if (!draft.draft || draft.tag_name !== tag || !draft.body?.startsWith(ROLLBACK_MARKER)) {
      throw new Error("GitHub did not withdraw the nightly. The tag was preserved.");
    }
  }
  try {
    await github.rest.git.deleteRef({ ...repository, ref: `tags/${tag}` });
  } catch (error) {
    if (error.status !== 404 && error.status !== 422) throw error;
    if (await readTag(github, repository, tag)) throw error;
  }
  await verify({ tag: previous.tag_name, assets: previous.assets, withdrawn: tag });
  return previous.tag_name;
}

module.exports = {
  hasAutomaticCandidate,
  getCandidateRun,
  selectScheduledCandidate,
  promoteCandidate,
  resumePublishedRelease,
  rollbackNightly,
  verifyPublicFeed,
};
