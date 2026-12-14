import type { ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";

import { ComposerActivity } from "./ComposerActivity";
import { useComposerPullRequests } from "./ComposerPullRequests";
import type { ThreadNowItem } from "./ThreadNow";

export function ThreadComposerActivity({
  threadRef,
  pullRequests,
  goal,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly goal: ThreadNowItem | null;
}) {
  const prs = useComposerPullRequests(threadRef, pullRequests);
  return <ComposerActivity items={prs ? [prs] : []} goal={goal} />;
}
