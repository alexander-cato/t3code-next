import {
  readAloudSourceAtShown,
  readAloudSpeech,
  readAloudTapAtShown,
  type ReadAloudShownOptions,
} from "@t3tools/shared/read-aloud";
import type { RenderedTextChangeEvent, TextPressEvent } from "react-native-enriched-markdown";

/**
 * Where `text`, at `index` of one of the view's blocks, sits in the whole text the view shows.
 * Taps and selections report places in the block they are in, which is found first.
 */
function shownOffset(shown: RenderedTextChangeEvent, text: string, index: number) {
  const block = shown.blocks.find((entry) => shown.text.slice(entry.start, entry.end) === text);
  const start = block ? block.start : shown.text.indexOf(text);
  return start === -1 ? null : start + index;
}

/**
 * Where a tap on a reply reads from: the tapped word, or the block of a line whose tapped part
 * matches no word, such as a formula. Null when nothing on the line is read.
 */
export function readAloudTapSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  tap: TextPressEvent,
  options: ReadAloudShownOptions = {},
) {
  if (!tap.text) return null;
  const at = shownOffset(shown, tap.text, tap.index);
  return at === null ? null : readAloudTapAtShown(markdown, shown.text, at, options);
}

/** The markdown offset a selection reads from: the first word at or after its start, or null. */
export function readAloudSelectionSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  selection: { readonly text: string; readonly start: number; readonly end?: number },
  options: ReadAloudShownOptions = {},
) {
  if (!selection.text) return null;
  const { text: selectedText, start, end } = selection;
  const rawLength = end === undefined ? selectedText.length : end - start;
  // The selection offsets are relative to their block.
  const block = shown.blocks.find((entry) => {
    const from = entry.start + start;
    const to = from + rawLength;
    return to <= entry.end && shown.text.slice(from, to) === selectedText;
  });
  if (block) {
    return readAloudSourceAtShown(markdown, shown.text, block.start + start, options);
  }

  // Native menus expand link pills in the selection's text, but its indices still count each
  // attachment as one character. Expand that range too before aligning the words.
  if (end !== undefined && end > start) {
    const expanded = shown.blocks.flatMap((entry) => {
      const from = entry.start + start;
      const to = entry.start + end;
      if (to > entry.end) return [];
      const raw = shown.text.slice(from, to);
      const first = raw.indexOf("\uFFFC");
      if (first === -1) return [];
      const last = raw.lastIndexOf("\uFFFC");
      return selectedText.startsWith(raw.slice(0, first)) &&
        selectedText.endsWith(raw.slice(last + 1))
        ? [{ from, to }]
        : [];
    });
    if (expanded.length === 1) {
      const { from, to } = expanded[0]!;
      const text = shown.text.slice(0, from) + selectedText + shown.text.slice(to);
      return readAloudSourceAtShown(markdown, text, from, options);
    }
    if (expanded.length > 1) {
      const speech = readAloudSpeech(markdown, false);
      const first = speech.text.indexOf(selectedText);
      return first !== -1 && first === speech.text.lastIndexOf(selectedText)
        ? (speech.sources.slice(first, first + selectedText.length).find((offset) => offset >= 0) ??
            null)
        : null;
    }
  }
  const at = shown.text.indexOf(selectedText);
  return at === -1 ? null : readAloudSourceAtShown(markdown, shown.text, at, options);
}
