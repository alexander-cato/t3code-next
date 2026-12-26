import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useOpenPrLink } from "../../lib/openPullRequestLink";

type BackgroundWorkPullRequest = NonNullable<PendingBackgroundWorkItem["pullRequest"]>;

export function BackgroundWorkPullRequestLink(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pullRequest: BackgroundWorkPullRequest;
}) {
  const open = useOpenPrLink(props.threadRef);
  const { url, label } = props.pullRequest;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="text-foreground underline underline-offset-2"
      onClick={(event) => open(event, url)}
    >
      {label}
    </a>
  );
}

export function BackgroundWorkPullRequestProgress(props: {
  readonly pullRequest: BackgroundWorkPullRequest;
}) {
  const { progress, detail } = props.pullRequest;
  if (!progress) return null;
  return (
    <div className="space-y-1 text-xs break-words">
      {progress.title && <p dir="auto">{progress.title}</p>}
      <p className="text-muted-foreground">{detail}</p>
      {progress.head && <code className="text-muted-foreground">{progress.head}</code>}
    </div>
  );
}
