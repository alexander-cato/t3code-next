import type { DesktopUpdateChannel } from "@t3tools/contracts/ipc";

import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  isReleaseOnTrack,
  isVersionInUpdateRange,
  type ReleaseNoteChange,
  type VersionedReleaseNotes,
} from "./releaseNotes.ts";

const PAGE_SIZE = 100;
const MAX_RELEASE_PAGES = 5;
const MAX_COMPARE_PAGES = 10;
const HISTORY_TIMEOUT_MS = 8_000;
const SHA = /^[a-f0-9]{7,40}$/i;

const GitHubReleases = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    body: Schema.NullOr(Schema.String),
    draft: Schema.Boolean,
    published_at: Schema.NullOr(Schema.String),
  }),
);
const GitHubComparison = Schema.Struct({
  status: Schema.String,
  total_commits: Schema.Int,
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      parents: Schema.Array(Schema.Unknown),
      commit: Schema.Struct({ message: Schema.String }),
    }),
  ),
});
const GitHubPull = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  merged_at: Schema.NullOr(Schema.String),
});
const GitHubPulls = Schema.Array(GitHubPull);

const MERGE_PULL_REQUEST = /^Merge (?:pull request|PR) #(\d+)\b/i;
// Commits ending in "(#N)" inside a release range are upstream squash merges — N is an
// upstream number, so resolving it here would collide with unrelated fork PRs.
const CONVENTIONAL_TYPE = /^(\w+)(?:\(([^)]*)\))?!?:/;
const USER_FACING_TYPE = /^(?:feat|fix|perf|revert)$/i;

// Internal-only work (chore/ci/docs/test/build/style/refactor) stays out of the notes.
// Titles without a conventional prefix still show.
function isInternalChange(title: string): boolean {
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

const PackageSource = Schema.fromJsonString(Schema.Struct({ t3codeCommitHash: Schema.String }));
export const decodeInstalledSource = Schema.decodeUnknownOption(PackageSource);

function isRepositorySegment(value: string | undefined): value is string {
  return value !== undefined && value !== "." && value !== ".." && /^[\w.-]+$/.test(value);
}

export function publicNotesRepository(
  config: Readonly<Record<string, string>>,
): string | undefined {
  const { provider, owner, repo, host, private: privateRepo, protocol } = config;
  if (
    provider === "github" &&
    (host === undefined || host === "github.com") &&
    (protocol === undefined || protocol === "https") &&
    privateRepo !== "true" &&
    isRepositorySegment(owner) &&
    isRepositorySegment(repo)
  )
    return `${owner}/${repo}`;
  return undefined;
}

interface PublishedNotes extends VersionedReleaseNotes {
  readonly tag: string;
}

interface NotesHistory {
  readonly notes: ReadonlyArray<VersionedReleaseNotes>;
  readonly complete: boolean;
}

const readPage = Effect.fn("desktop.updates.readReleaseHistoryPage")(function* <
  S extends Schema.Top,
>(url: string, schema: S, deadline: number) {
  const http = yield* HttpClient.HttpClient;
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  if (remaining <= 0) return Option.none<S["Type"]>();
  return yield* http
    .get(url)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.timeout(remaining),
      Effect.option,
    );
});

const readPublishedNotes = Effect.fn("desktop.updates.readPublishedNotes")(function* (
  apiBase: string,
  currentVersion: string,
  channel: DesktopUpdateChannel,
  deadline: number,
) {
  const releases: PublishedNotes[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    const url = `${apiBase}/releases?per_page=${PAGE_SIZE}&page=${page}`;
    const result = yield* readPage(url, GitHubReleases, deadline);
    if (Option.isNone(result)) break;

    for (const release of result.value) {
      const version = /^v(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(release.tag_name)?.[1];
      if (release.draft || version === undefined || !isReleaseOnTrack(version, channel)) continue;
      releases.push({
        version,
        tag: release.tag_name,
        note: release.body,
        releasedAt: release.published_at ?? undefined,
      });
    }
    if (
      result.value.length < PAGE_SIZE ||
      releases.some(({ version }) => compareSemverVersions(version, currentVersion) <= 0)
    ) {
      return { releases, complete: true };
    }
  }
  return { releases, complete: false };
});

type PullTitleResolver = (
  number: number,
) => Effect.Effect<Option.Option<string>, never, HttpClient.HttpClient>;

const readChanges = Effect.fn("desktop.updates.compareReleaseSources")(function* (
  apiBase: string,
  repository: string,
  base: string,
  head: string,
  deadline: number,
  pullTitle: PullTitleResolver,
) {
  if (base === head) return { changes: [] as ReleaseNoteChange[], complete: true };
  const commits: { sha: string; subject: string; merged: boolean }[] = [];
  let verifiedAncestry = false;
  let complete = false;
  let received = 0;
  for (let page = 1; page <= MAX_COMPARE_PAGES; page += 1) {
    const url = `${apiBase}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=${PAGE_SIZE}&page=${page}`;
    const result = yield* readPage(url, GitHubComparison, deadline);
    if (Option.isNone(result)) break;
    if (result.value.status !== "ahead" && result.value.status !== "identical") break;
    verifiedAncestry = true;
    received += result.value.commits.length;
    for (const entry of result.value.commits) {
      const subject = entry.commit.message.split("\n", 1)[0]?.trim();
      if (subject) {
        commits.push({ sha: entry.sha, subject, merged: entry.parents.length > 1 });
      }
    }
    if (received === result.value.total_commits) {
      complete = true;
      break;
    }
    if (result.value.commits.length === 0) break;
  }
  if (!verifiedAncestry) return undefined;

  // Compare lists commits oldest-first, so the commits a merge absorbed sit right before
  // it — approximately: interleaved branches can absorb each other's commits, and resolving
  // parents[1] ancestry exactly would need a commit lookup per merge.
  // Resolve the merged PR once and show its title; unmerged commits stay as their subjects.
  const changes: ReleaseNoteChange[] = [];
  let pending: ReleaseNoteChange[] = [];
  const repositoryKey = repository.toLowerCase();
  for (const entry of commits) {
    const mergedPull = MERGE_PULL_REQUEST.exec(entry.subject);
    if (mergedPull && entry.merged) {
      const title = yield* pullTitle(Number(mergedPull[1]));
      if (Option.isSome(title)) {
        pending = [];
        if (!isInternalChange(title.value)) {
          changes.push({
            text: title.value,
            sha: entry.sha,
            pullRequest: `pr:${repositoryKey}#${mergedPull[1]}`,
          });
        }
      } else {
        changes.push(...pending);
      }
      pending = [];
      continue;
    }
    if (entry.merged || isInternalChange(entry.subject)) continue;
    pending.push({ text: entry.subject, sha: entry.sha });
  }
  changes.push(...pending);
  return { changes, complete };
});

function sourceFromNote(note: string | null | undefined, repository: string): string | undefined {
  const sourcePrefix = `[Source](https://github.com/${repository}/tree/`;
  const source = note?.split(sourcePrefix)[1]?.split(")", 1)[0];
  return source && SHA.test(source) ? source : undefined;
}

export const readReleaseNoteHistory = Effect.fn("desktop.updates.readReleaseNoteHistory")(
  function* (input: {
    readonly repository: string;
    readonly channel: DesktopUpdateChannel;
    readonly currentVersion: string;
    readonly offeredVersion: string;
    readonly early: boolean;
    readonly compareSources: boolean;
    readonly offeredNote?: string | undefined;
    readonly installedSource: Effect.Effect<string | undefined>;
  }): Effect.fn.Return<NotesHistory, never, HttpClient.HttpClient> {
    const { repository, channel, currentVersion, offeredVersion, early, offeredNote } = input;
    const apiBase = `https://api.github.com/repos/${repository}`;
    const deadline = (yield* Clock.currentTimeMillis) + HISTORY_TIMEOUT_MS;
    const history = yield* readPublishedNotes(apiBase, currentVersion, channel, deadline);
    const published = history.releases
      .filter(({ version }) => isVersionInUpdateRange(version, currentVersion, offeredVersion))
      .sort((a, b) => compareSemverVersions(a.version, b.version));
    const publishedOffer = published.find(({ version }) => version === offeredVersion);

    // A staged candidate has no Git tag yet. Its delivered notes record the exact attested source.
    const stagedSource = early ? sourceFromNote(offeredNote, repository) : undefined;
    if (!input.compareSources) {
      return {
        notes: published,
        complete:
          history.complete &&
          Boolean(publishedOffer) &&
          history.releases.some(
            ({ version }) => compareSemverVersions(version, currentVersion) <= 0,
          ) &&
          published.every(({ note }) => !!note?.trim()),
      };
    }

    const latestSource = early ? stagedSource : (publishedOffer?.tag ?? `v${offeredVersion}`);
    const embeddedSource = yield* input.installedSource;
    const installedSource =
      embeddedSource && SHA.test(embeddedSource) ? embeddedSource : `v${currentVersion}`;

    // One listing covers the recently merged PRs; older ones fall back to a per-number read.
    const recentPulls = yield* Effect.cached(
      readPage(
        `${apiBase}/pulls?state=closed&sort=updated&direction=desc&per_page=${PAGE_SIZE}`,
        GitHubPulls,
        deadline,
      ),
    );
    const pullTitle = Effect.fn("desktop.updates.resolvePullTitle")(function* (number: number) {
      const listed = yield* recentPulls;
      const title = Option.flatMap(listed, (pulls) =>
        Option.fromUndefinedOr(
          pulls.find((pull) => pull.number === number && pull.merged_at !== null)?.title,
        ),
      );
      if (Option.isSome(title)) return title;
      return yield* readPage(`${apiBase}/pulls/${number}`, GitHubPull, deadline).pipe(
        Effect.map(
          Option.flatMap((pull) =>
            pull.merged_at === null ? Option.none<string>() : Option.some(pull.title),
          ),
        ),
      );
    });

    const endpoints = published
      .filter(({ version }) => version !== offeredVersion)
      .map(({ tag, version, releasedAt }) => ({ source: tag, version, releasedAt }));
    if (latestSource !== undefined) {
      endpoints.push({
        source: latestSource,
        version: offeredVersion,
        releasedAt: early ? undefined : publishedOffer?.releasedAt,
      });
    }
    const compared = yield* Effect.forEach(
      endpoints,
      (end, index) =>
        readChanges(
          apiBase,
          repository,
          endpoints[index - 1]?.source ?? installedSource,
          end.source,
          deadline,
          pullTitle,
        ).pipe(
          Effect.map((comparison) => ({
            version: end.version,
            releasedAt: end.releasedAt,
            changes: comparison?.changes,
            complete: comparison?.complete,
          })),
        ),
      { concurrency: 4 },
    );
    const firstUnverified = compared.findIndex(({ changes }) => changes === undefined);
    if (firstUnverified === -1) {
      return {
        notes: compared,
        complete:
          history.complete &&
          latestSource !== undefined &&
          compared.every(({ complete }) => complete),
      };
    }

    // A withdrawn or divergent cut need not prevent an exact installed-to-offered comparison.
    if (latestSource !== undefined && endpoints.length > 1) {
      const comparison = yield* readChanges(
        apiBase,
        repository,
        installedSource,
        latestSource,
        deadline,
        pullTitle,
      );
      if (comparison)
        return { notes: [{ version: offeredVersion, ...comparison }], complete: false };
    }
    return { notes: compared.slice(0, firstUnverified), complete: false };
  },
);
