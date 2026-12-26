import {
  appendPullRequestListPage,
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  nextPullRequestListInput,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestListKey,
} from "@t3tools/client-runtime/pull-request-list";
import { pullRequestHostAnswer } from "@t3tools/client-runtime/state/pull-requests";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type {
  PullRequestListEntry,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListState,
} from "@t3tools/contracts/pullRequest";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironment } from "~/state/environments";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "~/state/session";
import { useRightPanelStore } from "~/rightPanelStore";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { PullRequestListGhost } from "./PullRequestGhosts";
import { PullRequestSearchInput } from "./PullRequestListFilters";
import { STATE_TABS } from "./pullRequestListOptions";
import { boundPullRequestFilterText } from "./pullRequestFilterText";
import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowGlyph,
  PullRequestRowLines,
} from "./PullRequestListRow";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { buildPullRequestReferenceContext } from "./pullRequestDetail.logic";
import { samePullRequestListCursors } from "./pullRequestList.logic";
import { useSubmittedPullRequestQuery } from "./usePullRequestListView";

interface ProjectPullRequestsProps {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
}

export function ProjectPullRequestsPanel(props: ProjectPullRequestsProps) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = props.projectRef;
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const readDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const [state, setState] = useState<PullRequestListState>("open");
  const [query, setQuery] = useState("");
  const controls = { ...DEFAULT_PR_LIST_CONTROLS, projectId, state };
  const { sentQuery, submitQuery } = useSubmittedPullRequestQuery(
    boundPullRequestFilterText(query.trim()),
  );
  const input = pullRequestListInput(controls, sentQuery);
  const phase = environment?.connection.phase;

  if (phase !== "connected" && phase !== "connecting") {
    return (
      <PullRequestsUnavailableState
        title={gt`Pull requests unavailable`}
        error={gt`Connect to this project's environment to browse pull requests.`}
      />
    );
  }
  if (readDenied) {
    return (
      <PullRequestsUnavailableState
        title={gt`Pull requests unavailable`}
        error={gt`You don't have permission to browse this project's pull requests.`}
      />
    );
  }
  if (!canRead || phase !== "connected") return <PullRequestListGhost rows={5} />;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-border/60 border-b p-2">
        <PullRequestSearchInput
          value={query}
          label={gt`Search pull requests`}
          placeholder={gt`Search pull requests`}
          onChange={setQuery}
          onSubmit={(value) => submitQuery(boundPullRequestFilterText(value.trim()))}
        />
        <Select<PullRequestListState>
          value={state}
          onValueChange={(value) => value && setState(value)}
        >
          <SelectTrigger aria-label={gt`Pull request state`} variant="ghost">
            <SelectValue>
              {m((STATE_TABS.find((option) => option.value === state) ?? STATE_TABS[1]).label)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {STATE_TABS.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <ProjectPullRequestList
        key={JSON.stringify(input)}
        {...props}
        input={input}
        query={sentQuery}
      />
    </>
  );
}

function ProjectPullRequestList({
  input,
  query,
  ...props
}: ProjectPullRequestsProps & { input: PullRequestListInput; query: string }) {
  const gt = useGT();
  const { environmentId } = props.projectRef;
  const list = useEnvironmentQuery(pullRequestEnvironment.list({ environmentId, input }));
  const invalidate = useAtomCommand(pullRequestEnvironment.invalidate, { reportFailure: false });
  const [invalidating, setInvalidating] = useState(false);
  const refreshing = invalidating || list.isPending;
  const refresh = async () => {
    setInvalidating(true);
    await invalidate({ environmentId, input: {} });
    list.refresh();
    setInvalidating(false);
  };
  const error = list.error ?? list.data?.errors.map((item) => item.message).join("\n");
  if (list.isPending && list.data === null && !error) return <PullRequestListGhost rows={5} />;
  if (error && list.data === null) {
    return (
      <PullRequestsUnavailableState
        error={error}
        onRetry={() => void refresh()}
        refreshing={refreshing}
      />
    );
  }
  if (!list.data?.providers.length && !list.data?.entries.length) {
    return (
      <PullRequestsUnavailableState
        title={gt`Pull requests unavailable`}
        error={gt`This project has no repository configured for pull requests.`}
        onRetry={() => void refresh()}
        refreshing={refreshing}
      />
    );
  }
  return (
    list.data && (
      <ProjectPullRequestRows
        {...props}
        head={list.data}
        input={input}
        query={query}
        error={error}
        onRefresh={() => void refresh()}
        refreshing={refreshing}
      />
    )
  );
}

function ProjectPullRequestRows({
  head,
  input,
  query,
  error,
  onRefresh,
  refreshing,
  projectRef,
  threadRef,
  composerDraftTarget,
}: ProjectPullRequestsProps & {
  head: PullRequestListResult;
  input: PullRequestListInput;
  query: string;
  error: string | undefined;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const canCite = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [loaded, setLoaded] = useState(() => pullRequestListHead(null, head));
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const pages = pullRequestListHead(loaded, head);
  if (pages !== loaded) setLoaded(pages);
  const entries = filterPullRequestList(
    pages.entries,
    { ...DEFAULT_PR_LIST_CONTROLS, state: input.state, projectId },
    head.viewers,
    query,
    new Set(head.providers.filter((provider) => !provider.searchesOnHost).map(({ host }) => host)),
  );
  const continuation = nextPullRequestListInput(pages, input);
  const loadMore = async () => {
    if (!continuation || loadingMore) return;
    setLoadingMore(true);
    const result = await executeAtomQuery(
      appAtomRegistry,
      pullRequestHostAnswer(pullRequestEnvironment.list({ environmentId, input: continuation })),
      { reportFailure: false, refresh: pageError !== null },
    );
    setLoadingMore(false);
    if (AsyncResult.isFailure(result)) {
      setPageError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    const page = result.value;
    const sameCursor =
      continuation.cursors !== undefined &&
      samePullRequestListCursors(
        { [environmentId]: page.nextCursors },
        { [environmentId]: continuation.cursors },
      );
    if (!sameCursor || page.entries.length > 0) {
      setLoaded((previous) =>
        previous.nextCursors === pages.nextCursors &&
        previous.limit === pages.limit &&
        previous.truncated === pages.truncated
          ? appendPullRequestListPage(previous, page, continuation)
          : previous,
      );
    }
    setPageError(
      page.errors.map((item) => item.message).join("\n") ||
        (sameCursor ? gt`Couldn't advance the list. Try again.` : null),
    );
  };
  const openPullRequest = (entry: PullRequestListEntry) => {
    useRightPanelStore.getState().openPullRequest(threadRef, {
      projectId,
      host: entry.host,
      repository: entry.repository,
      number: entry.number,
      url: entry.url,
      returnToProjectList: true,
    });
  };
  const cite = (entry: PullRequestListEntry) => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    useComposerDraftStore
      .getState()
      .addReviewComment(composerDraftTarget, buildPullRequestReferenceContext(entry), {
        insertAtCaret: false,
      });
    toastManager.add({ type: "success", title: gt`Added to the composer` });
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={refreshing || loadingMore}>
      {error ? (
        <p role="status" className="px-3 py-2 text-muted-foreground text-xs">
          {error}
        </p>
      ) : null}
      {entries.length > 0 ? (
        <ul className="divide-y divide-border/60">
          {entries.map((entry) => (
            <li key={pullRequestListKey(entry)} className="flex items-center gap-1 pe-2">
              <button
                type="button"
                className={`flex items-center gap-2 text-left hover:bg-accent/50 ${PULL_REQUEST_PAGE_ROW_CLASS}`}
                onClick={() => openPullRequest(entry)}
              >
                <PullRequestRowGlyph state={entry.state} isDraft={entry.isDraft} />
                <PullRequestRowLines
                  number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>#{entry.number}</span>}
                  title={entry.title}
                  meta={<span className="truncate">{entry.repository}</span>}
                />
              </button>
              {canCite ? (
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt`Add ${{ pullRequest: `${entry.repository} #${entry.number}` }} to chat`}
                  onClick={() => cite(entry)}
                >
                  <T>Add to chat</T>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-3 py-6 text-center text-muted-foreground text-sm">
          {query || input.state !== "all" ? gt`Nothing under these filters` : gt`No pull requests`}
        </p>
      )}
      {pageError ? (
        <p role="status" className="px-3 py-2 text-muted-foreground text-xs">
          {pageError}
        </p>
      ) : null}
      <div className="flex flex-wrap justify-center gap-2 px-2 py-3">
        {continuation ? (
          <Button
            size="sm"
            variant="outline"
            disabled={loadingMore || refreshing}
            onClick={() => void loadMore()}
          >
            {loadingMore ? gt`Loading more` : gt`Load more pull requests`}
          </Button>
        ) : null}
        {entries.length === 0 || error || pageError ? (
          <Button
            size="sm"
            variant="outline"
            disabled={refreshing || loadingMore}
            onClick={onRefresh}
          >
            <T>Check again</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
