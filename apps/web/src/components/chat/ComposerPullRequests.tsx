import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { useGT } from "gt-react";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { BackgroundWorkPullRequestLink } from "./BackgroundWorkPullRequest";
import {
  restoreComposerActivityFocusOnRemoval,
  type ComposerActivityItem,
} from "./ComposerActivity";

export function useComposerPullRequests(
  threadRef: ScopedThreadRef,
  links: ReadonlyArray<ThreadPullRequestLink>,
  summary?: string,
): ComposerActivityItem | null {
  const gt = useGT();
  const current = new Map<string, ThreadPullRequestLink>();
  for (const link of visibleThreadPullRequests(links)) {
    const key = threadPullRequestKeyOf(link);
    const previous = current.get(key);
    if (!previous || (link.snapshot?.syncedAt ?? "") > (previous.snapshot?.syncedAt ?? "")) {
      current.set(key, link);
    }
  }
  const open = [...current].filter(
    ([, link]) => link.snapshot === null || link.snapshot.state === "open",
  );
  if (open.length === 0) return null;
  return {
    id: "pull-requests",
    label: gt`PRs`,
    count: open.length,
    icon: <PullRequestGlyph.pullRequest />,
    title: gt`Linked pull requests`,
    summary,
    details: (
      <ul className="mt-1 max-h-32 space-y-1 overflow-y-auto border-border/50 border-t px-1 pt-1.5">
        {open.map(([key, { repository, url, number, snapshot }]) => (
          <li
            key={key}
            ref={restoreComposerActivityFocusOnRemoval}
            className="flex min-w-0 items-baseline gap-2"
          >
            <span className="shrink-0">
              <BackgroundWorkPullRequestLink
                threadRef={threadRef}
                pullRequest={{ url, number, label: `#${number}` }}
              />
            </span>
            <span dir="auto" className="min-w-0 truncate text-muted-foreground">
              {snapshot?.title ?? repository}
            </span>
          </li>
        ))}
      </ul>
    ),
  };
}
