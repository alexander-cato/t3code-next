const MAX_HIGHLIGHTS = 7;
const MAX_NIGHTLY_CANDIDATES = 100;
const isSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
const isNightly = (value) =>
  typeof value === "string" && /^(?:nightly-)?v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(value);

function parseRepository(repository) {
  const parts =
    typeof repository === "string" ? repository.split("/") : [repository?.owner, repository?.repo];
  if (
    parts.length !== 2 ||
    parts.some((part) => typeof part !== "string" || !/^[\w.-]+$/.test(part))
  ) {
    throw new Error("Expected a GitHub repository in owner/repo format.");
  }
  return { owner: parts[0], repo: parts[1] };
}

const ATTRIBUTION_TAIL =
  /\s+by\s+@[-\w[\]]+\s+in\s+(?:https?:\/\/\S+\/pull\/\d+\S*|#\d+)\s*[.!]?$/i;
const CONVENTIONAL_PREFIX =
  /^(?:feat|fix|perf|refactor|docs|chore|build|ci|test|style)(?:\([^)]*\))?!?:\s*/i;
const REVERT_PREFIX = /^revert(?:\([^)]*\))?!?:\s*/i;
const CONVENTIONAL_TYPE = /^(\w+)(?:\(([^)]*)\))?!?:/;
const MERGE_PULL_REQUEST = /^Merge (?:pull request|PR) #(\d+)\b/i;
// Commits ending in "(#N)" are upstream squash merges inside this compare range —
// N is an upstream number, so resolving it here would collide with fork PRs.
const USER_FACING_TYPE = /^(?:feat|fix|perf|revert)$/i;

const CHANGE_GROUPS = [
  ["new", "New"],
  ["fixes", "Fixes"],
  ["performance", "Performance"],
  ["other", "Other"],
];

// The group is read before the conventional prefix is stripped for display.
function changeKindOf(text) {
  const type = CONVENTIONAL_TYPE.exec(text.trim().replace(/^\*\*[^*]+\*\*:?\s*/, ""))?.[1];
  return /^feat$/i.test(type)
    ? "new"
    : /^fix$/i.test(type)
      ? "fixes"
      : /^perf$/i.test(type)
        ? "performance"
        : "other";
}

function cleanHighlight(text) {
  return text
    .trim()
    .replace(/\s*\(#\d+\)\s*$/, "")
    .replace(/\s+/g, " ");
}

// Upstream bullets arrive as "<subject> by @author in <PR url>"; show the change, not the credit.
// Strip the attribution first so a "(#N)" PR suffix is still trailing when cleaned.
function humanizeUpstreamHighlight(text) {
  const cleaned = cleanHighlight(text.replace(ATTRIBUTION_TAIL, ""))
    .replace(REVERT_PREFIX, "Revert ")
    .replace(CONVENTIONAL_PREFIX, "");
  return cleaned.startsWith("**") || cleaned === ""
    ? cleaned
    : cleaned[0].toUpperCase() + cleaned.slice(1);
}

// Merged-PR titles keep their conventional prefix so the line groups under the right heading.
function humanizePullTitle(title) {
  return {
    text: humanizeUpstreamHighlight(title),
    kind: changeKindOf(title),
  };
}

// Internal-only work (chore/ci/docs/test/build/style/refactor) stays out of the notes,
// matching the commitHighlights filter. Titles without a conventional prefix still show.
function isInternalChange(title) {
  const match = CONVENTIONAL_TYPE.exec(title.trim());
  if (!match) return false;
  if (!USER_FACING_TYPE.test(match[1] ?? "")) return true;
  return (
    match[2]
      ?.split(/[,/]/)
      .every((scope) =>
        /^(?:ci|build|docs?|tests?|chore|deps?|dependencies|release|scripts?|tooling|infra|evals?)$/i.test(
          scope.trim(),
        ),
      ) ?? false
  );
}

function commitHighlights(commit) {
  const message = commit?.commit?.message;
  if (!isSha(commit?.sha) || typeof message !== "string" || !Array.isArray(commit.parents))
    return [];
  const subject = message.split(/\r?\n/, 1)[0];
  if (commit.parents.length > 1 || /^Merge\b/i.test(subject)) return [];
  const trailers = [...message.matchAll(/^Release-Note:[ \t]*(.*)$/gim)];
  if (trailers.length > 0) {
    return trailers
      .map((match) => cleanHighlight(match[1]))
      .filter((text) => text && !/^(?:none|no|n\/a)\.?$/i.test(text))
      .map((text) => ({ text, curated: true, kind: "other" }));
  }
  const conventional = /^(feat|fix|perf|revert)(?:\(([^)]*)\))?!?:\s*(.+)$/i.exec(subject);
  if (!conventional) return [];
  if (isInternalChange(subject)) return [];
  if (
    /^(?:bump|upgrade|update|pin)\b.*\b(?:dep(?:endency|endencies)?|packages?|lockfiles?)\b/i.test(
      conventional[3],
    )
  )
    return [];
  const text = cleanHighlight(conventional[3]);
  if (!text) return [];
  const description = text[0].toUpperCase() + text.slice(1);
  return [
    {
      text: /^revert$/i.test(conventional[1]) ? `Revert ${text}` : description,
      curated: false,
      kind: changeKindOf(subject),
    },
  ];
}

// Compare lists commits oldest-first, so the commits a merge absorbed sit right before it —
// approximately: interleaved branches can absorb each other's commits, and resolving
// parents[1] ancestry exactly would need a commit lookup per merge.
// Each merged PR contributes its title once; its branch commits stay out of the list.
function partitionPullRequests(commits) {
  const partitions = [];
  let pending = [];
  for (const commit of commits) {
    const subject = commit?.commit?.message?.split(/\r?\n/, 1)[0] ?? "";
    const merged = Array.isArray(commit?.parents) && commit.parents.length > 1;
    const pull = MERGE_PULL_REQUEST.exec(subject)?.[1];
    if (merged && pull) {
      partitions.push({ pull: Number(pull), commits: pending });
      pending = [];
      continue;
    }
    if (merged) continue;
    pending.push(commit);
  }
  partitions.push(...pending.map((entry) => ({ commit: entry })));
  return partitions;
}

function upstreamHighlights(body) {
  if (typeof body !== "string") return [];
  const top = body.split(
    /<details\b|^#{1,6}\s+(?:full changelog|what'?s changed|new contributors)\b|^\*\*full changelog\b/im,
    1,
  )[0];
  const raw = [];
  for (const line of top.split(/\r?\n/)) {
    const bullet = /^[-*]\s+(.+)/.exec(line.trim());
    if (bullet) {
      raw.push(bullet[1]);
    } else if (/^\s{2,}\S/.test(line) && raw.length > 0) {
      raw[raw.length - 1] += ` ${line.trim()}`;
    }
  }
  const highlights = raw
    .filter((line) => !isInternalChange(line))
    .map((line) => ({ text: humanizeUpstreamHighlight(line), kind: changeKindOf(line) }))
    .filter(({ text }) => text && !/^full changelog\b/i.test(text));
  if (highlights.length === 0) {
    const count = /^\*\*\d+ (?:bug fixes?|performance improvements?)[^\n]*\*\*\.?$/im.exec(top);
    if (count) highlights.push({ text: count[0], kind: "other" });
  }
  return highlights;
}

function uniqueHighlights(items) {
  const seen = new Set();
  return items.filter(({ text }) => {
    const key = text
      .replace(ATTRIBUTION_TAIL, "")
      .replace(/\s*\(#\d+\)\s*$/, "")
      .replace(REVERT_PREFIX, "revert ")
      .replace(CONVENTIONAL_PREFIX, "")
      .replace(/[*_`]/g, "")
      .replace(/[.!]$/, "")
      .toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function highlightGroups(items) {
  return CHANGE_GROUPS.map(([kind, heading]) => {
    const grouped = items.filter((item) => item.kind === kind);
    return grouped.length === 0
      ? ""
      : `## ${heading}\n\n${grouped.map(({ text }) => `- ${text}`).join("\n")}`;
  }).filter(Boolean);
}

async function generateForkReleaseNotes({
  github,
  repository,
  ref,
  previousRef,
  upstreamRepository = "pingdotgg/t3code",
}) {
  const fork = parseRepository(repository);
  const upstream = parseRepository(upstreamRepository);
  const repos = github.rest.repos;
  const resolveCommit = async (repo, sourceRef) => {
    if (typeof sourceRef !== "string" || !sourceRef.trim())
      throw new Error("A release source ref is required.");
    const { data } = await repos.getCommit({ ...repo, ref: sourceRef });
    if (!isSha(data?.sha))
      throw new Error(`GitHub did not return a valid commit SHA for ${sourceRef}.`);
    return data.sha;
  };
  const currentSha = await resolveCommit(fork, ref);
  const previousSha = previousRef ? await resolveCommit(fork, previousRef) : undefined;
  let candidateCount = 0;
  const releases = await github.paginate(
    repos.listReleases,
    { ...upstream, per_page: 100 },
    (response, done) => {
      if (!Array.isArray(response.data))
        throw new Error("GitHub returned an invalid upstream release list.");
      const page = response.data
        .filter(
          (release) =>
            release &&
            release.draft === false &&
            isNightly(release.tag_name) &&
            Number.isFinite(Date.parse(release.published_at)),
        )
        .map(({ tag_name, published_at, body }) => ({ tag_name, published_at, body }));
      candidateCount += page.length;
      if (candidateCount >= MAX_NIGHTLY_CANDIDATES) done();
      return page;
    },
  );
  const nightlies = releases
    .sort(
      (a, b) =>
        Date.parse(b.published_at) - Date.parse(a.published_at) ||
        (a.tag_name < b.tag_name ? 1 : a.tag_name > b.tag_name ? -1 : 0),
    )
    .slice(0, MAX_NIGHTLY_CANDIDATES);
  const ancestry = new Map();
  const contains = (base, head) => {
    const basehead = `${base}...${head}`;
    if (!ancestry.has(basehead)) {
      ancestry.set(
        basehead,
        repos
          .compareCommitsWithBasehead({ ...fork, basehead, per_page: 1 })
          .then(({ data }) => {
            if (!["ahead", "identical", "behind", "diverged"].includes(data?.status))
              throw new Error(`GitHub returned an invalid ancestry comparison for ${basehead}.`);
            return data.status === "ahead" || data.status === "identical";
          })
          .catch((error) => {
            if (error.status === 404) return false;
            throw error;
          }),
      );
    }
    return ancestry.get(basehead);
  };
  let newestIncluded;
  let foundBaseline = !previousSha;
  const incorporated = [];
  for (const nightly of nightlies) {
    const sha = await resolveCommit(upstream, nightly.tag_name);
    if (!(await contains(sha, currentSha))) continue;
    newestIncluded ??= { ...nightly, sha };
    if (!previousSha) {
      incorporated.push(nightly);
      break;
    }
    if (await contains(sha, previousSha)) {
      foundBaseline = true;
      break;
    }
    incorporated.push(nightly);
  }
  if ((!newestIncluded || !foundBaseline) && candidateCount >= MAX_NIGHTLY_CANDIDATES)
    throw new Error(
      `Could not find an upstream nightly baseline within ${MAX_NIGHTLY_CANDIDATES} candidates.`,
    );
  if (previousSha && !foundBaseline)
    throw new Error(
      "Could not find a published upstream nightly contained in the previous fork release.",
    );

  const readRange = async (base) => {
    const commits = await github.paginate(
      repos.compareCommitsWithBasehead,
      { ...fork, basehead: `${base}...${currentSha}`, per_page: 100 },
      (response) => {
        const page = Array.isArray(response.data) ? response.data : response.data?.commits;
        if (!Array.isArray(page))
          throw new Error("GitHub returned an invalid commit comparison page.");
        return page;
      },
    );
    return commits.filter((commit) => isSha(commit?.sha));
  };
  let forkItems = [];
  if (newestIncluded) {
    const forkCommits = await readRange(newestIncluded.sha);
    const newShas = previousSha
      ? new Set((await readRange(previousSha)).map((commit) => commit.sha))
      : undefined;
    const partitions = partitionPullRequests(
      forkCommits.filter((commit) => !newShas || newShas.has(commit.sha)),
    ).reverse();
    const pullTitles = new Map();
    for (const { pull } of partitions) {
      if (pull === undefined || pullTitles.has(pull)) continue;
      try {
        const { data } = await github.rest.pulls.get({ ...fork, pull_number: pull });
        if (data?.merged_at && typeof data.title === "string") pullTitles.set(pull, data.title);
      } catch (error) {
        // 404 means no such PR on the fork; anything else should fail loudly, not silently
        // degrade merged PRs to raw commit subjects.
        if (error?.status !== 404) throw error;
      }
    }
    forkItems = uniqueHighlights(
      partitions
        .flatMap(({ pull, commits, commit }) => {
          const title = pull === undefined ? undefined : pullTitles.get(pull);
          if (title !== undefined && !isInternalChange(title))
            return [{ ...humanizePullTitle(title), curated: true }];
          const highlights = (commits ?? [commit]).toReversed().flatMap(commitHighlights);
          return title === undefined ? highlights : highlights.filter((item) => item.curated);
        })
        .sort((a, b) => Number(b.curated) - Number(a.curated)),
    );
  }
  const upstreamItems = uniqueHighlights(
    incorporated.flatMap((release) => upstreamHighlights(release.body)),
  );
  const forkLimit = upstreamItems.length > 0 ? MAX_HIGHLIGHTS - 1 : MAX_HIGHLIGHTS;
  const items = uniqueHighlights([...forkItems.slice(0, forkLimit), ...upstreamItems]).slice(
    0,
    MAX_HIGHLIGHTS,
  );
  const sections = highlightGroups(items);
  const introduction = previousSha ? "" : "First CCode release.\n\n";
  const summary =
    sections.length > 0
      ? sections.join("\n\n")
      : previousSha
        ? "No user-facing changes were identified since the previous CCode release."
        : "No user-facing highlights were identified for this build.";
  const forkUrl = `https://github.com/${fork.owner}/${fork.repo}`;
  const upstreamUrl = `https://github.com/${upstream.owner}/${upstream.repo}`;
  const links = [`[Source](${forkUrl}/tree/${currentSha})`];
  if (previousSha)
    links.push(
      `[Full comparison with the previous CCode release](${forkUrl}/compare/${previousSha}...${currentSha})`,
    );
  if (newestIncluded) {
    links.push(
      `[Included upstream nightly ${newestIncluded.tag_name}](${upstreamUrl}/releases/tag/${encodeURIComponent(newestIncluded.tag_name)})`,
    );
    links.push(
      `[CCode changes since the included upstream nightly](${forkUrl}/compare/${newestIncluded.sha}...${currentSha})`,
    );
  }
  for (const nightly of incorporated) {
    if (nightly.tag_name !== newestIncluded?.tag_name)
      links.push(
        `[Upstream nightly ${nightly.tag_name}](${upstreamUrl}/releases/tag/${encodeURIComponent(nightly.tag_name)})`,
      );
  }
  return `${introduction}${summary}\n\n<details>\n<summary>Full changelog</summary>\n\n${links.join("\n\n")}\n\n</details>\n`;
}

module.exports = { generateForkReleaseNotes };
