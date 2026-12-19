export const PULL_REQUEST_FILTER_TEXT_MAX = 200;
const filterTextGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function boundPullRequestFilterText(value: string): string {
  if (value.length <= PULL_REQUEST_FILTER_TEXT_MAX) return value;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let end = 0;
  for (const { index, segment } of filterTextGraphemes.segment(value)) {
    if (index + segment.length > PULL_REQUEST_FILTER_TEXT_MAX) break;
    end = index + segment.length;
  }
  return value.slice(0, end);
}
