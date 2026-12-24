import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ServerProviderReleaseNote, ServerProviderReleaseNotes } from "@t3tools/contracts/server";

/**
 * Where each provider's vendor publishes notes. GitHub Releases are the only source read here;
 * a link-only entry has no notes the server can read, so clients send people to that page.
 */
type ReleaseNotesSource =
  | { readonly kind: "github"; readonly repo: string; readonly tagPrefix: string }
  | { readonly kind: "link"; readonly url: string };

const github = (repo: string, tagPrefix: string): ReleaseNotesSource => ({
  kind: "github",
  repo,
  tagPrefix,
});

const SOURCES: Readonly<Record<string, ReleaseNotesSource>> = {
  codex: github("openai/codex", "rust-v"),
  claudeAgent: github("anthropics/claude-code", "v"),
  opencode: github("anomalyco/opencode", "v"),
  pi: github("earendil-works/pi", "v"),
  antigravity: github("google-antigravity/antigravity-cli", ""),
  fx: { kind: "link", url: "https://fx.sh/changelog" },
};

// A Codex release lists dozens of binaries, about 400 KB of JSON.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// Each release is one request against GitHub's anonymous quota of 60 an hour.
const MAX_RELEASES = 20;
const MAX_ITEMS_PER_RELEASE = 40;
const MAX_ITEM_CHARS = 500;
// Bounds the whole reply; later releases still list their size and link.
const MAX_TOTAL_ITEM_CHARS = 48_000;

const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.Boolean,
  published_at: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
});
const decodeRelease = Schema.decodeUnknownOption(Schema.fromJsonString(GitHubRelease));
const decodeRefs = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ ref: Schema.String }))),
);

class ReleaseFetchError extends Schema.TaggedError<ReleaseFetchError>()("ReleaseFetchError", {
  reason: Schema.Literals(["unavailable", "rate-limited"]),
}) {}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function cleanInline(text: string): string {
  return (
    text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // A separator keeps removed tags from joining the words around them.
      .replace(/<[^>]*>/g, " ")
      .replace(/&(amp|apos|gt|lt|nbsp|quot);/g, (_, name: string) => HTML_ENTITIES[name] ?? "")
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, "$1$2")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function truncate(text: string): string {
  return text.length <= MAX_ITEM_CHARS ? text : `${text.slice(0, MAX_ITEM_CHARS - 1).trimEnd()}…`;
}

/** Top-level list entries, or paragraphs when a release has no list. */
export function releaseNoteItems(body: string | null): ReadonlyArray<string> {
  if (!body) return [];
  const items: string[] = [];
  const paragraphs: string[] = [];
  for (const rawLine of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+(?:new contributors|full changelog)\b/i.test(line)) break;
    // Codex repeats every highlight as a raw PR list under "## Changelog".
    if (items.length > 0 && /^#{1,6}\s+changelog\s*$/i.test(line)) break;
    const listItem = /^ {0,1}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(rawLine);
    if (listItem) {
      const text = cleanInline(listItem[1] ?? "");
      if (text) items.push(text);
      continue;
    }
    if (!line || /^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line) || /^\s/.test(rawLine)) {
      continue;
    }
    const text = cleanInline(line);
    if (!text || /^full changelog:/i.test(text) || text.includes("/compare/")) continue;
    paragraphs.push(text);
  }
  return (items.length > 0 ? items : paragraphs).map(truncate);
}

function isPrerelease(version: string): boolean {
  return (parseSemver(version)?.prerelease.length ?? 0) > 0;
}

/**
 * The longest version prefix every version between the two shares. A shared prefix that ends
 * inside a number is only safe when both numbers have the same digit count (1 and 14 share "1",
 * but 2 through 9 do not).
 */
export function sharedVersionPrefix(left: string, right: string): string {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  const componentStart = left.lastIndexOf(".", index - 1) + 1;
  const component = (version: string) => /^\d*/.exec(version.slice(componentStart))?.[0] ?? "";
  return component(left).length === component(right).length
    ? left.slice(0, index)
    : left.slice(0, componentStart);
}

/**
 * Tagged versions after `installed` through `offered`, newest first. Prereleases count only when
 * the offered version is one. GitHub lists releases by tag commit date, not version, so the
 * range comes from tags.
 */
export function versionsInRange(input: {
  readonly tagPrefix: string;
  readonly tags: ReadonlyArray<string>;
  readonly installed: string;
  readonly offered: string;
}): ReadonlyArray<{ readonly tag: string; readonly version: string }> {
  const includePrereleases = isPrerelease(input.offered);
  return input.tags
    .flatMap((tag) => {
      if (!tag.startsWith(input.tagPrefix)) return [];
      const version = tag.slice(input.tagPrefix.length);
      if (!/^\d/.test(version) || parseSemver(version) === null) return [];
      if (compareSemverVersions(version, input.installed) <= 0) return [];
      if (compareSemverVersions(version, input.offered) > 0) return [];
      if (!includePrereleases && isPrerelease(version)) return [];
      return [{ tag, version }];
    })
    .toSorted((left, right) => compareSemverVersions(right.version, left.version));
}

export class ProviderReleaseNotes extends Context.Service<
  ProviderReleaseNotes,
  {
    readonly get: (input: {
      readonly driver: ProviderDriverKind | null;
      readonly installedVersion: string | null;
      readonly offeredVersion: string | null;
    }) => Effect.Effect<ServerProviderReleaseNotes>;
  }
>()("t3/provider/ProviderReleaseNotes") {}

export const make = Effect.fn("ProviderReleaseNotes.make")(function* () {
  const http = yield* HttpClient.HttpClient;

  /** The response body, or none for a 404. */
  const fetchGitHub = Effect.fn("ProviderReleaseNotes.fetchGitHub")(
    function* (path: string) {
      const unavailable = new ReleaseFetchError({ reason: "unavailable" });
      const response = yield* http
        .execute(
          HttpClientRequest.get(`https://api.github.com/repos/${path}`).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/vnd.github+json",
              "x-github-api-version": "2022-11-28",
              "user-agent": "t3code-provider-release-notes",
            }),
          ),
        )
        .pipe(Effect.mapError(() => unavailable));
      // GitHub's secondary limits answer 403 with retry-after instead of a zero quota.
      if (
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers["x-ratelimit-remaining"] === "0" ||
            response.headers["retry-after"] !== undefined))
      ) {
        return yield* new ReleaseFetchError({ reason: "rate-limited" });
      }
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unavailable;
      let bytes = 0;
      const decoder = new TextDecoder();
      let text = "";
      yield* response.stream.pipe(
        Stream.mapError(() => unavailable),
        Stream.runForEach((chunk) => {
          bytes += chunk.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) return Effect.fail(unavailable);
          text += decoder.decode(chunk, { stream: true });
          return Effect.void;
        }),
      );
      return Option.some(text + decoder.decode());
    },
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => Effect.fail(new ReleaseFetchError({ reason: "unavailable" })),
    }),
  );

  // Keys are `repo\nprefix\nofferedTag`, so a newly offered version never reads an older list.
  const tagLists = yield* Cache.makeWith(
    (key: string) => {
      const [repo = "", prefix = ""] = key.split("\n");
      return fetchGitHub(`${repo}/git/matching-refs/tags/${encodeURIComponent(prefix)}`).pipe(
        Effect.flatMap((body) =>
          Option.match(body, {
            onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
            onSome: (text) =>
              Option.match(decodeRefs(text), {
                onNone: () => Effect.fail(new ReleaseFetchError({ reason: "unavailable" })),
                onSome: (refs) =>
                  Effect.succeed(refs.map(({ ref }) => ref.replace(/^refs\/tags\//, ""))),
              }),
          }),
        ),
      );
    },
    {
      capacity: 64,
      // A list that lacks the offered tag is likely from before the tag was pushed.
      timeToLive: (exit, key) =>
        Exit.isSuccess(exit) && exit.value.includes(key.split("\n")[2] ?? "")
          ? Duration.hours(1)
          : Duration.minutes(1),
    },
  );

  // Keys are `repo\ntag`. Only the parsed notes are kept, never the raw release JSON.
  const releaseNotes = yield* Cache.makeWith(
    (key: string) => {
      const [repo = "", tag = ""] = key.split("\n");
      return fetchGitHub(`${repo}/releases/tags/${encodeURIComponent(tag)}`).pipe(
        Effect.map((body) =>
          Option.flatMap(body, decodeRelease).pipe(
            Option.filter((release) => !release.draft),
            Option.map((release) => {
              const items = releaseNoteItems(release.body);
              return {
                publishedAt: release.published_at,
                items: items.slice(0, MAX_ITEMS_PER_RELEASE),
                totalItems: items.length,
              };
            }),
          ),
        ),
      );
    },
    {
      capacity: 256,
      // Vendors often publish the tag before its release; a missing release retries soon.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value)
          ? Duration.hours(12)
          : Duration.minutes(1),
    },
  );

  return ProviderReleaseNotes.of({
    get: Effect.fn("ProviderReleaseNotes.get")(function* ({
      driver,
      installedVersion,
      offeredVersion,
    }) {
      const source = driver === null ? undefined : SOURCES[driver];
      const base = { installedVersion, offeredVersion, releases: [], omittedReleaseCount: 0 };
      if (source === undefined || source.kind === "link") {
        return { ...base, status: "unsupported" as const, historyUrl: source?.url ?? null };
      }
      const historyUrl = `https://github.com/${source.repo}/releases`;
      if (offeredVersion === null) {
        return { ...base, status: "unavailable" as const, historyUrl };
      }
      const offeredTag = `${source.tagPrefix}${offeredVersion}`;
      let inRange: ReadonlyArray<{ readonly tag: string; readonly version: string }> = [
        { tag: offeredTag, version: offeredVersion },
      ];
      if (installedVersion !== null) {
        const prefix = `${source.tagPrefix}${sharedVersionPrefix(installedVersion, offeredVersion)}`;
        const tags = yield* Cache.get(tagLists, [source.repo, prefix, offeredTag].join("\n")).pipe(
          Effect.result,
        );
        if (tags._tag === "Failure") {
          return { ...base, status: tags.failure.reason, historyUrl };
        }
        inRange = versionsInRange({
          tagPrefix: source.tagPrefix,
          tags: tags.success,
          installed: installedVersion,
          offered: offeredVersion,
        });
      }
      const fetched = yield* Effect.forEach(
        inRange.slice(0, MAX_RELEASES),
        ({ tag }) =>
          Cache.get(releaseNotes, `${source.repo}\n${tag}`).pipe(
            Effect.map(Option.getOrNull),
            Effect.result,
          ),
        { concurrency: 4 },
      );
      const failures = fetched.flatMap((result) =>
        result._tag === "Failure" ? [result.failure.reason] : [],
      );
      if (failures.length === fetched.length && failures[0] !== undefined) {
        yield* Effect.logInfo("provider release notes unavailable", {
          driver,
          reason: failures[0],
        });
        return { ...base, status: failures[0], historyUrl };
      }
      let budget = MAX_TOTAL_ITEM_CHARS;
      let missing = failures.length > 0;
      const releases = fetched.map((result, index): ServerProviderReleaseNote => {
        const { tag, version } = inRange[index]!;
        const release = result._tag === "Success" ? result.success : null;
        if (release === null) missing = true;
        const items: string[] = [];
        for (const item of release?.items ?? []) {
          if (item.length > budget) break;
          budget -= item.length;
          items.push(item);
        }
        return {
          version,
          releasedAt: release?.publishedAt
            ? Option.getOrNull(
                DateTime.make(release.publishedAt).pipe(Option.map(DateTime.formatIso)),
              )
            : null,
          items,
          totalItems: release?.totalItems ?? 0,
          url: `https://github.com/${source.repo}/releases/tag/${encodeURIComponent(tag)}`,
        };
      });
      const omittedReleaseCount = Math.max(0, inRange.length - releases.length);
      const complete =
        installedVersion !== null &&
        !missing &&
        omittedReleaseCount === 0 &&
        inRange[0]?.version === offeredVersion;
      return {
        installedVersion,
        offeredVersion,
        historyUrl,
        status: complete ? ("complete" as const) : ("partial" as const),
        releases,
        omittedReleaseCount,
      };
    }),
  });
});

export const layer = Layer.effect(ProviderReleaseNotes, make()).pipe(
  Layer.provide(FetchHttpClient.layer),
);
