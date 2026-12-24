import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { savedPullRequestReferenceState } from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { environmentThreadShells } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { markdownWebLinkUrls, type MarkdownLinkEntry } from "../markdown/markdownDocument.ts";
import type { MarkdownStyleVariant } from "../markdown/markdownStyle.ts";
import { PULL_REQUEST_PRESENTATIONS } from "./composerChips.ts";
import { messageChipColor, messageTextColor } from "./threadLinkChips.logic.ts";

const EMPTY_PULL_REQUESTS: ReadonlyArray<ThreadPullRequestLink> = [];
const noPullRequests = Atom.make(EMPTY_PULL_REQUESTS);
const pullRequests = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return ref === null
    ? noPullRequests
    : Atom.make(
        (get) =>
          get(environmentThreadShells.quietThreadShellAtom(ref))?.pullRequests ??
          EMPTY_PULL_REQUESTS,
      );
});

export function usePullRequestMarkdownLinks(
  ref: ScopedThreadRef,
  text: string,
  enabled: boolean,
  variant?: MarkdownStyleVariant,
): string {
  const theme = useTheme();
  const links = useAtomValue(enabled ? pullRequests(scopedThreadKey(ref)) : noPullRequests);
  return useMemo(() => {
    if (links.length === 0) return "";
    const textColor = messageTextColor(theme, variant);
    const linkColor = flattenThemeColor(
      theme.variables["--color-md-link"],
      theme.variables["--color-screen"],
    );
    const entries: MarkdownLinkEntry[] = [];
    for (const url of markdownWebLinkUrls(text)) {
      const state = savedPullRequestReferenceState(normalizeMarkdownLinkDestination(url), links);
      if (state === null) continue;
      const { accent, icon } = PULL_REQUEST_PRESENTATIONS[state];
      entries.push({
        url,
        color: linkColor,
        icon: `context-chip-icons/${icon}.png`,
        iconTint:
          state === "draft"
            ? theme.variables["--color-foreground-muted"]
            : messageChipColor(theme, accent, textColor),
      });
    }
    return entries.length === 0 ? "" : JSON.stringify(entries);
  }, [text, links, theme, variant]);
}
