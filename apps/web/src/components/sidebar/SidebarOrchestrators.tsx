import { animateSidebarResult, TaskStatusBadge } from "../TaskStatusBadge";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isChatRunning,
  orchestratorAgentState,
  orchestratorChatStatus,
  orchestratorChatStatusColor,
  orchestratorChatStatusLabel,
  projectRowStatus,
  PROJECT_SHELF_LABELS,
  type ProjectShelf,
  projectWaitingExactLabel,
  projectWaitingLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthSourceControlWriteScope,
  type ContextMenuSource,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { ChevronDownIcon, GlobeIcon, PlusIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { ensureOrchestrator } from "../../orchestratorActions";
import { orchestratorProjects } from "../../orchestratorProjects";
import { useRightPanelStore } from "../../rightPanelStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useHiddenThreadKeys, useQuietThreadShells } from "../../state/entities";
import {
  useGlobalOrchestrators,
  useOrchestratorArrangement,
  useOrchestratorEnvironmentIds,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  CHAT_STATE_LABELS,
  ChatStateCount,
  ChatStateDot,
  RelativeTime,
} from "../orchestrator/OrchestratorChats";
import { useOrchestratorPanelStore } from "../orchestrator/orchestratorPanelStore";
import { ChatTaskStage } from "../orchestrator/TaskStage";
import { ProjectFavicon } from "../ProjectFavicon";
import { useSnoozeWakeClock } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  arrangeSidebarOrchestrators,
  isOrchestratorRowPressing,
  sidebarOrchestratorThreadKeys,
  type SidebarOrchestratorRow,
} from "./SidebarOrchestrators.logic";

const SECTION_KEY = "t3code:sidebar:orchestrators";
const SectionState = Schema.Struct({
  collapsed: Schema.Boolean,
  folded: Schema.optional(Schema.Array(Schema.String)),
  /** Projects whose agents are listed. */
  expandedKeys: Schema.Array(Schema.String),
});
const INITIAL_SECTION: typeof SectionState.Type = { collapsed: false, expandedKeys: [] };

const ROW_CLASS_NAME =
  "flex w-full cursor-pointer items-center gap-2.5 overflow-hidden rounded-(--control-radius) text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const ACTIVE_ROW_CLASS_NAME =
  "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70";
const MORE_ROW_CLASS_NAME =
  "flex h-8 w-full cursor-pointer items-center rounded-md text-left text-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function completedRun(thread: EnvironmentThreadShell | undefined) {
  const run = thread?.latestRun;
  return run?.status === "completed" ? run.runId : null;
}

/** Orchestrator rows and lookup maps shared by the sidebar and the project picker. */
export function useSidebarOrchestrators(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly pinnedThreadKeys: ReadonlySet<string>;
  readonly openThreadKey: string | null;
}) {
  const { orchestrators } = useOrchestratorArrangement();
  const globals = useGlobalOrchestrators();
  const environmentIds = useOrchestratorEnvironmentIds();
  const sourceControlWriters = useEnvironmentsWithScope(
    environmentIds.map((environmentId) => ({ environmentId })),
    AuthSourceControlWriteScope,
  );
  const standings = useProjectStandings();
  const threads = useQuietThreadShells();
  const now = new Date(useSnoozeWakeClock(threads)).toISOString();
  const hiddenThreadKeys = new Set(useHiddenThreadKeys());
  for (const thread of threads) {
    if (effectiveSnoozed(thread, { now })) {
      hiddenThreadKeys.add(threadKey({ environmentId: thread.environmentId, threadId: thread.id }));
    }
  }
  const [section, setSection] = useLocalStorage(SECTION_KEY, INITIAL_SECTION, SectionState);
  const [showAll, setShowAll] = useState(false);
  const threadByKey = new Map(
    orchestrators.length === 0 && globals.length === 0
      ? []
      : threads.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread,
        ]),
  );
  const arranged = arrangeSidebarOrchestrators({
    projects: orchestratorProjects({ groups: input.projectGroups, environmentIds, orchestrators }),
    statusOf: ({ key, ref, orchestrator }) => {
      const ownKey =
        orchestrator && scopedThreadKey(scopeThreadRef(ref.environmentId, orchestrator.threadId));
      const shell = ownKey ? threadByKey.get(ownKey) : undefined;
      return projectRowStatus(standings.get(key), shell ? { shell } : null, {
        canWriteSourceControl: sourceControlWriters.has(ref.environmentId),
        nextWakeAt: orchestrator?.nextWakeAt,
      });
    },
    scopedProjectKeys: input.scopedProjectKeys,
    pinnedThreadKeys: input.pinnedThreadKeys,
    hiddenThreadKeys,
    expandedKeys: section.expandedKeys,
    showAll,
    openThreadKey: input.openThreadKey,
  });
  const rowByKey = new Map(arranged.allRows.map((row) => [row.key, row] as const));
  const previous = useRef(threadByKey);
  const covered = useRef(new Map<string, string | null>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- agent glyphs can remount in another shelf before this snapshot advances
  useLayoutEffect(() => {
    const masked = new Map<string, string | null>();
    for (const row of arranged.rows) {
      const pressing = isOrchestratorRowPressing(row);
      if (!pressing && covered.current.size === 0) continue;
      for (const agent of row.listedAgents) {
        const key = scopedThreadKey(scopeThreadRef(row.ref.environmentId, agent.threadId));
        const wasCovered = covered.current.has(key);
        if (!pressing && !wasCovered) continue;
        const thread = threadByKey.get(key);
        const result = completedRun(thread);
        if (!thread || !result) continue;
        // A passive watch can outlast an awaited command. Carry only the same deferred turn.
        const deferred = wasCovered && completedRun(previous.current.get(key)) === result;
        const state = orchestratorAgentState(agent, thread);
        if (state === "needs-you" || (state === "working" && (deferred || isChatRunning(thread)))) {
          const prior = covered.current.get(key);
          masked.set(
            key,
            prior === undefined ? completedRun(previous.current.get(key) ?? thread) : prior,
          );
        }
      }
    }
    covered.current = masked;
    previous.current = threadByKey;
  }, [arranged.rows, threadByKey]);
  const hasNewResult = (key: string) => {
    const result = completedRun(threadByKey.get(key));
    if (!result) return false;
    const prior = covered.current.get(key);
    if (prior !== undefined) return result !== prior;
    const before = previous.current.get(key);
    return before !== undefined && result !== completedRun(before);
  };
  const folded = section.folded ?? [];
  const shelves = arranged.shelves.map((group) => ({
    ...group,
    collapsed: group.shelf === "projects" ? section.collapsed : folded.includes(group.shelf),
  }));
  const globalRows = globals.map((row) => {
    const shell = row.threadRef && threadByKey.get(scopedThreadKey(row.threadRef));
    const status = projectRowStatus(undefined, shell ? { shell } : null, {
      canWriteSourceControl: sourceControlWriters.has(row.ref.environmentId),
    });
    const requests = arranged.allRows.reduce(
      (count, project) =>
        project.ref.environmentId === row.ref.environmentId && project.status?.kind === "needs-you"
          ? count + project.status.count
          : count,
      status?.kind === "needs-you" ? status.count : 0,
    );
    return {
      ...row,
      status: requests > 0 ? { kind: "needs-you" as const, count: requests } : status,
    };
  });
  return {
    globalRows,
    hasNewResult,
    ...arranged,
    shelves,
    rowByKey,
    threadByKey,
    threadKeys: [
      ...globals.flatMap(({ threadRef }) => (threadRef ? [scopedThreadKey(threadRef)] : [])),
      ...sidebarOrchestratorThreadKeys(
        shelves.flatMap((group) => (group.collapsed ? [] : group.rows)),
      ),
    ],
    toggleCollapsed: (shelf: ProjectShelf) =>
      setSection((state) => {
        if (shelf === "projects") return { ...state, collapsed: !state.collapsed };
        const current = state.folded ?? [];
        return {
          ...state,
          folded: current.includes(shelf)
            ? current.filter((key) => key !== shelf)
            : [...current, shelf],
        };
      }),
    toggleAgents: (key: string) =>
      setSection((state) => ({
        ...state,
        expandedKeys: state.expandedKeys.includes(key)
          ? state.expandedKeys.filter((candidate) => candidate !== key)
          : [...state.expandedKeys, key],
      })),
    showAll,
    toggleShowAll: () => setShowAll(!showAll),
  };
}

export type SidebarOrchestratorsState = ReturnType<typeof useSidebarOrchestrators>;

interface SidebarOrchestratorsSharedProps {
  readonly section: SidebarOrchestratorsState;
  readonly openThreadKey: string | null;
  readonly revealRef: (row: HTMLElement | null, key: string) => (() => void) | undefined;
  readonly onNavigate: (ref: ScopedThreadRef) => void;
  readonly onThreadContextMenu: (
    ref: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  /** For a project whose orchestrator has no chat yet. */
  readonly onProjectContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}

interface SidebarActiveOrchestratorsProps extends SidebarOrchestratorsSharedProps {
  readonly onNewThreadInProject: (projectRef: ScopedProjectRef) => void;
}

/**
 * Compact integrated projects strip for default sidebar mode. Renders only for projects
 * that have an active orchestrator chat, active/waiting agents, or are currently scoped.
 */
export function SidebarActiveOrchestrators(props: SidebarActiveOrchestratorsProps) {
  const gt = useGT();
  const { section } = props;
  const m = useMessages();
  return (
    <>
      {section.globalRows.length > 0 ? (
        <ul className="mb-2 shrink-0" ref={attachSidebarTree}>
          {section.globalRows.map(({ ref, threadRef, environmentLabel, status }) => (
            <li key={ref.environmentId} className="list-none">
              <ThreadRow
                rowId={`global-orchestrator:${ref.environmentId}`}
                threadKey={threadRef && scopedThreadKey(threadRef)}
                openThreadKey={props.openThreadKey}
                revealRef={props.revealRef}
                className={cn(
                  "px-(--sidebar-row-content-inset)",
                  section.globalRows.length > 1 ? "py-1.5" : "h-8",
                )}
                tooltip={[
                  gt`Global orchestrator`,
                  environmentLabel,
                  status?.kind === "needs-you" || status?.kind === "working"
                    ? `${m(CHAT_STATE_LABELS[status.kind])} · ${status.count}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                onOpen={() => {
                  if (threadRef) props.onNavigate(threadRef);
                  else
                    void ensureOrchestrator(ref, "global").then((created) => {
                      if (created) props.onNavigate(created);
                    });
                }}
                onContextMenu={(position, source) => {
                  if (threadRef) props.onThreadContextMenu(threadRef, position, source);
                }}
              >
                <GlobeIcon aria-hidden className="size-4 shrink-0" />
                <span className="grid min-w-0 flex-1">
                  <span className="truncate font-medium text-compact">{gt`Global orchestrator`}</span>
                  {section.globalRows.length > 1 ? (
                    <span dir="auto" className="truncate text-sidebar-muted-foreground text-xs">
                      {environmentLabel}
                    </span>
                  ) : null}
                </span>
                {status?.kind === "needs-you" || status?.kind === "working" ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
                    <ChatStateDot state={status.kind} label />
                    {status.count}
                  </span>
                ) : null}
              </ThreadRow>
            </li>
          ))}
        </ul>
      ) : null}
      {section.shelves.map(({ shelf, rows, collapsed }) => (
        <section
          key={shelf}
          ref={attachSidebarTree}
          aria-label={m(PROJECT_SHELF_LABELS[shelf])}
          className="mb-2 shrink-0"
        >
          <div className="mx-0.5">
            <CollapsibleSectionHeader
              data-sidebar-row={`shelf:orchestrators:${shelf}`}
              expanded={!collapsed}
              onClick={() => section.toggleCollapsed(shelf)}
              accessory={
                collapsed ? <span className="tabular-nums">{rows.length}</span> : undefined
              }
            >
              {m(PROJECT_SHELF_LABELS[shelf])}
            </CollapsibleSectionHeader>
          </div>
          {collapsed ? null : (
            <ul className="flex flex-col gap-px">
              {rows.map((row) => (
                <ActiveProjectRow key={row.key} {...props} row={row} />
              ))}
              {shelf === "projects" && section.moreCount > 0 ? (
                <li className="list-none">
                  <button
                    type="button"
                    data-sidebar-row="orchestrators:more"
                    onClick={section.toggleShowAll}
                    className={cn(MORE_ROW_CLASS_NAME, "ps-9")}
                  >
                    {section.showAll
                      ? gt`Show less`
                      : gt`${plural({ count: section.moreCount }, { one: part`Show ${{ count: section.moreCount }} more`, other: part`Show ${{ count: section.moreCount }} more` })}`}
                  </button>
                </li>
              ) : null}
            </ul>
          )}
        </section>
      ))}
    </>
  );
}

function ActiveProjectRow({
  row,
  onNewThreadInProject,
  ...props
}: SidebarActiveOrchestratorsProps & { readonly row: SidebarOrchestratorRow }) {
  const gt = useGT();
  const messages = useMessages();
  const [opening, setOpening] = useState(false);
  const { agents, listedAgents, expanded, status, threadRef } = row;
  const { title } = row.project;
  const hiddenCount = agents.length - listedAgents.length;
  const canToggleAgents = agents.length > 0;
  const rowId = `orchestrator:${row.key}`;
  const exactWait = status?.kind === "waiting" ? projectWaitingExactLabel(status, messages) : null;
  const open = async () => {
    if (threadRef) {
      props.onNavigate(threadRef);
      return;
    }
    if (opening) return;
    setOpening(true);
    const created = await ensureOrchestrator(row.ref);
    setOpening(false);
    if (created) props.onNavigate(created);
  };
  return (
    <>
      <li className="group/active-project relative list-none">
        <ThreadRow
          rowId={rowId}
          threadKey={threadRef && scopedThreadKey(threadRef)}
          active={opening}
          openThreadKey={props.openThreadKey}
          revealRef={props.revealRef}
          className={cn(
            "h-8 px-(--sidebar-row-content-inset)",
            canToggleAgents ? "pe-16 sm:pe-14" : "pe-9 sm:pe-8",
          )}
          tooltip={exactWait && `${title} · ${exactWait}`}
          onOpen={() => void open()}
          onContextMenu={(position, source) =>
            threadRef
              ? props.onThreadContextMenu(threadRef, position, source)
              : props.onProjectContextMenu(row.group, position, source)
          }
        >
          <ProjectFavicon
            project={row.project}
            fallbackProjects={groupIconFallbacks(row.group.memberProjects, row.project)}
            className="size-4 shrink-0"
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span dir="auto" className="min-w-0 truncate font-medium text-compact">
                {title}
              </span>
              {row.environmentLabel ? (
                <span className="min-w-0 shrink-[2] truncate text-sidebar-muted-foreground text-xs">
                  {row.environmentLabel}
                </span>
              ) : null}
            </span>
          </span>
          <span className="shrink-0 text-sidebar-muted-foreground text-xs tabular-nums">
            {status === null ? null : status.kind === "quiet" ? (
              <RelativeTime at={status.activeAt} />
            ) : status.kind === "waiting" ? (
              <>
                <TaskStatusBadge
                  motion="sidebar"
                  status={{
                    label: projectWaitingLabel(status, messages),
                    color: "idle",
                    running: false,
                  }}
                  icon="agent-wait"
                  decorative={exactWait !== null}
                />
                {exactWait === null ? null : <span className="sr-only">{exactWait}</span>}
              </>
            ) : (
              <ChatStateCount motion="sidebar" state={status.kind} count={status.count} />
            )}
          </span>
        </ThreadRow>
        <span className="absolute inset-y-0 end-1 flex items-center gap-0.5">
          <span className="pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/active-project:pointer-events-auto group-hover/active-project:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  data-sidebar-action-for={rowId}
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`New thread in ${{ project: title }}`}
                  onClick={() => onNewThreadInProject(row.ref)}
                />
              }
              label={gt`New thread in ${{ project: title }}`}
            >
              <PlusIcon aria-hidden className="size-3.5" />
            </SharedTooltipTrigger>
          </span>
          {canToggleAgents ? (
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              aria-label={expanded ? gt`Hide ${{ title }} agents` : gt`Show ${{ title }} agents`}
              onClick={() => props.section.toggleAgents(row.key)}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3 transition-transform", !expanded && "-rotate-90")}
              />
            </Button>
          ) : null}
        </span>
      </li>
      <OrchestratorAgentRows
        row={row}
        parentRowId={rowId}
        indentClassName="ps-9"
        hiddenCount={hiddenCount}
        {...props}
      />
    </>
  );
}

function OrchestratorAgentRows({
  row,
  parentRowId,
  indentClassName,
  hiddenCount,
  ...props
}: Pick<
  SidebarOrchestratorsSharedProps,
  "section" | "openThreadKey" | "revealRef" | "onNavigate" | "onThreadContextMenu"
> & {
  readonly row: SidebarOrchestratorRow;
  readonly parentRowId: string;
  readonly indentClassName: string;
  readonly hiddenCount: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { listedAgents, expanded, threadRef } = row;
  return (
    <>
      {listedAgents.map((agent) => {
        const ref = scopeThreadRef(row.ref.environmentId, agent.threadId);
        const key = scopedThreadKey(ref);
        const thread = props.section.threadByKey.get(key);
        const state = orchestratorAgentState(agent, thread);
        // In progress but not running: show what it waits on, as its task chip does.
        const wait =
          state === "working" && thread && !isChatRunning(thread)
            ? orchestratorChatStatus(thread)
            : null;
        const phase =
          state === "idle" && thread?.latestRun?.status === "completed" ? "complete" : state;
        const status =
          wait !== null
            ? orchestratorChatStatusLabel(wait, messages)
            : phase === "complete"
              ? gt`Turn done`
              : phase === "idle" || phase === "settled"
                ? orchestratorChatStatusLabel({ phase }, messages)
                : messages(CHAT_STATE_LABELS[phase]);
        return (
          <li key={key} className="list-none">
            <ThreadRow
              rowId={key}
              parentId={parentRowId}
              threadKey={key}
              openThreadKey={props.openThreadKey}
              revealRef={props.revealRef}
              className={cn("h-8 gap-1.5 px-2.5", indentClassName)}
              onOpen={() => props.onNavigate(ref)}
              onContextMenu={(position, source) => props.onThreadContextMenu(ref, position, source)}
            >
              <span dir="auto" className="min-w-0 flex-1 truncate text-compact">
                {thread?.title ?? agent.title}
              </span>
              {thread ? (
                <ChatTaskStage
                  chat={thread}
                  compact
                  className="text-sidebar-muted-foreground text-xs"
                />
              ) : null}
              {wait !== null ? (
                <TaskStatusBadge
                  motion="sidebar"
                  status={{
                    label: status,
                    color: orchestratorChatStatusColor(wait),
                    running: false,
                  }}
                  size="small"
                />
              ) : phase === "working" || phase === "needs-you" || phase === "complete" ? (
                <TaskStatusBadge
                  motion="sidebar"
                  resultRef={(element) => {
                    if (element && phase === "complete" && props.section.hasNewResult(key)) {
                      animateSidebarResult(element);
                    }
                  }}
                  status={{
                    label: status,
                    color: phase === "needs-you" ? "needs-input" : phase,
                    running: phase === "working",
                  }}
                  size="small"
                />
              ) : (
                <span className="min-w-0 max-w-[40%] shrink truncate text-sidebar-muted-foreground text-xs">
                  {status}
                </span>
              )}
            </ThreadRow>
          </li>
        );
      })}
      {expanded && hiddenCount > 0 && threadRef ? (
        <li className="list-none">
          <button
            type="button"
            data-sidebar-row={`${parentRowId}:more`}
            data-sidebar-parent={parentRowId}
            onClick={() => {
              useOrchestratorPanelStore.getState().showAllChats(threadRef);
              useRightPanelStore.getState().open(threadRef, "hub");
              props.onNavigate(threadRef);
            }}
            className={cn(MORE_ROW_CLASS_NAME, indentClassName)}
          >
            <T>Open agents in Hub</T>
          </button>
        </li>
      ) : null}
    </>
  );
}

function ThreadRow({
  rowId,
  parentId,
  threadKey,
  active = false,
  openThreadKey,
  revealRef,
  className,
  onOpen,
  onContextMenu,
  tooltip,
  children,
}: Pick<SidebarOrchestratorsSharedProps, "openThreadKey" | "revealRef"> & {
  readonly rowId: string;
  readonly parentId?: string;
  /** Null before the chat exists. */
  readonly threadKey: string | null;
  /** Shows the row as open while its chat is being created. */
  readonly active?: boolean;
  readonly className: string;
  readonly onOpen: () => void;
  readonly onContextMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
  /** Detail the row shortens, shown on hover and keyboard focus. */
  readonly tooltip?: string | null;
  readonly children: ReactNode;
}) {
  const isOpen = threadKey !== null && openThreadKey === threadKey;
  const row = (
    <button
      ref={isOpen ? (row) => revealRef(row, threadKey) : undefined}
      type="button"
      data-sidebar-row={rowId}
      data-sidebar-parent={parentId}
      aria-current={isOpen ? "page" : undefined}
      onClick={onOpen}
      onContextMenu={(event: MouseEvent) => {
        event.preventDefault();
        onContextMenu(
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event.nativeEvent),
        );
      }}
      className={cn(
        ROW_CLASS_NAME,
        isOpen || active ? ACTIVE_ROW_CLASS_NAME : "hover:bg-sidebar-row-hover",
        className,
      )}
    >
      {children}
    </button>
  );
  return tooltip ? <SharedTooltipTrigger render={row} label={tooltip} side="right" /> : row;
}
