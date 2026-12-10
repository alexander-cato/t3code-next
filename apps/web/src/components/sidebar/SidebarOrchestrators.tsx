import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  orchestratorAgentState,
  orchestratorChatStatusLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { ContextMenuSource, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { ChevronDownIcon, ChevronRightIcon, NetworkIcon, PlusIcon } from "lucide-react";
import {
  OrchestratorOwnershipMark,
  useOrchestratorOwnership,
} from "../orchestrator/OrchestratorOwnershipMark";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useId, useState } from "react";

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
import { useUiStateStore } from "../../uiStateStore";
import { CHAT_STATE_LABELS, ChatStateCount, RelativeTime } from "../orchestrator/OrchestratorChats";
import { useOrchestratorPanelStore } from "../orchestrator/orchestratorPanelStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveThreadLastVisitedAt, useSnoozeWakeClock } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  arrangeSidebarOrchestrators,
  orchestratorRowStatus,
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

/** Orchestrator rows and lookup maps shared by default mode, project folders, and the project picker. */
export function useSidebarOrchestrators(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly openThreadKey: string | null;
}) {
  const { orchestrators, ownedThreadTitleByKey } = useOrchestratorArrangement();
  const environmentIds = useOrchestratorEnvironmentIds();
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
      return orchestratorRowStatus(
        standings.get(key),
        ownKey && shell
          ? {
              shell,
              unread: hasUnread(ownKey, shell),
            }
          : null,
      );
    },
    isUnread: (ref) => {
      const key = scopedThreadKey(ref);
      const shell = threadByKey.get(key);
      return shell !== undefined && hasUnread(key, shell);
    },
    scopedProjectKeys: input.scopedProjectKeys,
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
    ownedThreadTitleByKey,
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
              <ChatStateCount state="needs-you" count={section.needsYouCount} />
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

/**
 * Pinned Orchestrator row (plus its expandable active agent chats) rendered directly at the
 * top of an expanded project folder in folder sidebar mode.
 */
export function SidebarFolderOrchestratorRows({
  row,
  folderRowId,
  folderCollapsed,
  showEnvironmentLabel = false,
  ...props
}: Omit<SidebarOrchestratorsSharedProps, "onProjectContextMenu"> & {
  readonly row: SidebarOrchestratorRow & { readonly threadRef: ScopedThreadRef };
  readonly folderRowId: string;
  readonly folderCollapsed: boolean;
  readonly showEnvironmentLabel?: boolean;
}) {
  const gt = useGT();
  const { agents, listedAgents, expanded, status, threadRef } = row;
  const { title } = row.project;
  const hiddenCount = agents.length - listedAgents.length;
  const rowId = `folder-orchestrator:${row.key}`;
  const canToggleAgents = !folderCollapsed && (agents.length > 0 || row.hasSettledAgents);
  return (
    <>
      <li className="relative list-none" data-testid="sidebar-folder-orchestrator">
        <ThreadRow
          rowId={rowId}
          parentId={folderRowId}
          threadKey={scopedThreadKey(threadRef)}
          openThreadKey={props.openThreadKey}
          revealRef={props.revealRef}
          className={cn(
            "h-8 gap-2 px-(--sidebar-row-content-inset) ps-3.5",
            canToggleAgents && "pe-9 sm:pe-8",
          )}
          onOpen={() => props.onNavigate(threadRef)}
          onContextMenu={(position, source) =>
            props.onThreadContextMenu(threadRef, position, source)
          }
        >
          <NetworkIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" aria-hidden />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className="min-w-0 truncate font-medium text-compact">{gt`Orchestrator`}</span>
            {showEnvironmentLabel && row.project.environmentLabel ? (
              <span className="min-w-0 shrink-[2] truncate text-sidebar-muted-foreground text-xs">
                {row.project.environmentLabel}
              </span>
            ) : null}
          </span>
          <span className="shrink-0 text-sidebar-muted-foreground text-xs tabular-nums">
            {status === null ? null : status.kind === "quiet" ? (
              <RelativeTime at={status.activeAt} />
            ) : (
              <ChatStateCount state={status.kind} count={status.count} />
            )}
          </span>
        </ThreadRow>
        {canToggleAgents ? (
          <span className="absolute inset-y-0 end-1 flex items-center">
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
          </span>
        ) : null}
      </li>
      <OrchestratorAgentRows
        row={row}
        parentRowId={rowId}
        indentClassName="ps-11"
        hiddenCount={hiddenCount}
        {...props}
      />
    </>
  );
}

function ActiveProjectRow({
  row,
  onNewThreadInProject,
  ...props
}: SidebarActiveOrchestratorsProps & { readonly row: SidebarOrchestratorRow }) {
  const gt = useGT();
  const [opening, setOpening] = useState(false);
  const { agents, listedAgents, expanded, status, threadRef } = row;
  const { title } = row.project;
  const hiddenCount = agents.length - listedAgents.length;
  const canToggleAgents = agents.length > 0 || row.hasSettledAgents;
  const rowId = `orchestrator:${row.key}`;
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
            ) : (
              <ChatStateCount state={status.kind} count={status.count} />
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
  const settledHintId = useId();
  const { agents, listedAgents, expanded, threadRef } = row;
  const ownership = useOrchestratorOwnership(row.orchestrator?.title ?? null);
  return (
    <>
      {listedAgents.map((agent) => {
        const ref = scopeThreadRef(row.ref.environmentId, agent.threadId);
        const key = scopedThreadKey(ref);
        const thread = props.section.threadByKey.get(key);
        const state = orchestratorAgentState(agent, thread);
        const phase =
          state !== "settled" && thread?.pendingBackgroundTasks.some((task) => task.needsUserAction)
            ? "needs-you"
            : state === "idle" && thread?.latestRun?.status === "completed"
              ? "complete"
              : state;
        const status =
          phase === "complete"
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
              {ownership !== null && props.section.ownedThreadTitleByKey.has(threadKey(ref)) ? (
                <OrchestratorOwnershipMark ownership={ownership} />
              ) : null}
              <span dir="auto" className="min-w-0 flex-1 truncate text-compact">
                {thread?.title ?? agent.title}
              </span>
              <span className="shrink-0 text-sidebar-muted-foreground text-xs">{status}</span>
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
      {expanded && threadRef && (agents.length > 0 || row.hasSettledAgents) ? (
        <li className={cn("list-none pe-2.5 pb-1.5", indentClassName)}>
          <button
            type="button"
            data-sidebar-row={`${parentRowId}:settled`}
            data-sidebar-parent={parentRowId}
            aria-describedby={settledHintId}
            onClick={() => {
              useOrchestratorPanelStore.getState().revealSettled(threadRef);
              useRightPanelStore.getState().open(threadRef, "hub");
              props.onNavigate(threadRef);
            }}
            className={cn(MORE_ROW_CLASS_NAME, "gap-1 font-medium text-xs")}
          >
            <T>Settled agents</T>
            <ChevronRightIcon aria-hidden className="size-3 shrink-0 rtl:rotate-180" />
          </button>
          <p id={settledHintId} className="text-sidebar-muted-foreground text-xs">
            <T>Finishing a turn leaves the chat open.</T>
          </p>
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
  readonly children: ReactNode;
}) {
  const isOpen = threadKey !== null && openThreadKey === threadKey;
  return (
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
}
