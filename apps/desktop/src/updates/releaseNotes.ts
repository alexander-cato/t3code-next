import type { DesktopUpdateChannel, DesktopUpdateReleaseNote } from "@t3tools/contracts/ipc";

import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

export type ReleaseNoteChangeKind = "new" | "fixes" | "performance" | "other";

export interface ReleaseNoteChange {
  readonly text: string;
  readonly sha?: string | undefined;
  readonly pullRequest?: string | undefined;
  readonly kind?: ReleaseNoteChangeKind | undefined;
}

export interface VersionedReleaseNotes {
  readonly version: string;
  readonly note?: string | null | undefined;
  readonly changes?: ReadonlyArray<ReleaseNoteChange> | undefined;
  readonly releasedAt?: string | undefined;
}

function isVersionedReleaseNotes(value: unknown): value is VersionedReleaseNotes {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    readonly version?: unknown;
    readonly note?: unknown;
    readonly changes?: unknown;
    readonly releasedAt?: unknown;
  };
  return (
    typeof candidate.version === "string" &&
    (typeof candidate.note === "string" ||
      candidate.note === null ||
      candidate.note === undefined) &&
    (candidate.releasedAt === undefined || typeof candidate.releasedAt === "string") &&
    (candidate.changes === undefined ||
      (Array.isArray(candidate.changes) &&
        candidate.changes.every(
          (item: unknown) =>
            typeof item === "object" &&
            item !== null &&
            "text" in item &&
            typeof item.text === "string" &&
            (!("sha" in item) || typeof item.sha === "string") &&
            (!("pullRequest" in item) || typeof item.pullRequest === "string") &&
            (!("kind" in item) ||
              (typeof item.kind === "string" &&
                ["new", "fixes", "performance", "other"].includes(item.kind))),
        )))
  );
}

const HTML_ENTITY_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["nbsp", " "],
  ["quot", '"'],
]);

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return `&${entity};`;
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntity(entity: string): string {
  const named = HTML_ENTITY_REPLACEMENTS.get(entity);
  if (named) return named;
  if (entity.startsWith("#x")) {
    return decodeCodePoint(Number.parseInt(entity.slice(2), 16), entity);
  }
  if (entity.startsWith("#")) {
    return decodeCodePoint(Number.parseInt(entity.slice(1), 10), entity);
  }
  return `&${entity};`;
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) =>
    decodeHtmlEntity(entity),
  );
}

const ATTRIBUTION_TAIL = /\s+by\s+@[-\w[\]]+\s+in\s+(?:https?:\/\/\S+\/pull\/\d+\S*|#\d+)[.!]?$/i;
const CONVENTIONAL_PREFIX =
  /^(?:feat|fix|perf|refactor|docs|chore|build|ci|test|style)(?:\([^)]*\))?!?:\s*/i;
const REVERT_PREFIX = /^revert(?:\([^)]*\))?!?:\s*/i;
const BOLD_LEAD = /^\*\*[^*]+\*\*:?\s*/;
const CONVENTIONAL_TYPE = /^(\w+)(?:\([^)]*\))?!?:/;
const SOURCE_LABEL = /^(?:CCode|T3 Code \(Upstream\)):\s*/i;

const CHANGE_KIND_ORDER = ["new", "fixes", "performance", "other"] as const;
const HEADING_KINDS: ReadonlyArray<readonly [RegExp, ReleaseNoteChangeKind]> = [
  [/^(?:new|features?)$/i, "new"],
  [/^(?:bug ?)?fix(?:es)?$/i, "fixes"],
  [/^performance$/i, "performance"],
  [/^(?:other|maintenance|misc)(?:\s+changes?)?$/i, "other"],
];

function kindOfHeading(heading: string): ReleaseNoteChangeKind | undefined {
  return HEADING_KINDS.find(([pattern]) => pattern.test(heading.trim()))?.[1];
}

// The group is read before displayChangeText strips the conventional prefix.
function changeKindOf(text: string): ReleaseNoteChangeKind {
  const subject = text.trim().replace(BOLD_LEAD, "").replace(SOURCE_LABEL, "");
  const type = CONVENTIONAL_TYPE.exec(subject)?.[1]?.toLowerCase();
  return type === "feat"
    ? "new"
    : type === "fix"
      ? "fixes"
      : type === "perf"
        ? "performance"
        : "other";
}

function linkedPullRequest(text: string): string | undefined {
  const pullUrl = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/i;
  const attribution = text.split(/\sby\s+(?:<a\b[^>]*>)?@[-\w[\]]+(?:<\/a>)?\s+in\s+/i).at(-1);
  const link = pullUrl.exec(attribution ?? "") ?? pullUrl.exec(text);
  return link ? `pr:${link[1]?.toLowerCase()}#${link[2]}` : undefined;
}

interface NoteLine extends ReleaseNoteChange {
  readonly pullRequest?: string | undefined;
}

function releaseNoteLines(input: string, keepBold = false): ReadonlyArray<NoteLine> {
  return input
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level: string) => `\n${"#".repeat(Number(level))} `)
    .replace(/<\/(?:p|div|li|h[1-6]|ul|ol|blockquote)>/gi, "\n")
    .split("\n")
    .map((line) => {
      const markdown = decodeHtmlEntities(
        line
          .replace(/<\/?(?:strong|b)\b[^>]*>/gi, "**")
          .replace(/<(?=[a-z!/])[^>]*>/gi, " ")
          .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"),
      );
      return {
        text: keepBold ? markdown : markdown.replace(/\*\*([^*]+)\*\*/g, "$1"),
        pullRequest: linkedPullRequest(line),
      };
    });
}

function normalizeReleaseNoteLine(line: string): string {
  return line
    .toLowerCase()
    .replace(/[*_`#]/g, "")
    .trim();
}

function isIgnoredReleaseNoteLine(line: string): boolean {
  const normalized = normalizeReleaseNoteLine(line);
  return (
    normalized === "" ||
    normalized === "what's changed" ||
    normalized === "whats changed" ||
    normalized.startsWith("compare: ") ||
    normalized.includes("/compare/") ||
    // The feed's HTML footer loses its compare URL, leaving only the range.
    /^full changelog: \S+\.\.\.\S+$/.test(normalized)
  );
}

type ExtractedReleaseNoteItems = Pick<DesktopUpdateReleaseNote, "intro" | "stats" | "footer"> & {
  readonly changes: ReadonlyArray<NoteLine>;
};

/** Older generated notes have a highlights paragraph followed by a separate list of fixes. */
function extractReleaseNoteSummary(summary: string): ExtractedReleaseNoteItems {
  let stats: string | undefined;
  let footer: string | undefined;
  let sectionKind: ReleaseNoteChangeKind | undefined;
  const intro: string[] = [];
  const changes: NoteLine[] = [];
  for (const { text, pullRequest } of releaseNoteLines(summary, true)) {
    const line = text.trim().replace(/\s+/g, " ");
    const plain = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    if (/^### Plus \d+ more /.test(plain)) {
      footer = plain.slice(4);
      continue;
    }
    if (plain === "") continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(plain);
    if (heading) {
      sectionKind = kindOfHeading(heading[1] ?? "");
      continue;
    }
    if (stats === undefined && /^v\S+ · /.test(plain)) {
      stats = plain.slice(plain.indexOf(" · ") + 3);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      changes.push({ text: line.replace(/^[-*]\s+/, ""), pullRequest, kind: sectionKind });
    } else {
      intro.push(plain);
    }
  }
  return {
    changes,
    ...(intro.length > 0 ? { intro: intro.join(" ") } : {}),
    ...(stats ? { stats } : {}),
    ...(footer ? { footer } : {}),
  };
}

function extractChangeList(note: string): ExtractedReleaseNoteItems {
  let sectionKind: ReleaseNoteChangeKind | undefined;
  const changes: NoteLine[] = [];
  for (const { text, pullRequest } of releaseNoteLines(note)) {
    const item = text
      .trim()
      .replace(/^[-*]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/\s+/g, " ");
    const normalized = normalizeReleaseNoteLine(item);
    if (normalized === "new contributors" || normalized === "full changelog") break;
    const heading = /^#{1,6}\s+(.+)$/.exec(item);
    if (heading) {
      sectionKind = kindOfHeading(heading[1] ?? "");
      continue;
    }
    if (isIgnoredReleaseNoteLine(item)) continue;
    changes.push({ text: item, pullRequest, kind: sectionKind });
  }
  // Headed notes declare their own order; flat notes read oldest-first upstream.
  const grouped = changes.some(({ kind }) => kind !== undefined);
  return { changes: grouped ? changes : changes.toReversed() };
}

function extractReleaseNoteItems(note: string | null | undefined): ExtractedReleaseNoteItems {
  if (!note) return { changes: [] };

  const folded = /<details>\s*<summary>\s*Full changelog\s*<\/summary>/i.exec(note);
  if (!folded) return extractChangeList(note);
  const fullStart = folded.index + folded[0].length;
  const fullEnd = note.toLowerCase().indexOf("</details>", fullStart);
  const full = fullEnd === -1 ? "" : note.slice(fullStart, fullEnd);
  // CCode folds links to source comparisons here. Upstream folds the actual list of changes.
  return /(?:^|\n)\s*#{1,6}\s+What'?s Changed\b/i.test(full)
    ? extractChangeList(full)
    : extractReleaseNoteSummary(note.slice(0, folded.index));
}

function changeKey(item: string): string {
  return normalizeReleaseNoteLine(
    item
      .replace(/\*\*/g, "")
      .replace(/^(?:CCode|T3 Code \(Upstream\)):\s*/i, "")
      .replace(ATTRIBUTION_TAIL, "")
      .replace(/\s*\((?:#\d+(?:,\s*)?)+\)\.?$/, "")
      .replace(REVERT_PREFIX, "Revert ")
      .replace(CONVENTIONAL_PREFIX, "")
      .replace(/[.!]$/, ""),
  );
}

// Compare-sourced entries carry raw commit subjects; authored notes carry curated bullets.
function displayChangeText(item: string): string {
  const text = item
    .replace(ATTRIBUTION_TAIL, "")
    .replace(/\s*\((?:#\d+(?:,\s*)?)+\)\.?$/, "")
    .replace(REVERT_PREFIX, "Revert ")
    .replace(CONVENTIONAL_PREFIX, "");
  const lead = BOLD_LEAD.exec(text)?.[0].length ?? 0;
  return text.slice(0, lead) + text.charAt(lead).toUpperCase() + text.slice(lead + 1);
}

function changeIdentity(change: NoteLine, repository: string | undefined): string | undefined {
  const link = change.pullRequest ?? linkedPullRequest(change.text);
  if (link !== undefined) return link;
  const number = /(?:\(#(\d+)\)|\sby\s+@[-\w[\]]+ in #(\d+))[.!]?$/.exec(change.text);
  const pullRequest = number?.[1] ?? number?.[2];
  if (pullRequest !== undefined) return `pr:${repository?.toLowerCase() ?? ""}#${pullRequest}`;
  return change.sha ? `commit:${change.sha}` : undefined;
}

// The update feed dates only the offered version; prerelease versions carry their UTC build day.
const PRERELEASE_BUILD_DAY = /-(?:nightly|preview)\.(\d{4})(\d{2})(\d{2})\.\d+$/;

function resolveReleasedAt(version: string, offeredVersion: string, releaseDate?: string) {
  if (version === offeredVersion && releaseDate) return releaseDate;
  const day = PRERELEASE_BUILD_DAY.exec(version);
  return day ? `${day[1]}-${day[2]}-${day[3]}` : undefined;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Untagged notes come from the feed entry named by releaseName, which is the newest entry when the
 * offered release is not on the feed's first page. Keep them only when that entry is the offered one.
 */
export function releaseNotesOfOfferedVersion(info: {
  readonly version: string;
  readonly releaseNotes?: unknown;
  readonly releaseName?: string | null | undefined;
}): unknown {
  if (typeof info.releaseNotes !== "string" || !info.releaseName) return info.releaseNotes;
  const namesVersion = new RegExp(`(?:^|[^\\w.-])v?${escapeRegExp(info.version)}(?![\\w.-])`);
  return namesVersion.test(info.releaseName) ? info.releaseNotes : undefined;
}

export function isReleaseOnTrack(version: string, channel: DesktopUpdateChannel): boolean {
  return (
    parseSemver(version) !== null &&
    cliReleaseChannelOf(version) !== "preview" &&
    desktopUpdateChannelOf(version) === channel
  );
}

export function isVersionInUpdateRange(
  version: string,
  currentVersion: string,
  offeredVersion: string,
): boolean {
  return compareSemverVersions(currentVersion, offeredVersion) < 0
    ? compareSemverVersions(version, currentVersion) > 0 &&
        compareSemverVersions(version, offeredVersion) <= 0
    : version === offeredVersion;
}

export function normalizeDesktopUpdateReleaseNotes(
  releaseNotes: unknown,
  currentVersion: string,
  offeredVersion: string,
  channel: DesktopUpdateChannel,
  releaseDate?: string,
  repository?: string,
): ReadonlyArray<DesktopUpdateReleaseNote> {
  const rawNotes =
    typeof releaseNotes === "string"
      ? [{ version: offeredVersion, note: releaseNotes }]
      : Array.isArray(releaseNotes)
        ? releaseNotes.filter(isVersionedReleaseNotes)
        : [];
  const byVersion = new Map<string, VersionedReleaseNotes>();
  for (const entry of rawNotes) {
    if (
      (entry.note || entry.changes?.length) &&
      (entry.version === offeredVersion || isReleaseOnTrack(entry.version, channel)) &&
      isVersionInUpdateRange(entry.version, currentVersion, offeredVersion) &&
      !byVersion.has(entry.version)
    ) {
      byVersion.set(entry.version, entry);
    }
  }

  const parsed = [...byVersion.values()]
    .sort((a, b) => compareSemverVersions(a.version, b.version))
    .map((entry) => {
      const { changes: authoredChanges, ...note } = extractReleaseNoteItems(entry.note);
      const changes = entry.changes?.toReversed() ?? authoredChanges;
      const keyed = changes.map((change) => ({
        title: changeKey(change.text),
        identity: changeIdentity(change, repository),
        kind: change.kind ?? changeKindOf(change.text),
        text: change.text,
      }));
      return { entry, note, keyed };
    });

  // Titles resolve to pull-request identities across the whole range. A commit or unlinked
  // entry adopts the title's single PR identity when unambiguous; distinct PRs sharing a
  // title stay separate, while repeated commit subjects collapse to the first appearance.
  const identitiesByTitle = new Map<string, Set<string>>();
  for (const { keyed } of parsed) {
    for (const { title, identity } of keyed) {
      if (!identity?.startsWith("pr:")) continue;
      const identities = identitiesByTitle.get(title) ?? new Set<string>();
      identities.add(identity);
      identitiesByTitle.set(title, identities);
    }
  }

  const seen = new Set<string>();
  // Attribute an overlapping change to the first release in which it appeared.
  return parsed
    .flatMap(({ entry, note, keyed }) => {
      const items = keyed.flatMap(({ title, identity, kind, text }) => {
        const titleIdentities = identitiesByTitle.get(title);
        const key = identity?.startsWith("pr:")
          ? identity
          : titleIdentities?.size === 1
            ? [...titleIdentities][0]!
            : `title:${title}`;
        const duplicate = seen.has(key) || (identity !== undefined && seen.has(identity));
        seen.add(key);
        if (identity !== undefined) seen.add(identity);
        return duplicate ? [] : [{ kind, text: displayChangeText(text) }];
      });
      if (items.length === 0 && !note.intro) return [];
      const sections = CHANGE_KIND_ORDER.map((kind) => ({
        kind,
        items: items.filter((item) => item.kind === kind).map((item) => item.text),
      })).filter((section) => section.items.length > 0);
      const releasedAt =
        entry.releasedAt ?? resolveReleasedAt(entry.version, offeredVersion, releaseDate);
      return [
        {
          version: entry.version,
          ...note,
          items: items.map((item) => item.text),
          ...(sections.length > 1 ? { sections } : {}),
          totalItems: items.length + (note.intro ? 1 : 0),
          ...(releasedAt ? { releasedAt } : {}),
        },
      ];
    })
    .reverse();
}
