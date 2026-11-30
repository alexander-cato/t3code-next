/**
 * `[[Thread title]]` links in thread notes and daily recaps. A link names a thread by title in the
 * note's own environment, so it survives copy and paste and reads as plain text anywhere else.
 */
const WIKI_LINK = /\[\[([^[\]\n]{1,200})\]\]/g;
const FENCE = /^(?:```|~~~)/;

export interface WikiLinkTarget {
  readonly id: string;
  readonly title: string;
  readonly archivedAt?: string | null;
  readonly updatedAt?: string;
}

/** Titles compare case- and space-insensitively, without the brackets a link cannot hold. */
export function normalizeWikiTitle(title: string): string {
  return title.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The link text for a thread, with brackets that would end the link dropped. */
export function wikiLinkFor(title: string): string {
  const text = title.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  return `[[${text.length === 0 ? "Untitled" : text}]]`;
}

/** Prefers an unarchived thread, then the most recently updated, when titles repeat. */
export function resolveWikiLink<T extends WikiLinkTarget>(
  title: string,
  threads: ReadonlyArray<T>,
): T | null {
  const wanted = normalizeWikiTitle(title);
  if (wanted.length === 0) return null;
  let best: T | null = null;
  for (const thread of threads) {
    if (normalizeWikiTitle(thread.title) !== wanted) continue;
    if (best === null) {
      best = thread;
      continue;
    }
    const archived = (thread.archivedAt ?? null) !== null;
    const bestArchived = (best.archivedAt ?? null) !== null;
    if (archived !== bestArchived) {
      if (!archived) best = thread;
      continue;
    }
    if ((thread.updatedAt ?? "") > (best.updatedAt ?? "")) best = thread;
  }
  return best;
}

/** Each segment of markdown outside code, so links inside code stay literal. */
function mapOutsideCode(markdown: string, map: (text: string) => string): string {
  const lines = markdown.split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      if (FENCE.test(line.trimStart())) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .split(/(`[^`]*`)/)
        .map((part, index) => (index % 2 === 1 ? part : map(part)))
        .join("");
    })
    .join("\n");
}

/** Titles of every wiki link outside code, in order. */
export function parseWikiLinks(markdown: string): string[] {
  const titles: string[] = [];
  mapOutsideCode(markdown, (text) => {
    for (const match of text.matchAll(WIKI_LINK)) titles.push(match[1]!.trim());
    return text;
  });
  return titles;
}

/**
 * Rewrites each wiki link outside code to what `link` returns for its title, such as a thread link.
 * An unresolved link stays as written, so a reader can see what it named.
 */
export function renderWikiLinks(markdown: string, link: (title: string) => string | null): string {
  return mapOutsideCode(markdown, (text) =>
    text.replace(WIKI_LINK, (whole, rawTitle: string) => link(rawTitle.trim()) ?? whole),
  );
}

/** An unfinished `[[` before the cursor, for completing a thread title as the user types. */
export function wikiLinkQueryAt(
  text: string,
  cursor: number,
): { readonly start: number; readonly query: string } | null {
  const before = text.slice(0, cursor);
  const match = /\[\[([^[\]\n]{0,200})$/.exec(before);
  if (match === null) return null;
  return { start: match.index, query: match[1]! };
}
