import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { TaskStatusBadge } from "../TaskStatusBadge";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  projectRowStatus,
  PROJECT_SHELF_LABELS,
  type ProjectShelf,
  projectWaitingExactLabel,
  projectWaitingLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthSourceControlWriteScope,
  type ContextMenuSource,
  type EnvironmentId,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { GlobeIcon, PlusIcon } from "lucide-react";
import { part, plural, useGT, useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { ensureOrchestrator } from "../../orchestratorActions";
import { orchestratorProjects } from "../../orchestratorProjects";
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
import { ProjectFavicon } from "../ProjectFavicon";
import { useSnoozeWakeClock } from "../Sidebar.logic";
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
  folded: Schema.optional(Schema.Array(Schema.String)),
});
const INITIAL_SECTION: typeof SectionState.Type = { collapsed: false };

const ROW_CLASS_NAME =
  "flex w-full cursor-pointer items-center gap-2.5 overflow-hidden rounded-(--control-radius) text-left text-sidebar-foreground outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70";
const ACTIVE_ROW_CLASS_NAME =
  "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70";
const MORE_ROW_CLASS_NAME =
  "flex h-8 w-full cursor-pointer items-center rounded-md text-left text-sm text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Orchestrator rows and lookup maps shared by the sidebar and the project picker. */
export function useSidebarOrchestrators(input: {
  readonly projectGroups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly openThreadKey: string | null;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const { orchestrators } = useOrchestratorArrangement();
  const globals = useGlobalOrchestrators().filter(
    ({ ref }) => !input.excludedEnvironmentIds.has(ref.environmentId),
  );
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
      return projectRowStatus(standings.get(key), shell ? { shell } : null, {
        canWriteSourceControl: sourceControlWriters.has(ref.environmentId),
        nextWakeAt: orchestrator?.nextWakeAt,
      });
    },
    scopedProjectKeys: input.scopedProjectKeys,
    hiddenThreadKeys,
    showAll,
    openThreadKey: input.openThreadKey,
  });
  const rowByKey = new Map(arranged.allRows.map((row) => [row.key, row] as const));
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
    ...arranged,
    shelves,
    rowByKey,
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
  const showHeading = section.shelves.length > 1 || section.shelves[0]?.shelf !== "projects";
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
                revealThreadKey={props.revealThreadKey}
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
      {section.shelves.length > 0 ? (
        <section aria-label={gt`Projects`} className="shrink-0">
          {showHeading ? (
            <h2 className="px-2.5 py-1.5 text-xs font-medium text-sidebar-muted-foreground">
              {gt`Projects`}
            </h2>
          ) : null}
          {section.shelves.map(({ shelf, rows, collapsed }) => {
            const label =
              shelf === "projects" && showHeading
                ? gt`Other projects`
                : m(PROJECT_SHELF_LABELS[shelf]);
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
      ) : null}
    </>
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
  const [cutOffTitle, setCutOffTitle] = useState<string | null>(null);
  const { status, threadRef } = row;
  const rowId = `orchestrator:${row.key}`;
  const working = status?.kind === "working" ? status.threads : undefined;
  const first = working?.[0];
  const trigger =
    first && working ? (
      <button
        type="button"
        data-sidebar-action-for={rowId}
        data-project-drop={row.key}
        onContextMenu={(event) => {
          event.preventDefault();
          const position = { x: event.clientX, y: event.clientY };
          const source = contextMenuSourceOf(event.nativeEvent);
          if (threadRef) props.onThreadContextMenu(threadRef, position, source);
          else props.onProjectContextMenu(row.group, position, source);
        }}
        className="h-8 shrink-0 cursor-pointer rounded-sm text-xs tabular-nums hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={
          working.length === 1
            ? () => props.onNavigate(scopeThreadRef(first.environmentId, first.id))
            : undefined
        }
      >
        <ChatStateCount motion="sidebar" state="working" count={working.length} />
        <span className="sr-only"> {working.length === 1 ? first.title : gt`Choose a thread`}</span>
      </button>
    ) : null;
  const { title } = row.project;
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
    <li
      className={cn(
        "group/active-project relative list-none",
        trigger &&
          "flex items-center rounded-(--control-radius) pe-9 sm:pe-8 has-data-thread-move-over:bg-sidebar-row-hover has-data-thread-move-over:ring-1 has-data-thread-move-over:ring-inset has-data-thread-move-over:ring-primary/70",
        trigger &&
          (opening || (threadRef && scopedThreadKey(threadRef) === props.openThreadKey)
            ? ACTIVE_ROW_CLASS_NAME
            : "hover:bg-sidebar-row-hover"),
      )}
    >
      <ThreadRow
        rowId={rowId}
        projectDrop={row.key}
        parentId={parentId}
        threadKey={threadRef && scopedThreadKey(threadRef)}
        active={opening}
        openThreadKey={props.openThreadKey}
        revealThreadKey={props.revealThreadKey}
        revealRef={props.revealRef}
        className={cn(
          "h-8 px-(--sidebar-row-content-inset)",
          trigger
            ? "min-w-0 flex-1 bg-transparent hover:bg-transparent light:ring-0 data-thread-move-over:ring-0"
            : "pe-9 sm:pe-8",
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
            <SharedTooltipTrigger
              render={
                <span
                  ref={(name) => {
                    if (name === null) return;
                    return observeResize(name, () =>
                      setCutOffTitle(name.scrollWidth > name.clientWidth ? title : null),
                    );
                  }}
                  dir="auto"
                  className="min-w-0 truncate font-medium text-compact"
                />
              }
              label={title}
              align="start"
              // The row's own tooltip already names the project while it waits.
              disabled={cutOffTitle !== title || exactWait !== null}
            >
              {title}
            </SharedTooltipTrigger>
            {row.environmentLabel ? (
              <span className="min-w-0 shrink-[2] truncate text-sidebar-muted-foreground text-xs">
                {row.environmentLabel}
              </span>
            ) : null}
          </span>
        </span>
        <span className="shrink-0 text-sidebar-muted-foreground text-xs tabular-nums">
          {trigger || status === null ? null : status.kind === "quiet" ? (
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
      {working && working.length > 1 && trigger ? (
        <Menu>
          <MenuTrigger render={trigger} />
          <MenuPopup align="end">
            {working.map(({ id, title, environmentId }) => (
              <MenuItem
                key={scopedThreadKey(scopeThreadRef(environmentId, id))}
                onClick={() => props.onNavigate(scopeThreadRef(environmentId, id))}
              >
                <span className="max-w-72 truncate">{title}</span>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : (
        trigger
      )}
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
  projectDrop,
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
  /** The project a thread dragged onto this row moves to. */
  readonly projectDrop?: string;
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
      data-project-drop={projectDrop}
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
