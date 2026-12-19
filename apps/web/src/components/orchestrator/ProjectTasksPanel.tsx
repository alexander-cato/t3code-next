import { useEnvironmentScope } from "../../state/session";
import { AuthSourceControlWriteScope } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { WorkDependencies } from "./OrchestratorWork";
import { type ReactNode, useRef } from "react";
import {
  useOrchestratorArrangement,
  useProjectStandings,
  useStandingHost,
} from "../../state/orchestrators";
import { useQuietThreadShell } from "../../state/entities";
import { ManagedChat, ChatPullRequestChip, useManagedChatActions } from "./OrchestratorChats";
import { ChatTaskStage } from "./TaskStage";
import { chatPullRequestPill } from "./orchestratorWorkspace.logic";
import { setOrchestratorAgents } from "../../orchestratorActions";
import {
  projectWorkPage,
  assignmentChat,
  standingHostWork,
  projectWorkStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopedProjectKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  PROJECT_TASK_STATES,
  projectTaskDetails,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type {
  EnvironmentId,
  ProjectTask,
  ProjectTaskCursor,
  ProjectTaskState,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, ListFilterIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";

import { useProject } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { orchestratorEnvironment, useCanReadProjectTasks } from "../../state/orchestrators";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentShellStatus } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { RelativeTime } from "./OrchestratorChats";
import { openWork, useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { TaskEvidence, UnarchiveTaskButton, useUnarchiveTask } from "./TaskDetails";

interface PanelProps {
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly projectRef: ScopedProjectRef;
  readonly onNavigate?: (() => void) | undefined;
}

export default function ProjectTasksPanel(props: PanelProps) {
  const gt = useGT();
  const { environmentId } = props.projectRef;
  const available = useCanReadProjectTasks(environmentId);
  const destination = useOrchestratorPanelStore(
    (state) => props.threadRef && state.workByThreadKey[threadKey(props.threadRef)],
  );
  if (!available)
    return (
      <p
        role="status"
        className="p-4 text-sm text-muted-foreground"
      >{gt`Project tasks are unavailable.`}</p>
    );
  return (
    <ProjectTasks
      key={`${scopedProjectKey(props.projectRef)}:${destination?.revision ?? 0}`}
      {...props}
      initialState={destination?.filter ?? "all"}
    />
  );
}

function ProjectTasks({
  projectRef,
  onNavigate,
  threadRef,
  children,
  footer,
  initialState,
}: PanelProps & { initialState: ProjectTaskState | "all" }) {
  const gt = useGT();
  const m = useMessages();
  const project = useProject(projectRef);
  const environments = useEnvironmentIdentities();
  const environment =
    environments.length > 1
      ? environments.find(({ environmentId }) => environmentId === projectRef.environmentId)?.label
      : undefined;
  const title = [project?.title, environment].filter(Boolean).join(" · ") || gt`Project tasks`;
  const searchRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim(), 180);
  const [state, setState] = useState(initialState);
  const filter = state === "all" ? gt`All states` : projectTaskStateLabel(state, m);
  return (
    <section aria-label={gt`Project tasks`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid grid-cols-1 gap-1.5 border-b border-border/60 p-2">
        <div className="flex items-center justify-between gap-2 ps-1">
          <h3 dir="auto" className="min-w-0 wrap-anywhere text-sm font-medium">
            {title}
          </h3>
          <Menu>
            <MenuTrigger
              aria-label={gt`Task status`}
              aria-description={filter}
              render={<Button size="xs" variant={state === "all" ? "ghost-muted" : "secondary"} />}
            >
              <ListFilterIcon aria-hidden />
              {filter}
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuRadioGroup value={state} onValueChange={setState}>
                <MenuRadioItem value="all" closeOnClick>{gt`All states`}</MenuRadioItem>
                {PROJECT_TASK_STATES.map((value) => (
                  <MenuRadioItem key={value} value={value} closeOnClick>
                    {projectTaskStateLabel(value, m)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </div>
        <InputGroup>
          <InputGroupInput
            ref={searchRef}
            type="search"
            size="sm"
            aria-label={gt`Search tasks`}
            placeholder={gt`Search tasks`}
            maxLength={256}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search ? (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Clear search`}
                onClick={() => {
                  setSearch("");
                  searchRef.current?.focus();
                }}
              >
                <XIcon aria-hidden />
              </Button>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      </div>
      <TaskResults
        key={`${state}:${query}`}
        threadRef={threadRef}
        footer={footer}
        projectRef={projectRef}
        onNavigate={onNavigate}
        query={query}
        state={state}
      >
        {children}
      </TaskResults>
    </section>
  );
}

function TaskResults({
  threadRef,
  children,
  footer,
  projectRef,
  onNavigate,
  query,
  state,
}: PanelProps & { readonly query: string; readonly state: ProjectTaskState | "all" }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = projectRef;
  const [pages, setPages] = useState<readonly ProjectTaskCursor[]>([]);
  const cursor = pages.at(-1);
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const actions = useManagedChatActions(environmentId, live);
  const input = {
    projectId,
    query,
    ...(state === "all" ? {} : { state }),
    ...(cursor ? { cursor } : {}),
  };
  const { data, isPending, error, refresh } = useEnvironmentQuery(
    live ? orchestratorEnvironment.projectTasks({ environmentId, input }) : null,
    m,
  );
  const unarchive = useUnarchiveTask(environmentId, onNavigate);
  const arrangement = useOrchestratorArrangement();
  const standings = useProjectStandings();
  const lead = arrangement.orchestrators.find(
    (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
  );
  const { items: rows, nextCursor: next } = projectWorkPage(
    environmentId,
    input,
    data ?? null,
    standings,
    arrangement,
    canWrite,
  );
  const hostRef =
    threadRef?.environmentId === environmentId && threadRef.threadId === lead?.threadId
      ? threadRef
      : null;
  const host = useQuietThreadShell(hostRef);
  const { standingHost, displayed } = useStandingHost(hostRef, host);
  const hostWork = displayed && standingHost ? standingHostWork(standingHost, canWrite) : null;
  const ordered = rows
    .flatMap((item): ProjectTask[] => {
      if (!displayed || item.threadId !== hostRef?.threadId || item.state !== "needs-you")
        return [item];
      if (!hostWork) return [];
      const nextState = hostWork.section === "ready" ? "ready" : hostWork.state;
      if (state !== "all" && state !== nextState) return [];
      const { reason: _reason, ...rest } = item;
      return [{ ...rest, state: nextState }];
    })
    .toSorted((a, b) => priority[a.state] - priority[b.state]);
  const showFamily = !query && state === "all" && !cursor && children;

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto p-2" key={pages.length} aria-busy={isPending}>
        {!live ? (
          <p
            role="status"
            className="p-2 text-muted-foreground text-sm"
          >{gt`Not connected. This is the last known state.`}</p>
        ) : null}
        {showFamily}
        <ul className="grid grid-cols-1 divide-y divide-border/60">
          {ordered.map((item) => (
            <TaskRow
              key={item.threadId}
              threadRef={threadRef}
              leadRef={lead}
              actions={actions}
              hostRequest={item.threadId === hostRef?.threadId ? standingHost : undefined}
              item={item}
              environmentId={environmentId}
              onNavigate={onNavigate}
              unarchive={unarchive}
            />
          ))}
        </ul>
        {error ? (
          <div role="alert" className="space-y-2 p-2 text-destructive-foreground text-sm">
            <p>{error}</p>
            <Button size="xs" variant="outline" onClick={refresh}>{gt`Retry`}</Button>
          </div>
        ) : live && !data ? (
          <div className="grid justify-center p-4">
            <Spinner />
          </div>
        ) : ordered.length === 0 && !showFamily ? (
          <p role="status" className="p-4 text-center text-muted-foreground text-sm">
            {query || state !== "all" || cursor || next ? gt`No results found.` : gt`No tasks yet.`}
          </p>
        ) : null}
        {live ? footer : null}
      </div>
      {cursor || next ? (
        <div className="flex shrink-0 items-center justify-between border-t border-border/60 p-2">
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Previous page`}
            disabled={!cursor}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            <ChevronLeftIcon aria-hidden />
          </Button>
          <span aria-live="polite" className="text-muted-foreground text-xs tabular-nums">
            {gt`Page ${{ number: pages.length + 1 }}`}
          </span>
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt`Next page`}
            disabled={!next || isPending}
            onClick={() => next && setPages([...pages, next])}
          >
            <ChevronRightIcon aria-hidden />
          </Button>
        </div>
      ) : null}
    </>
  );
}

const priority: Record<ProjectTaskState, number> = {
  "needs-you": 0,
  blocked: 1,
  working: 2,
  queued: 3,
  waiting: 4,
  ready: 5,
  snoozed: 6,
  complete: 7,
  stopped: 8,
  archived: 9,
};

const STATE_DOT: Record<ProjectTaskState, string> = {
  working: "bg-info",
  "needs-you": "bg-warning",
  blocked: "bg-error",
  ready: "border border-success",
  complete: "bg-success",
  queued: "border border-current",
  waiting: "bg-muted-foreground/60",
  snoozed: "border border-current",
  archived: "bg-muted-foreground/40",
  stopped: "bg-muted-foreground/60",
};

function TaskRow({
  hostRequest,
  threadRef,
  leadRef,
  actions,
  item,
  environmentId,
  onNavigate,
  unarchive,
}: {
  readonly threadRef: ScopedThreadRef | undefined;
  readonly actions: ReturnType<typeof useManagedChatActions>;
  readonly hostRequest: ReturnType<typeof useQuietThreadShell> | undefined;
  readonly leadRef: ScopedThreadRef | undefined;
  readonly item: ProjectTask;
  readonly environmentId: EnvironmentId;
  readonly onNavigate: PanelProps["onNavigate"];
  readonly unarchive: ReturnType<typeof useUnarchiveTask>;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(environmentId, item.queuedLaunch ? item.ownerThreadId : item.threadId);
  const shell = useQuietThreadShell(item.queuedLaunch || item.archived ? null : ref);
  const chat = shell && assignmentChat(hostRequest ?? shell, item.task);
  const owner =
    !item.userStarted && item.ownerTitle && item.ownerThreadId !== item.threadId
      ? gt`Managed by ${{ orchestrator: item.ownerTitle }}`
      : item.userStarted
        ? gt`You`
        : null;
  const details = projectTaskDetails(item, m).join(" · ");
  const finished =
    item.state === "complete" || item.state === "stopped" || item.state === "archived";
  const prerequisites =
    !finished && !item.archived ? (
      <WorkDependencies
        hostRef={threadRef}
        environmentId={environmentId}
        threadId={item.threadId}
        task={item.task}
        onNavigate={onNavigate}
      />
    ) : null;
  const next =
    item.task && !finished ? (
      <p className="wrap-anywhere text-xs">
        <span className="me-2 text-muted-foreground">{gt({
          context: "label before a task's next step",
        })`Next`}</span>
        <bdi>{item.task.nextAction}</bdi>
      </p>
    ) : null;
  if (threadRef && chat && !item.archived) {
    const state =
      item.state === "needs-you"
        ? "needs-you"
        : item.state === "blocked"
          ? "failed"
          : item.state === "working"
            ? "working"
            : "idle";
    const pr = chatPullRequestPill(chat);

    return (
      <li className="min-w-0 py-1">
        <ManagedChat
          actions={actions}
          threadRef={threadRef}
          leadRef={leadRef}
          chat={chat}
          state={state}
        >
          <div className="mt-1 grid gap-1 text-xs">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5",
                  item.state === "needs-you" && "text-warning-foreground",
                  item.state === "blocked" && "text-destructive-foreground",
                )}
              >
                <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[item.state])} />
                {projectWorkStateLabel(item, m)}
              </span>
              {!item.stage && !item.stageLabel && chat.stage ? <ChatTaskStage chat={chat} /> : null}
              {pr ? <ChatPullRequestChip hostRef={threadRef} pr={pr} /> : null}
              <span className="text-muted-foreground">
                {[owner, details].filter(Boolean).join(" · ")}
              </span>
            </div>
            {next}
            {prerequisites}
            {item.task ? <TaskEvidence task={item.task} /> : null}
          </div>
        </ManagedChat>
      </li>
    );
  }
  return (
    <li className="grid min-w-0 grid-cols-1 gap-1 px-2 py-2">
      <div className="flex min-w-0 items-start justify-between gap-2">
        {item.archived ? (
          <span dir="auto" className="wrap-anywhere font-medium text-sm">
            {item.title}
          </span>
        ) : (
          <Link
            dir="auto"
            className="wrap-anywhere font-medium text-sm hover:underline"
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(ref)}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
              if (item.queuedLaunch) {
                openWork(ref, "hub", item.state);
              }
              onNavigate?.();
            }}
          >
            {item.title}
          </Link>
        )}
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
          <RelativeTime at={item.updatedAt} />
        </span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere text-xs text-muted-foreground">
        <span
          className={cn(
            "inline-flex items-center gap-1.5",
            item.state === "blocked" && "text-destructive-foreground",
            item.state === "needs-you" && "text-warning-foreground",
          )}
        >
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[item.state])}
          />
          {projectWorkStateLabel(item, m)}
        </span>
        {details ? <span className="border-s border-border ps-2">{details}</span> : null}
        {owner ? (
          <span className="inline-flex min-w-0 gap-2">
            <span aria-hidden>·</span>
            <bdi>{owner}</bdi>
          </span>
        ) : null}
        {item.archived ? (
          <div className="ms-auto">
            <UnarchiveTaskButton action={unarchive} threadRef={ref} title={item.title} />
          </div>
        ) : null}
      </div>
      {item.queuedLaunch && actions.canSetAgent ? (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Remove ${{ title: item.title }} from the queue`}
          onClick={() =>
            void setOrchestratorAgents([
              {
                ref: scopeThreadRef(environmentId, item.threadId),
                orchestratorThreadId: null,
                queuedOnly: true,
              },
            ])
          }
        >
          {gt`Remove from queue`}
        </Button>
      ) : null}
      {next}
      {prerequisites}
      {item.task ? <TaskEvidence task={item.task} /> : null}
    </li>
  );
}
