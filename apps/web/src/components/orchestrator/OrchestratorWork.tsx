import { useAtom } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  matchesOrchestratorWork,
  ORCHESTRATOR_PROGRESS_LABELS,
  ORCHESTRATOR_WORK_LABELS,
  orchestratorBlockedReason,
  orchestratorChatStatus,
  orchestratorChatStatusLabel,
  orchestratorDelivery,
  orchestratorDeliveryLabel,
  orchestratorHubHost,
  orchestratorRecentDeliveries,
  orchestratorWorkGroups,
  orchestratorWorkLabel,
  uniqueOrchestratorHistory,
  type OrchestratorWorkItem,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
  type OrchestratorHistoryItem,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useOrchestratorWork,
} from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentShellStatus } from "../../state/shell";
import { environmentThreadDetails } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AgentElapsed } from "../chat/AgentElapsed";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import {
  ChatPullRequestChip,
  OpenChatButton,
  openOrchestratorChatLink,
  OrchestratorRequestDetails,
  PeekChatButton,
  RelativeTime,
} from "./OrchestratorChats";
import { useOrchestratorOwnership } from "./OrchestratorOwnershipMark";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { TaskEvidence, UnarchiveTaskButton, useUnarchiveTask } from "./TaskDetails";
import { ChatTaskStage } from "./TaskStage";
import { chatActivityTimestamp, chatPullRequestPill } from "./orchestratorWorkspace.logic";

const RECENT_DELIVERY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 8;

const QUEUED_LABEL = msg({ context: "launches waiting for a free agent slot" })`Queued`;

type Work = ReturnType<typeof useOrchestratorWork>;

interface WorkContext {
  readonly threadRef: ScopedThreadRef;
  readonly titles: ReadonlyMap<ProjectId, string>;
}

export function OrchestratorWork({
  threadRef,
  history,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly history: boolean;
}) {
  const { items: work, queue } = useOrchestratorWork(threadRef);
  const [showActivity, setShowActivity] = useAtom(
    environmentThreadDetails.showOrchestratorActivityAtom(threadRef),
  );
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
      {history ? (
        <History threadRef={threadRef} work={work} titles={titles} live={live} />
      ) : (
        <OpenWork threadRef={threadRef} titles={titles} work={work} queue={queue} />
      )}
      <Button variant="ghost-muted" size="sm" onClick={() => setShowActivity(!showActivity)}>
        {showActivity ? gt`Hide background activity` : gt`Show background activity`}
      </Button>
    </div>
  );
}

function OpenWork({
  work,
  queue,
  ...context
}: WorkContext & { readonly work: Work["items"]; readonly queue: Work["queue"] }) {
  const gt = useGT();
  const m = useMessages();
  const groups = orchestratorWorkGroups(work);
  const progress = groups.blocked.length + groups.working.length + groups.waiting.length;
  const inProgress = progress + queue.length;
  return (
    <>
      <HostStatus threadRef={context.threadRef} />
      {groups.inbox.length > 0 ? (
        <WorkSection
          label={m(ORCHESTRATOR_WORK_LABELS.inbox)}
          count={groups.inbox.length}
          tone="attention"
        >
          <WorkRows {...context} items={groups.inbox} />
        </WorkSection>
      ) : (
        <p className="flex items-center gap-1.5 px-2 pt-1 text-muted-foreground text-xs">
          <CheckIcon aria-hidden className="size-3.5 shrink-0" />
          {gt`Nothing needs you right now.`}
        </p>
      )}
      {inProgress > 0 ? (
        <WorkSection label={m(ORCHESTRATOR_WORK_LABELS.progress)} count={inProgress}>
          {(["blocked", "working", "waiting"] as const).map((state) =>
            groups[state].length > 0 ? (
              <WorkState
                key={state}
                label={m(ORCHESTRATOR_PROGRESS_LABELS[state])}
                count={groups[state].length}
                dot={STATE_DOT[state]}
              >
                <WorkRows {...context} items={groups[state]} />
              </WorkState>
            ) : null,
          )}
          {queue.length > 0 ? (
            <WorkState label={m(QUEUED_LABEL)} count={queue.length} dot="border border-current">
              <ul className="grid grid-cols-1">
                {queue.map(({ entry, owner }) => (
                  <QueuedRow key={entry.threadId} title={entry.title} owner={owner} />
                ))}
              </ul>
            </WorkState>
          ) : null}
        </WorkSection>
      ) : null}
      {groups.ready.length > 0 ? (
        <WorkSection label={m(ORCHESTRATOR_WORK_LABELS.ready)} count={groups.ready.length}>
          <WorkRows {...context} items={groups.ready} />
        </WorkSection>
      ) : null}
      {groups.inbox.length + inProgress + groups.ready.length === 0 ? (
        <p className="px-2 text-muted-foreground text-xs">
          <T>Tell the orchestrator what you want done. It starts agents to do it.</T>
        </p>
      ) : null}
      <RecentDeliveries {...context} work={work} />
    </>
  );
}

const STATE_DOT = {
  blocked: "bg-error",
  working: "bg-info",
  waiting: "bg-muted-foreground/60",
} as const;

/** The orchestrator's own turn, apart from the work it runs. */
function HostStatus({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const host = orchestratorHubHost(useQuietThreadShell(threadRef));
  if (host === null || host.latestRun === null) return null;
  return (
    <p className="flex flex-wrap items-baseline justify-between gap-x-2 px-2 pt-1 text-xs">
      <span className="font-medium">
        <T>Orchestrator</T>
      </span>
      <span className="text-muted-foreground">
        {orchestratorChatStatusLabel(orchestratorChatStatus(host), m)}
      </span>
    </p>
  );
}

function WorkSection({
  label,
  count,
  tone = "emphasized",
  children,
}: {
  readonly label: string;
  readonly count: number;
  readonly tone?: "attention" | "emphasized";
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  return (
    <section aria-label={label}>
      <h3>
        <CollapsibleSectionHeader
          variant="panel"
          tone={tone}
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          accessory={<span className="tabular-nums">{count}</span>}
        >
          {label}
        </CollapsibleSectionHeader>
      </h3>
      {expanded ? <div className="grid grid-cols-1 gap-2">{children}</div> : null}
    </section>
  );
}

function WorkState({
  label,
  count,
  dot,
  children,
}: {
  readonly label: string;
  readonly count: number;
  readonly dot: string;
  readonly children: ReactNode;
}) {
  return (
    <div>
      <h4 className="flex items-center gap-1.5 px-2 pb-0.5 text-muted-foreground text-xs">
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot)} />
        <span>{label}</span>
        <span className="tabular-nums">{count}</span>
      </h4>
      {children}
    </div>
  );
}

function WorkRows({
  items,
  ...context
}: WorkContext & { readonly items: ReadonlyArray<OrchestratorWorkItem> }) {
  const gt = useGT();
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <ul className="grid grid-cols-1 gap-1">
      {items.slice(0, limit).map((item) => (
        <WorkRow key={item.chat.id} {...context} item={item} />
      ))}
      {items.length > limit ? (
        <li className="px-1">
          <Button size="xs" variant="ghost-muted" onClick={() => setLimit(limit + 20)}>
            {gt`Show ${{ count: items.length - limit }} more`}
          </Button>
        </li>
      ) : null}
    </ul>
  );
}

function WorkRow({
  threadRef,
  titles,
  item,
}: WorkContext & { readonly item: OrchestratorWorkItem }) {
  const gt = useGT();
  const m = useMessages();
  const { chat, task, state } = item;
  const inbox = state === "needs-you";
  const label =
    state === "blocked" ? orchestratorBlockedReason(item, m) : orchestratorWorkLabel(item, m);
  // The heading above already says so, and the request below names itself.
  const status =
    inbox || (state === "working" && label === m(ORCHESTRATOR_PROGRESS_LABELS.working))
      ? null
      : label;
  const chatStatus = orchestratorChatStatus(chat);
  const pr = chatPullRequestPill(
    chat,
    "pr" in chatStatus ? (chatStatus.pr ?? undefined) : undefined,
  );
  const delivery = task && orchestratorDelivery(task, chat, m);
  const goal =
    delivery && delivery.reached !== null
      ? gt`${{ goal: delivery.goal }} · ${{ stage: delivery.reached }} so far`
      : delivery?.goal;
  const ownChat = chat.id === threadRef.threadId;
  return (
    <li
      className={cn(
        "group/work min-w-0 rounded-lg border px-2 py-1.5",
        inbox ? "border-warning/32 bg-warning-surface" : "border-transparent hover:bg-accent/35",
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <OpenChatButton hostRef={threadRef} chatId={chat.id}>
          <span
            dir="auto"
            className={cn(
              "min-w-0 flex-1 wrap-anywhere font-medium text-foreground text-sm",
              !inbox && "line-clamp-2",
            )}
          >
            {chat.title}
          </span>
        </OpenChatButton>
        <div className="grid min-h-5 shrink-0 items-center justify-items-end">
          <span
            className={cn(
              "col-start-1 row-start-1 text-muted-foreground text-xs tabular-nums",
              !ownChat &&
                "pointer-coarse:hidden group-focus-within/work:invisible group-hover/work:invisible",
            )}
          >
            {state === "working" &&
            chat.latestRun?.status === "running" &&
            chat.latestRun.startedAt ? (
              <AgentElapsed
                agent={{
                  status: "running",
                  startedAt: chat.latestRun.startedAt,
                  completedAt: null,
                }}
                compact
              />
            ) : (
              <RelativeTime at={chatActivityTimestamp(chat)} />
            )}
          </span>
          {ownChat ? null : (
            <span className="col-start-1 row-start-1 -my-0.5 opacity-0 pointer-coarse:opacity-100 group-focus-within/work:opacity-100 group-hover/work:opacity-100">
              <PeekChatButton hostRef={threadRef} chat={chat} />
            </span>
          )}
        </div>
      </div>
      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs empty:hidden">
        <WorkProject threadRef={threadRef} titles={titles} item={item} />
        {isOrchestratorThreadId(chat.id) ? null : <ChatTaskStage chat={chat} />}
        {status === null ? null : (
          <span
            className={cn("wrap-anywhere", state === "blocked" && "text-destructive-foreground")}
          >
            {status}
          </span>
        )}
        {pr === null ? null : <ChatPullRequestChip hostRef={threadRef} pr={pr} />}
      </div>
      {inbox ? (
        <div className="mt-2">
          <OrchestratorRequestDetails hostRef={threadRef} chat={chat} primary />
        </div>
      ) : null}
      {task ? (
        <dl
          className={cn(
            "grid grid-cols-[minmax(3.25rem,auto)_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs",
            inbox ? "mt-2" : "mt-1",
          )}
        >
          <dt className="text-muted-foreground">
            {gt({ context: "label before a task's next step" })`Next`}
          </dt>
          <dd dir="auto" className="line-clamp-3 wrap-anywhere">
            {task.nextAction}
          </dd>
          {task.dependsOn?.map((id) => (
            <Dependency
              key={id}
              hostRef={threadRef}
              threadRef={scopeThreadRef(threadRef.environmentId, id)}
              launched={task.launchedDependencies?.includes(id) === true}
            />
          ))}
          <dt className="text-muted-foreground">
            {gt({ context: "label before the outcome a task must reach" })`Goal`}
          </dt>
          <dd className="min-w-0 wrap-anywhere text-muted-foreground">
            {task.evidence.length > 0 ? <TaskEvidence task={task} label={goal} /> : goal}
          </dd>
        </dl>
      ) : null}
    </li>
  );
}

/** In the global view, the project and the orchestrator that owns the work there. */
function WorkProject({
  threadRef,
  titles,
  item,
}: WorkContext & { readonly item: OrchestratorWorkItem }) {
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const { chat, projectId } = item;
  const owner = ownerByThreadKey.get(threadKey(scopeThreadRef(threadRef.environmentId, chat.id)));
  const ownership = useOrchestratorOwnership(owner?.title ?? null);
  if (!isGlobalOrchestratorThreadId(threadRef.threadId) || isGlobalOrchestratorThreadId(chat.id)) {
    return null;
  }
  const project = titles.get(projectId);
  if (project === undefined) return null;
  return owner === undefined || ownership === null ? (
    <span dir="auto" className="wrap-anywhere font-medium">
      {project}
    </span>
  ) : (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(owner)}
      dir="auto"
      title={ownership.label}
      className="wrap-anywhere rounded-sm font-medium outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {project}
    </Link>
  );
}

function QueuedRow({
  title,
  owner,
}: {
  readonly title: string;
  readonly owner: Work["queue"][number]["owner"];
}) {
  return (
    <li>
      <Link
        className="grid gap-0.5 rounded-lg px-2 py-1.5 outline-none hover:bg-accent/35 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(owner)}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          useOrchestratorPanelStore.getState().showAllChats(owner);
          useRightPanelStore.getState().open(owner, "hub");
        }}
      >
        <span dir="auto" className="line-clamp-2 wrap-anywhere text-sm">
          {title}
        </span>
        <span dir="auto" className="truncate text-muted-foreground text-xs">
          {owner.title}
        </span>
      </Link>
    </li>
  );
}

function RecentDeliveries({
  threadRef,
  titles,
  work,
}: WorkContext & { readonly work: Work["items"] }) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const recent = orchestratorRecentDeliveries(work, now - RECENT_DELIVERY_MS);
  if (recent.length === 0) return null;
  const global = isGlobalOrchestratorThreadId(threadRef.threadId);
  return (
    <WorkSection label={gt`Recently delivered`} count={recent.length}>
      <ul className="grid grid-cols-1">
        {recent.slice(0, PAGE_SIZE).map(({ item, at }) => (
          <li
            key={item.chat.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 rounded-lg px-2 py-1.5 hover:bg-accent/35"
          >
            <OpenChatButton hostRef={threadRef} chatId={item.chat.id}>
              <span dir="auto" className="line-clamp-2 wrap-anywhere text-sm">
                {item.chat.title}
              </span>
            </OpenChatButton>
            <span className="text-muted-foreground text-xs leading-5 tabular-nums">
              <RelativeTime at={at} />
            </span>
            <span className="wrap-anywhere text-muted-foreground text-xs">
              {[
                global ? titles.get(item.projectId) : null,
                orchestratorDeliveryLabel(item, m) ?? orchestratorWorkLabel(item, m),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      <div className="px-1">
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => useOrchestratorPanelStore.getState().setView(threadRef, "history")}
        >{gt`Show all history`}</Button>
      </div>
    </WorkSection>
  );
}

function Dependency({
  hostRef,
  threadRef,
  launched,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly threadRef: ScopedThreadRef;
  readonly launched: boolean;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) return null;
  return (
    <>
      <dt className="text-muted-foreground">
        {gt({ context: "label before another task this one depends on" })`Waits for`}
      </dt>
      <dd className="min-w-0">
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(threadRef)}
          onClick={(event) => openOrchestratorChatLink(event, hostRef, threadRef, launched)}
          dir="auto"
          className="line-clamp-2 wrap-anywhere underline underline-offset-2"
        >
          {shell.title}
        </Link>
      </dd>
    </>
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
