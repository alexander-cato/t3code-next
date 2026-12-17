import { animateSidebarResult, TaskStatusBadge } from "../TaskStatusBadge";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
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
import { EyeIcon, PlusIcon } from "lucide-react";
import { part, plural, useGT, useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { ensureOrchestrator } from "../../orchestratorActions";
import { orchestratorProjects } from "../../orchestratorProjects";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useHiddenThreadKeys, useQuietThreadShells } from "../../state/entities";
import {
  useOrchestratorArrangement,
  useOrchestratorEnvironmentIds,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentsWithScope } from "../../state/session";
import { useUiStateStore } from "../../uiStateStore";
import { ChatStateCount, RelativeTime } from "../orchestrator/OrchestratorChats";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveThreadLastVisitedAt, useSnoozeWakeClock } from "../Sidebar.logic";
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
});
const INITIAL_SECTION: typeof SectionState.Type = { collapsed: false };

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
    projects: orchestratorProjects({
      groups: input.projectGroups,
      environmentIds,
      orchestrators,
      includeWorkspaces: true,
    }),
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
    hiddenThreadKeys,
    showAll,
    openThreadKey: input.openThreadKey,
  });
  const rowByKey = new Map(arranged.allRows.map((row) => [row.key, row] as const));
  const previous = useRef(threadByKey);
  const covered = useRef(new Map<string, string | null>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the status icon can remount in another project shelf before this snapshot advances
  useLayoutEffect(() => {
    const masked = new Map<string, string | null>();
    for (const row of arranged.rows) {
      if (!row.threadRef || !isOrchestratorRowPressing(row)) continue;
      const key = scopedThreadKey(row.threadRef);
      const thread = threadByKey.get(key);
      if (!thread) continue;
      const prior = covered.current.get(key);
      const before =
        prior === undefined ? completedRun(previous.current.get(key) ?? thread) : prior;
      const result = completedRun(thread);
      // Reading a reply while a worker masks it consumes the cue even if later marked unread.
      const read = result && result !== before && !hasUnread(key, thread);
      masked.set(key, read ? result : before);
    }
    covered.current = masked;
    previous.current = threadByKey;
  }, [arranged.rows, hasUnread, threadByKey]);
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
  return {
    hasNewResult,
    ...arranged,
    shelves,
    rowByKey,
    threadKeys: sidebarOrchestratorThreadKeys(
      shelves.flatMap((group) => (group.collapsed ? [] : group.rows)),
    ),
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
    showAll,
    toggleShowAll: () => setShowAll(!showAll),
  };
}

export type SidebarOrchestratorsState = ReturnType<typeof useSidebarOrchestrators>;

interface SidebarOrchestratorsSharedProps {
  readonly section: SidebarOrchestratorsState;
  readonly openThreadKey: string | null;
  readonly revealThreadKey: string | null;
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
  readonly onOpenProject: (group: SidebarProjectSnapshot, ref: ScopedProjectRef) => void;
}

export function SidebarActiveOrchestrators(props: SidebarActiveOrchestratorsProps) {
  const gt = useGT();
  const { section } = props;
  const m = useMessages();
  if (section.shelves.length === 0) return null;
  const showHeading = section.shelves.length > 1 || section.shelves[0]?.shelf !== "projects";
  return (
    <section aria-label={gt`Projects`} className="shrink-0">
      {showHeading ? (
        <h2 className="px-2.5 py-1.5 text-xs font-medium text-sidebar-muted-foreground">
          {gt`Projects`}
        </h2>
      ) : null}
      {section.shelves.map(({ shelf, rows, collapsed }) => {
        const label =
          shelf === "projects" && showHeading ? gt`Other projects` : m(PROJECT_SHELF_LABELS[shelf]);
        return (
          <section
            key={shelf}
            ref={attachSidebarTree}
            aria-label={showHeading ? label : undefined}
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
                {label}
              </CollapsibleSectionHeader>
            </div>
            {collapsed ? null : (
              <ul className="flex flex-col gap-px">
                {rows.map((row) => (
                  <ActiveProjectRow
                    key={row.key}
                    {...props}
                    row={row}
                    parentId={`shelf:orchestrators:${shelf}`}
                  />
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
        );
      })}
    </section>
  );
}

function ActiveProjectRow({
  row,
  parentId,
  onNewThreadInProject,
  ...props
}: SidebarActiveOrchestratorsProps & {
  readonly row: SidebarOrchestratorRow;
  readonly parentId: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [opening, setOpening] = useState(false);
  const { status, threadRef } = row;
  const { title } = row.project;
  const rowId = `orchestrator:${row.key}`;
  const preview = status?.kind === "inbox" ? status.preview : "";
  const exactWait = status?.kind === "waiting" ? projectWaitingExactLabel(status, messages) : null;
  const open = async () => {
    if (threadRef) {
      props.onNavigate(threadRef);
      return;
    }
    if (!row.orchestratorSupported) {
      props.onOpenProject(row.group, row.ref);
      return;
    }
    if (opening) return;
    setOpening(true);
    const created = await ensureOrchestrator(row.ref);
    setOpening(false);
    if (created) props.onNavigate(created);
  };
  return (
    <li className="group/active-project relative list-none">
      <ThreadRow
        rowId={rowId}
        parentId={parentId}
        threadKey={threadRef && scopedThreadKey(threadRef)}
        active={opening}
        openThreadKey={props.openThreadKey}
        revealThreadKey={props.revealThreadKey}
        revealRef={props.revealRef}
        className={cn("px-(--sidebar-row-content-inset)", preview ? "h-12" : "h-8", "pe-9 sm:pe-8")}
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
          {preview ? (
            <span dir="auto" className="block truncate text-xs text-sidebar-muted-foreground">
              {preview}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-sidebar-muted-foreground text-xs tabular-nums">
          {status === null ? null : status.kind === "inbox" ? (
            <span className="inline-flex items-center gap-1">
              <span
                aria-hidden
                className="inline-flex text-task-review"
                ref={(element) => {
                  if (!element || !threadRef) return;
                  if (props.section.hasNewResult(scopedThreadKey(threadRef))) {
                    animateSidebarResult(element);
                  }
                }}
              >
                <EyeIcon className="size-3" />
              </span>
              <RelativeTime at={status.completedAt} />
            </span>
          ) : status.kind === "quiet" ? (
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
      </span>
    </li>
  );
}

function ThreadRow({
  rowId,
  parentId,
  threadKey,
  active = false,
  openThreadKey,
  revealThreadKey,
  revealRef,
  className,
  onOpen,
  onContextMenu,
  tooltip,
  children,
}: Pick<SidebarOrchestratorsSharedProps, "openThreadKey" | "revealThreadKey" | "revealRef"> & {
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
      ref={
        threadKey !== null && revealThreadKey === threadKey
          ? (row) => revealRef(row, threadKey)
          : undefined
      }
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
