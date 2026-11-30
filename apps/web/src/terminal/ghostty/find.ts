export interface TerminalFindMatch {
  /** Screen row (scrollback included). */
  readonly row: number;
  readonly startColumn: number;
  /** Inclusive. */
  readonly endColumn: number;
}

export const TERMINAL_FIND_MATCH_LIMIT = 1000;

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function codePointCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * Case-insensitive plain-text matches, at most TERMINAL_FIND_MATCH_LIMIT.
 * Columns count code points, so wide (CJK) and combining characters before a
 * match shift its highlight, and matches across soft-wrapped rows are not found.
 */
export function findTerminalMatches(
  lines: readonly string[],
  startRow: number,
  query: string,
): TerminalFindMatch[] {
  if (query.length === 0) return [];
  const pattern = new RegExp(escapeRegExp(query), "giu");
  const matches: TerminalFindMatch[] = [];
  for (const [index, line] of lines.entries()) {
    for (const found of line.matchAll(pattern)) {
      if (found[0].length === 0) continue;
      const startColumn = codePointCount(line.slice(0, found.index));
      matches.push({
        row: startRow + index,
        startColumn,
        endColumn: startColumn + codePointCount(found[0]) - 1,
      });
      if (matches.length >= TERMINAL_FIND_MATCH_LIMIT) return matches;
    }
  }
  return matches;
}

function compareMatchPosition(match: TerminalFindMatch, row: number, column: number): number {
  return match.row === row ? match.startColumn - column : match.row - row;
}

/** The match after (or before) `from`, wrapping around; `from` may be a stale match. */
export function stepTerminalMatchIndex(
  matches: readonly TerminalFindMatch[],
  from: TerminalFindMatch | null,
  direction: 1 | -1,
): number {
  if (matches.length === 0) return -1;
  if (from === null) return direction === 1 ? 0 : matches.length - 1;
  if (direction === 1) {
    const next = matches.findIndex(
      (match) => compareMatchPosition(match, from.row, from.startColumn) > 0,
    );
    return next === -1 ? 0 : next;
  }
  const previous = matches.findLastIndex(
    (match) => compareMatchPosition(match, from.row, from.startColumn) < 0,
  );
  return previous === -1 ? matches.length - 1 : previous;
}

/** The first match in or below the viewport, else the nearest one above it. */
export function initialTerminalMatchIndex(
  matches: readonly TerminalFindMatch[],
  viewportTopRow: number,
): number {
  if (matches.length === 0) return -1;
  const visible = matches.findIndex((match) => match.row >= viewportTopRow);
  return visible === -1 ? matches.length - 1 : visible;
}
