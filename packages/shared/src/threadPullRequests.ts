import * as DateTime from "effect/DateTime";
import type { PullRequestChecksState, PullRequestState } from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestWatch,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";

import { parseUrl } from "./url.ts";

function pullRequestSnapshotEndsWatch(
  snapshot: { readonly state: PullRequestState; readonly syncedAt?: string | undefined } | null,
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      (snapshot.syncedAt === undefined ||
        DateTime.isGreaterThanOrEqualTo(
          DateTime.makeUnsafe(snapshot.syncedAt),
          DateTime.makeUnsafe(watchStartedAt),
        )))
  );
}

export function isActivePullRequestWatch(link: ThreadPullRequestLink): boolean {
  return (
    link.watch !== undefined &&
    link.source !== "stack-dismissed" &&
    !pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

export function hasCurrentWorkflowApproval(watch: ThreadPullRequestWatch | undefined): boolean {
  return (
    !!watch?.awaitingApproval?.length &&
    watch.approvalObserved !== false &&
    (!watch.readIssue ||
      (watch.readIssue === "incomplete" &&
        (watch.approvalObserved === true || watch.viewerCanApproveWorkflows === true)))
  );
}

/** A push or rerun reopened the checks, and no complete read has answered since. */
export function awaitsChecksConfirmation(
  watch: Pick<ThreadPullRequestWatch, "checksInvalidatedAt" | "checksUpdatedAt">,
): boolean {
  return (
    watch.checksInvalidatedAt !== undefined &&
    (!watch.checksUpdatedAt ||
      Date.parse(watch.checksUpdatedAt) <= Date.parse(watch.checksInvalidatedAt))
  );
}

/** Every check was read and finished; only whether workflows await approval is unknown. */
export function hasUnknownWorkflowApproval(watch: ThreadPullRequestWatch | undefined): boolean {
  return (
    watch?.readIssue === "incomplete" &&
    watch.checksUpdatedAt !== undefined &&
    !awaitsChecksConfirmation(watch) &&
    watch.checksPending === false &&
    (watch.lastCompleteChecksState === "passing" || watch.lastCompleteChecksState === "failing")
  );
}

export function hasUnresolvedPullRequestChecks(link: ThreadPullRequestLink): boolean {
  const evidence = link.watch ?? link.endedWatch;
  if (!evidence) return false;
  return (
    (evidence.checksPending === true && evidence.readIssue !== undefined) ||
    awaitsChecksConfirmation(evidence)
  );
}

/** The host stopped reporting checks this head had. Never a pass, whatever the summary says. */
export function pullRequestChecksUnreported(link: ThreadPullRequestLink): boolean {
  if (link.watch) return link.watch.checksUnreported === true;
  const { endedWatch, snapshot } = link;
  if (endedWatch?.checksUnreported !== true) return false;
  // Nothing refreshes an ended watch, so a newer summary replaces it. A pass cannot: the summary
  // does not name the commit it describes.
  return !(
    (snapshot?.checksState === "failing" || snapshot?.checksState === "pending") &&
    endedWatch.checksUpdatedAt !== undefined &&
    Date.parse(snapshot.syncedAt) > Date.parse(endedWatch.checksUpdatedAt)
  );
}

/** The summary's CI, unless a later complete watch read says otherwise. */
export function currentPullRequestChecksState(
  link: ThreadPullRequestLink,
): PullRequestChecksState | null | undefined {
  if (pullRequestChecksUnreported(link)) return null;
  const summary = link.snapshot?.checksState;
  const evidence = link.watch ?? link.endedWatch;
  const state = evidence?.lastCompleteChecksState;
  if (!link.snapshot || !evidence?.checksUpdatedAt || !state || state === summary) return summary;
  if (hasUnresolvedPullRequestChecks(link)) return summary;
  const readAt = Date.parse(evidence.checksUpdatedAt);
  if (summary != null && readAt <= Date.parse(link.snapshot.syncedAt)) return summary;
  // Nothing refreshes an ended watch, so it can withdraw a pass but never grant one.
  if (!link.watch) return summary === "passing" ? (state === "failing" ? state : null) : summary;
  if (hasUnknownWorkflowApproval(evidence)) return state === "failing" ? state : summary;
  // A rewatch inherits its last read. Only a read of its own counts.
  return evidence.readIssue || readAt <= Date.parse(evidence.startedAt) ? summary : state;
}

/** Tombstones prevent sync from re-adding hidden members. */
export function visibleThreadPullRequests(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  const isVisible = (link: ThreadPullRequestLink) => link.source !== "stack-dismissed";
  // Keep the caller's array when nothing is dismissed, so memoized consumers stay stable.
  return links.every(isVisible) ? links : links.filter(isVisible);
}

export function threadPullRequestUpdatedAtMs(link: ThreadPullRequestLink): number {
  const value = link.snapshot?.updatedAt ?? link.linkedAt;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

export interface ThreadSearchPullRequest {
  readonly number: number;
  readonly title: string | null;
  /** `owner/repo#123` and the pull request URL, matched only by a whole query. */
  readonly references: ReadonlyArray<string>;
}

const SEARCHED_PULL_REQUEST_TITLES = 3;

/** Pull requests thread search matches by number, title, and reference. */
export function threadSearchPullRequests(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): ThreadSearchPullRequest[] {
  const entry = (
    link: Pick<ThreadLinkedPullRequest, "number" | "repository" | "url">,
    title: string | null,
  ): ThreadSearchPullRequest => ({
    number: link.number,
    title,
    references: [`${link.repository}#${link.number}`, link.url],
  });
  const branch = thread.branchPullRequest ? [entry(thread.branchPullRequest, null)] : [];
  if (thread.pullRequests !== undefined && thread.pullRequests.length > 0) {
    // Every pull request matches by number and link, but only the newest few
    // by title: a triage thread linked to dozens would match almost any word.
    const newestFirst = visibleThreadPullRequests(thread.pullRequests)
      .map((link, index) => ({ link, index, updatedAt: threadPullRequestUpdatedAtMs(link) }))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.index - right.index);
    // The synced link carries the title, so the same PR from the branch would only shadow it.
    // Match by identity, since a link can be a comment or files-tab URL; only the URL names the
    // host, and another forge can share the repository path and number.
    const branchPullRequest = thread.branchPullRequest;
    const branchHost = branchPullRequest && parseUrl(branchPullRequest.url)?.host;
    const branchLink =
      branchPullRequest && branchHost
        ? thread.pullRequests.find(
            (link) =>
              link.number === branchPullRequest.number &&
              link.repository.toLowerCase() === branchPullRequest.repository.toLowerCase() &&
              parseUrl(link.url)?.host === branchHost,
          )
        : undefined;
    return (branchLink ? [] : branch).concat(
      newestFirst.map(({ link }, index) => {
        const title = index < SEARCHED_PULL_REQUEST_TITLES ? link.snapshot?.title : null;
        const result = entry(link, title ?? null);
        return branchPullRequest && link === branchLink && link.url !== branchPullRequest.url
          ? { ...result, references: [...result.references, branchPullRequest.url] }
          : result;
      }),
    );
  }
  return thread.linkedPullRequest ? branch.concat(entry(thread.linkedPullRequest, null)) : branch;
}

export function threadPullRequestSearchTerms(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): string[] {
  return threadSearchPullRequests(thread).flatMap((pullRequest) => [
    `#${pullRequest.number}`,
    ...pullRequest.references,
    ...(pullRequest.title ? [pullRequest.title] : []),
  ]);
}
