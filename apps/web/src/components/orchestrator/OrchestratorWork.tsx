import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  selectWorkDependencies,
  workBranches,
  WAITING_ON,
  type WorkBranch,
  type WorkWait,
  matchesOrchestratorWork,
  orchestratorDeliveryLabel,
  orchestratorWorkLabel,
  uniqueOrchestratorHistory,
  type OrchestratorWorkItem,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isGlobalOrchestratorThreadId,
  type OrchestratorHistoryItem,
} from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  CircleArrowUpIcon,
  CircleDotIcon,
  CircleXIcon,
  ClockIcon,
  ListOrderedIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { orchestratorEnvironment, useOrchestratorWork } from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { openOrchestratorChatLink, RelativeTime } from "./OrchestratorChats";
import { TaskEvidence, UnarchiveTaskButton, useUnarchiveTask } from "./TaskDetails";

/** Everything an orchestrator finished, searchable. Open work is the Work view's. */
export function OrchestratorWork({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { items: work } = useOrchestratorWork(threadRef);
  const gt = useGT();
  const live = useEnvironmentShellStatus(threadRef.environmentId) === "live";
  const projects = useProjects();
  const titles = new Map(
    projects
      .filter((project) => project.environmentId === threadRef.environmentId)
      .map((project) => [project.id, project.title]),
  );
  return (
    <div className="grid grid-cols-1 gap-3 p-2">
      {!live ? (
        <p
          role="status"
          className="px-2 pt-1 text-muted-foreground text-xs"
        >{gt`Not connected. This is the last known state.`}</p>
      ) : null}
      <History threadRef={threadRef} work={work} titles={titles} live={live} />
    </div>
  );
}

export function WorkDependencies({
  hostRef,
  onNavigate,
  ...root
}: WorkWait & {
  readonly hostRef: ScopedThreadRef | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const m = useMessages();
  const read = useEnvironmentScope(root.environmentId, AuthOrchestrationReadScope);
  const canWrite = useEnvironmentScope(root.environmentId, AuthSourceControlWriteScope);
  const index = useAtomValue(
    orchestratorEnvironment.workDependenciesAtom(root.environmentId),
    (value) => (read ? selectWorkDependencies(value, root) : null),
  );
  const [expanded, setExpanded] = useState<readonly ThreadId[]>([]);
  if (!read || !index || (hostRef && hostRef.environmentId !== root.environmentId)) return null;
  const branches = workBranches(index, root, expanded, canWrite, m);
  if (!branches.length) return null;

  function list(rows: readonly WorkBranch[], depth: number): ReactNode {
    return (
      <ul className="min-w-0" aria-label={m(WAITING_ON)}>
        {rows.map(({ id, target, title, state, status, toggle, children, launched }, i) => {
          const Icon =
            state === "needs-you"
              ? CircleAlertIcon
              : state === "blocked" || state === "stopped"
                ? CircleXIcon
                : state === "working"
                  ? CircleDotIcon
                  : state === "ready"
                    ? CircleArrowUpIcon
                    : state === "queued"
                      ? ListOrderedIcon
                      : ClockIcon;
          const label = (
            <>
              <Icon
                aria-hidden
                className={cn(
                  "mt-0.5 size-3.5 shrink-0",
                  state === "blocked" || state === "stopped"
                    ? "text-destructive-foreground"
                    : state === "needs-you"
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                )}
              />
              <span className="min-w-0 flex-1 wrap-anywhere">
                <bdi
                  className={
                    target
                      ? "underline decoration-muted-foreground/50 underline-offset-2"
                      : undefined
                  }
                >
                  {title}
                </bdi>{" "}
                <span className="text-muted-foreground">{status}</span>
              </span>
            </>
          );
          const row = "flex min-w-0 flex-1 items-start gap-1.5 rounded-sm py-1 text-start";
          return (
            <li key={id} className="relative min-w-0 ps-4">
              <span
                aria-hidden
                className="absolute start-1 top-0 h-3.5 w-2 rounded-es border-s border-b border-muted-foreground/50"
              />
              {i + 1 < rows.length && (
                <span
                  aria-hidden
                  className="absolute start-1 top-3 bottom-0 border-s border-muted-foreground/50"
                />
              )}
              <div className="flex items-start gap-1">
                {target ? (
                  <Link
                    className={cn(
                      row,
                      "hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    )}
                    aria-label={m(msg`Open prerequisite ${{ title }}`)}
                    aria-description={status}
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(target)}
                    onClick={(event) => {
                      if (hostRef) {
                        openOrchestratorChatLink(event, hostRef, target, launched);
                        return;
                      }
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;
                      onNavigate?.();
                    }}
                  >
                    {label}
                  </Link>
                ) : (
                  <span className={row}>{label}</span>
                )}
                {toggle && (
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={toggle.label}
                    aria-expanded={children.length > 0}
                    onClick={() => setExpanded(toggle.path)}
                  >
                    <ChevronDownIcon
                      aria-hidden
                      className={children.length ? "rotate-180" : undefined}
                    />
                  </Button>
                )}
              </div>
              {children.length > 0 && (
                <div className={depth >= 3 ? "-ms-4" : undefined}>{list(children, depth + 1)}</div>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="mt-1 min-w-0 text-xs leading-5">
      <span className="font-medium text-muted-foreground">{m(WAITING_ON)}</span>
      {list(branches, 0)}
    </div>
  );
}

interface HistoryProps {
  readonly threadRef: ScopedThreadRef;
  readonly work: readonly OrchestratorWorkItem[];
  readonly titles: ReadonlyMap<ProjectId, string>;
  readonly live: boolean;
}

function History(props: HistoryProps) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const term = useDebouncedValue(query.trim(), 180);
  const label = gt`Search history`;
  return (
    <div className="grid grid-cols-1 gap-2">
      <div className="sticky top-0 z-10 bg-background p-1">
        <Input
          autoFocus
          type="search"
          size="sm"
          aria-label={label}
          placeholder={label}
          maxLength={256}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <HistoryResults key={term} {...props} query={term} />
    </div>
  );
}

function HistoryResults({
  threadRef,
  work,
  titles,
  query,
  live: connected,
}: HistoryProps & { readonly query: string }) {
  const gt = useGT();
  const m = useMessages();
  const [page, setPage] = useState<{
    offset: number;
    previous: readonly OrchestratorHistoryItem[];
  }>({
    offset: 0,
    previous: [],
  });
  const [limit, setLimit] = useState(40);
  const { environmentId, threadId } = threadRef;
  const { data, isPending, error, refresh } = useEnvironmentQuery(
    connected
      ? orchestratorEnvironment.history({
          environmentId,
          input: { orchestratorThreadId: threadId, query, offset: page.offset },
        })
      : null,
    m,
  );
  const unarchive = useUnarchiveTask(environmentId);
  const history = [...page.previous, ...(data?.items ?? [])];
  const results = uniqueOrchestratorHistory(work, history);
  const launched = new Set(
    history.filter((item) => item.addedBy === "orchestrator").map((item) => item.threadId),
  );
  const current = new Map<OrchestratorHistoryItem["threadId"], OrchestratorWorkItem>();
  // Unfetched pages may still contain rows newer than the tail of the local cache.
  const through =
    data?.nextOffset != null
      ? data.items.at(-1)?.updatedAt
      : !data && isPending
        ? page.previous.at(-1)?.updatedAt
        : undefined;
  for (const item of work) {
    if (item.section !== "history" || (through && item.updatedAt < through)) continue;
    const projectTitle = isGlobalOrchestratorThreadId(item.chat.id)
      ? undefined
      : titles.get(item.projectId);
    if (matchesOrchestratorWork(item, query, { projectTitle, m })) {
      current.set(item.chat.id, item);
      results.push({
        title: item.chat.title,
        projectId: item.projectId,
        threadId: item.chat.id,
        updatedAt: item.updatedAt,
        ...(item.task ? { task: item.task } : {}),
      });
    }
  }
  const ordered = results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <>
      <ul className="grid grid-cols-1 divide-y divide-border/60">
        {ordered.slice(0, limit).map((item) => {
          const live = current.get(item.threadId);
          const delivery = orchestratorDeliveryLabel(live ?? item, m);
          const status =
            live && (live.state === "blocked" || !delivery) ? orchestratorWorkLabel(live, m) : null;
          const project = isGlobalOrchestratorThreadId(item.threadId)
            ? null
            : titles.get(item.projectId);
          const ref = scopeThreadRef(environmentId, item.threadId);
          return (
            <li key={item.threadId} className="grid gap-1 px-2 py-2">
              {item.archived ? (
                <div className="flex items-start justify-between gap-1">
                  <span dir="auto" className="wrap-anywhere text-sm">
                    {item.title}
                  </span>
                  <UnarchiveTaskButton action={unarchive} title={item.title} threadRef={ref} />
                </div>
              ) : (
                <Link
                  dir="auto"
                  className="wrap-anywhere text-sm hover:underline"
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(ref)}
                  onClick={(event) =>
                    openOrchestratorChatLink(event, threadRef, ref, launched.has(item.threadId))
                  }
                >
                  {item.title}
                </Link>
              )}
              <span className="flex justify-between gap-2 text-xs text-muted-foreground">
                <span className="wrap-anywhere">
                  {[project, item.archived ? gt`Archived` : null, status, delivery]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span className="shrink-0">
                  <RelativeTime at={item.updatedAt} />
                </span>
              </span>
              {item.task ? <TaskEvidence task={item.task} /> : null}
            </li>
          );
        })}
      </ul>
      {error ? (
        <div role="alert" className="space-y-2 text-destructive-foreground text-sm">
          <p>{error}</p>
          <Button size="xs" variant="outline" onClick={refresh}>{gt`Retry`}</Button>
        </div>
      ) : isPending ? (
        <div className="grid justify-center p-2">
          <Spinner />
        </div>
      ) : ordered.length === 0 && connected && data?.nextOffset == null ? (
        <p className="p-4 text-center text-muted-foreground text-sm">
          {query ? gt`No results found.` : gt`Finished work shows here.`}
        </p>
      ) : null}
      {ordered.length > limit || data?.nextOffset != null ? (
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => {
            if (ordered.length <= limit && data?.nextOffset != null) {
              setPage({ offset: data.nextOffset, previous: [...page.previous, ...data.items] });
            }
            setLimit(limit + 40);
          }}
        >
          {gt`Load more`}
        </Button>
      ) : null}
    </>
  );
}
