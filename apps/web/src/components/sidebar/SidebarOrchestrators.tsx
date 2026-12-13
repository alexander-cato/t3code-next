import { TaskStatusBadge, useTaskStatusChanges } from "../TaskStatusBadge";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isChatRunning,
  orchestratorAgentState,
  orchestratorChatStatus,
  orchestratorChatStatusColor,
  orchestratorChatStatusLabel,
  projectRowStatus,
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
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useState } from "react";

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
  useOrchestratorArrangement,
  useOrchestratorEnvironmentIds,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentsWithScope } from "../../state/session";
import { useUiStateStore } from "../../uiStateStore";
import { CHAT_STATE_LABELS, ChatStateCount, RelativeTime } from "../orchestrator/OrchestratorChats";
import { useOrchestratorPanelStore } from "../orchestrator/orchestratorPanelStore";
import { ChatTaskStage } from "../orchestrator/TaskStage";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveThreadLastVisitedAt, useSnoozeWakeClock } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  arrangeSidebarOrchestrators,
  sidebarOrchestratorThreadKeys,
  type SidebarOrchestratorRow,
} from "./SidebarOrchestrators.logic";

const SECTION_KEY = "t3code:sidebar:orchestrators";
const SectionState = Schema.Struct({
  collapsed: Schema.Boolean,
  /** Projects whose agents are listed. */
  expandedKeys: Schema.Array(Schema.String),
});
const INITIAL_SECTION: typeof SectionState.Type = { collapsed: false, expandedKeys: [] };

const ROW_CLASS_NAME =
  "flex w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const ACTIVE_ROW_CLASS_NAME =
  "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70";
const MORE_ROW_CLASS_NAME =
  "flex h-8 w-full cursor-pointer items-center rounded-md text-left text-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Orchestrator rows and lookup maps shared by the sidebar and the project picker. */
export function useSidebarOrchestrators(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly pinnedThreadKeys: ReadonlySet<string>;
  readonly openThreadKey: string | null;
}) {
  const { orchestrators } = useOrchestratorArrangement();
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
  const lastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [section, setSection] = useLocalStorage(SECTION_KEY, INITIAL_SECTION, SectionState);
  const [showAll, setShowAll] = useState(false);
  const threadByKey = new Map(
    orchestrators.length === 0
      ? []
      : threads.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread,
        ]),
  );
  const hasUnread = (key: string, shell: EnvironmentThreadShell) =>
    hasUnseenCompletion({
      ...shell,
      lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, lastVisitedAtById[key]),
    });
  const arranged = arrangeSidebarOrchestrators({
    projects: orchestratorProjects({ groups: input.projectGroups, environmentIds, orchestrators }),
    statusOf: ({ key, ref, orchestrator }) => {
      const ownKey =
        orchestrator && scopedThreadKey(scopeThreadRef(ref.environmentId, orchestrator.threadId));
      const shell = ownKey ? threadByKey.get(ownKey) : undefined;
      return projectRowStatus(
        standings.get(key),
        ownKey && shell
          ? {
              shell,
              unread: hasUnread(ownKey, shell),
            }
          : null,
        {
          canWriteSourceControl: sourceControlWriters.has(ref.environmentId),
          nextWakeAt: orchestrator?.nextWakeAt,
        },
      );
    },
    scopedProjectKeys: input.scopedProjectKeys,
    pinnedThreadKeys: input.pinnedThreadKeys,
    hiddenThreadKeys,
    expandedKeys: section.expandedKeys,
    showAll,
    openThreadKey: input.openThreadKey,
  });
  const rowByKey = new Map(arranged.allRows.map((row) => [row.key, row] as const));
  return {
    ...arranged,
    rowByKey,
    threadByKey,
    threadKeys: section.collapsed ? [] : sidebarOrchestratorThreadKeys(arranged.rows),
    collapsed: section.collapsed,
    toggleCollapsed: () => setSection((state) => ({ ...state, collapsed: !state.collapsed })),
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
  if (section.rows.length === 0) return null;
  return (
    <section ref={attachSidebarTree} aria-label={gt`Projects`} className="mb-2 shrink-0">
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:projects"
          expanded={!section.collapsed}
          onClick={section.toggleCollapsed}
          accessory={
            section.collapsed && section.needsYouCount > 0 ? (
              <ChatStateCount motion="sidebar" state="needs-you" count={section.needsYouCount} />
            ) : undefined
          }
        >
          {gt`Projects`}
        </CollapsibleSectionHeader>
      </div>
      {section.collapsed ? null : (
        <ul className="flex flex-col gap-px">
          {section.rows.map((row) => (
            <ActiveProjectRow key={row.key} {...props} row={row} />
          ))}
          {section.moreCount > 0 ? (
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
  const statusChanges = useTaskStatusChanges(status?.kind ?? null);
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
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span dir="auto" className="min-w-0 truncate font-medium text-compact">
              {title}
            </span>
            {row.environmentLabel ? (
              <span className="min-w-0 shrink-[2] truncate text-sidebar-muted-foreground text-xs">
                {row.environmentLabel}
              </span>
            ) : null}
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
              <ChatStateCount
                motion={status.kind === "idle" && statusChanges > 0 ? "sidebar-result" : "sidebar"}
                state={status.kind}
                count={status.count}
              />
            )}
          </span>
        </ThreadRow>
        <span className="absolute inset-y-0 end-1 flex items-center gap-0.5">
          <span className="opacity-0 focus-within:opacity-100 group-hover/active-project:opacity-100 pointer-coarse:opacity-100">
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
              ) : phase === "working" || phase === "needs-you" ? (
                <TaskStatusBadge
                  motion="sidebar"
                  status={{
                    label: status,
                    color: phase === "working" ? "working" : "needs-input",
                    running: phase === "working" && thread?.runtime?.status === "running",
                  }}
                  size="small"
                />
              ) : (
                <span className="shrink-0 text-sidebar-muted-foreground text-xs">{status}</span>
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
