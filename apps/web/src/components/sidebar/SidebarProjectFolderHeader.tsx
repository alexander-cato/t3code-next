import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  isOrchestratorRowPressing,
  resolveOrchestratorFolderDot,
  type SidebarOrchestratorRow,
} from "./SidebarOrchestrators.logic";

type FolderDot = "attention" | "failed" | "unread" | "working";

const FOLDER_DOT_PRIORITY: readonly FolderDot[] = ["attention", "failed", "working", "unread"];

const FOLDER_DOT_CLASS_NAME: Record<FolderDot, string> = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
};

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

function mergeFolderDots(first: FolderDot | null, second: FolderDot | null): FolderDot | null {
  if (first === null) return second;
  if (second === null) return first;
  return FOLDER_DOT_PRIORITY.indexOf(first) <= FOLDER_DOT_PRIORITY.indexOf(second) ? first : second;
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the folder sidebar. It reads like a shelf header: a trailing
 * count and chevron, live orchestrator status + direct orchestrator button, and a
 * status dot whenever hidden threads or the orchestrator need attention.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  orchestratorRow?: SidebarOrchestratorRow | null;
  orchestratorRows: readonly SidebarOrchestratorRow[];
  isOrchestratorOpen?: boolean;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onOpenOrchestrator?: (row: SidebarOrchestratorRow) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    group,
    collapsed,
    hiddenThreads,
    orchestratorRow = null,
    orchestratorRows,
    isOrchestratorOpen = false,
  } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const threadDot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const orchestratorDot = resolveOrchestratorFolderDot(orchestratorRows, collapsed);
  const dot = mergeFolderDots(threadDot, orchestratorDot);
  const hasCount = collapsed && hiddenThreads.length > 0;
  const hasOrchestratorAction = orchestratorRow !== null && props.onOpenOrchestrator !== undefined;
  const orchestratorPressing = orchestratorRows.some(
    (row) => row.threadRef !== null && (isOrchestratorRowPressing(row) || row.agents.length > 0),
  );
  const orchestratorPersistent =
    hasOrchestratorAction && (isOrchestratorOpen || orchestratorPressing);
  const actionStatus = orchestratorRow?.threadRef ? orchestratorRow.status?.kind : null;
  const orchestratorIconClassName = isOrchestratorOpen
    ? "size-3.5 text-sidebar-foreground"
    : actionStatus === "needs-you"
      ? "size-3.5 text-warning"
      : actionStatus === "failed"
        ? "size-3.5 text-error"
        : actionStatus === "working"
          ? "size-3.5 text-info"
          : "size-3.5";

  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ProjectFavicon
          project={group}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="size-4 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
          {group.displayName}
        </span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {/* Reserves room for the trailing action buttons without colliding with the title or chevron. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end",
            orchestratorPersistent ? "min-w-6" : null,
            hasOrchestratorAction
              ? "group-hover/project-folder:min-w-12 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-12 pointer-coarse:min-w-12"
              : "group-hover/project-folder:min-w-6 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-6 pointer-coarse:min-w-6",
            !hasCount &&
              !orchestratorPersistent &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span
              className={cn(
                "text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible",
                orchestratorPersistent && "mr-6",
              )}
            >
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {/* Trailing actions sit left of the chevron; persistent orchestrator stays anchored next to it. */}
      <span className="pointer-events-none absolute inset-y-0 right-6 flex items-center gap-0.5">
        <span className="pointer-events-auto flex opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New thread in ${{ project: group.displayName }}`}
                onClick={() => props.onNewThread(group)}
              />
            }
            label={
              <>
                <T>
                  New thread in <Var>{group.displayName}</Var>
                </T>
              </>
            }
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        </span>
        {hasOrchestratorAction ? (
          <span
            className={cn(
              "pointer-events-auto flex",
              orchestratorPersistent
                ? "opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
            )}
          >
            <SharedTooltipTrigger
              render={
                <Button
                  data-sidebar-action-for={rowId}
                  data-testid="sidebar-project-folder-orchestrator"
                  size="icon-xs"
                  variant={isOrchestratorOpen ? "secondary" : "ghost-muted"}
                  aria-label={gt`Open ${{ project: group.displayName }} orchestrator`}
                  onClick={() => props.onOpenOrchestrator?.(orchestratorRow)}
                />
              }
              label={gt`Open ${{ project: group.displayName }} orchestrator`}
            >
              <NetworkIcon aria-hidden className={orchestratorIconClassName} />
            </SharedTooltipTrigger>
          </span>
        ) : null}
      </span>
    </li>
  );
});
