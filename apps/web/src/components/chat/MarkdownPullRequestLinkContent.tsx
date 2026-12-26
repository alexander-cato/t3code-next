import {
  pullRequestReferenceKey,
  threadPullRequestKeysEqual,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useLinkedThreadPullRequestSummary } from "~/state/pullRequests";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";

export function MarkdownPullRequestLinkContent({
  environmentId,
  projectId,
  identity,
  fallback,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly identity: ThreadPullRequestKey & { readonly authority?: string };
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}) {
  const messages = useMessages();
  const summary = useLinkedThreadPullRequestSummary(environmentId, projectId, {
    host: identity.authority ?? identity.host,
    repository: identity.repository,
    number: identity.number,
  });
  const storedIdentity = summary ? pullRequestReferenceKey(summary.url) : null;
  if (!summary || !storedIdentity || !threadPullRequestKeysEqual(identity, storedIdentity)) {
    return fallback;
  }

  const { Icon, label, toneClassName } = resolvePullRequestState(
    { state: summary.state, isDraft: summary.isDraft ?? false },
    messages,
  );
  return (
    <>
      <Icon
        aria-hidden
        className={cn("me-[0.25em] inline-block size-[0.9em] align-[-0.1em]", toneClassName)}
      />
      {children}
      <span className="sr-only"> ({label})</span>
    </>
  );
}
