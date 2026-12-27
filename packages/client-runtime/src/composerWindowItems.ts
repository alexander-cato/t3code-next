import type { HostComputerUseMentionApp } from "@t3tools/contracts/hostComputerUse";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";

const BARE_APP_LIMIT = 4;
const WINDOW_LIMIT = 8;

export interface ComposerWindowItem {
  readonly id: string;
  readonly type: "window";
  readonly mentionId: string;
  readonly app: string;
  readonly title: string;
  readonly icon?: string;
  readonly label: string;
  readonly description: string;
}

const startsWord = (text: string, query: string) =>
  foldSearchQuery(text)
    .split(/[^\p{L}\p{N}]+/u)
    .some((_, index, words) => words.slice(index).join(" ").startsWith(query));

/**
 * Open windows for the `@` menu, under their app and front to back. An app's first row stands for
 * the app and names the window it uses. `named` match by app and rank above files; `titled` match
 * only by window title and rank below them.
 */
export function matchComposerWindowItems(
  apps: ReadonlyArray<HostComputerUseMentionApp>,
  rawQuery: string,
): {
  readonly named: ReadonlyArray<ComposerWindowItem>;
  readonly titled: ReadonlyArray<ComposerWindowItem>;
} {
  const query = foldSearchQuery(rawQuery)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");
  const named: ComposerWindowItem[] = [];
  const titled: ComposerWindowItem[] = [];
  if (query === "" && rawQuery.trim() !== "") return { named, titled };
  for (const app of apps) {
    const matchesApp = query === "" || startsWord(app.name, query);
    for (const [index, window] of app.windows.entries()) {
      const title = window.title.trim();
      const item = {
        id: `window:${window.mentionId}`,
        type: "window" as const,
        mentionId: window.mentionId,
        app: app.name,
        title,
        ...(app.icon === undefined ? {} : { icon: app.icon }),
      };
      if (matchesApp && index === 0) {
        named.push({ ...item, label: app.name, description: title === app.name ? "" : title });
        if (query === "") break;
      } else if (title !== "" && (matchesApp || startsWord(title, query))) {
        (matchesApp ? named : titled).push({ ...item, label: title, description: app.name });
      }
    }
  }
  return {
    named: named.slice(0, query === "" ? BARE_APP_LIMIT : WINDOW_LIMIT),
    titled: titled.slice(0, WINDOW_LIMIT),
  };
}
