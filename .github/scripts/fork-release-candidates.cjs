const { REPOSITORY, WORKFLOW, VERSION } = require("./verify-fork-artifacts.cjs");
const SOAK_MS = 6 * 60 * 60 * 1000;
const ARTIFACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const ROLLBACK_MARKER = "<!-- fork-nightly-withdrawn -->";
const TAG = new RegExp(`^v${VERSION.source.slice(1)}`);
const CANDIDATE_NAME = /^fork-desktop-mac-arm64-([1-9]\d*)_(v[^_]+)_([^_]+)_([a-f0-9]{40})$/;
const isWithdrawn = (release) => release.draft && release.body?.startsWith(ROLLBACK_MARKER);

function isTrustedRun(run, events) {
  return (
    Number.isSafeInteger(run.id) &&
    run.id > 0 &&
    [WORKFLOW, `${WORKFLOW}@refs/heads/main`].includes(run.path) &&
    run.head_branch === "main" &&
    run.repository?.full_name === REPOSITORY &&
    run.head_repository?.full_name === REPOSITORY &&
    events.includes(run.event) &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function isCandidateRun(run, events) {
  return isTrustedRun(run, events) && run.status === "completed" && run.conclusion === "success";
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

async function listAutomaticRuns({ github, repository, now, includeActive = false }) {
  const actions = github.rest.actions;
  const oldest = new Date(now - ARTIFACT_RETENTION_MS).toISOString();
  return github.paginate(actions.listWorkflowRuns, {
    ...repository,
    workflow_id: "fork-nightly-desktop.yml",
    branch: "main",
    event: "workflow_run",
    ...(!includeActive && { status: "success" }),
    created: `>=${oldest}`,
    per_page: 100,
  });
}
module.exports = {
  isTrustedRun,
  ARTIFACT_RETENTION_MS,
  ROLLBACK_MARKER,
  TAG,
  isWithdrawn,
  isCandidateRun,
  readCandidateArtifact,
  listAutomaticRuns,
};
