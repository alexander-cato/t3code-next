import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Maximize2Icon, PanelRightIcon, PanelTopIcon, Rows2Icon, XIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useResizeDrag } from "../../hooks/useResizeDrag";
import { observeResize } from "../../lib/observeResize";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import {
  closeSplitPane,
  openThreadInNewTab,
  openThreadInSplit,
  promoteSplitPane,
} from "../../workspaceActions";
import {
  selectThreadRightPanelState,
  showPanelOnPage,
  useRightPanelStore,
} from "../../rightPanelStore";
import { updateWorkspaceLayout, useWorkspaceLayoutStore } from "../../workspaceLayoutStore";
import {
  MAIN_PANE,
  listWorkspacePanes,
  measureWorkspace,
  paneKey,
  resizeWorkspaceSplit,
  type WorkspacePane,
} from "../../workspacePaneTree";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import {
  threadContextDropTargetProps,
  useThreadContextDragActive,
  useThreadContextDrop,
} from "../chat/threadContextDrag";
import { Button } from "../ui/button";
import { ThreadActivityDot } from "./ThreadActivityDot";
import { useOpenableThreadKeys } from "./useOpenableThreadKeys";
import { SPLIT_PANE_THREAD_ATTRIBUTE } from "./WorkspaceNavigation";

import { WorkspaceToolPanesContext } from "./workspaceToolPanes";

const KEYBOARD_RESIZE_STEP = 0.02;
type WorkspaceDivider = ReturnType<typeof measureWorkspace>["dividers"][number];

export function SplitThreadLayout({
  mainThreadKey,
  enabled,
  children,
}: {
  readonly mainThreadKey: string | null;
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const tree = useWorkspaceLayoutStore((state) => (enabled ? state.paneTree : MAIN_PANE));
  const mainRef = mainThreadKey === null ? null : parseScopedThreadKey(mainThreadKey);
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, enabled ? mainRef : null).surfaces,
  );
  const openable = useOpenableThreadKeys(
    listWorkspacePanes(tree).flatMap((pane) => (pane.kind === "chat" ? [pane.threadKey] : [])),
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [toolTargets, setToolTargets] = useState<ReadonlyMap<string, HTMLDivElement>>(
    () => new Map(),
  );
  const [resize, setResize] = useState<{
    split: WorkspaceDivider["split"];
    fraction: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the space available to the splits
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    return observeResize(element, (entries) => {
      const rect = entries.at(-1)?.contentRect;
      if (rect) setSize({ width: rect.width, height: rect.height });
    });
  }, []);

  const placed = measureWorkspace(
    resize ? resizeWorkspaceSplit(tree, resize.split, resize.fraction) : tree,
    size.width,
    size.height,
    (pane) => {
      if (!enabled || mainThreadKey === null || pane.kind === "main") return false;
      if (pane.kind === "chat") {
        return pane.threadKey !== mainThreadKey && openable.includes(pane.threadKey);
      }
      return (
        pane.threadKey === mainThreadKey &&
        panelSurfaces.some((surface) => surface.id === pane.surfaceId && surface.kind === pane.kind)
      );
    },
  );

  // Key each pane independently of the tree structure so splitting never remounts a chat.
  return (
    <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1">
      <WorkspaceToolPanesContext
        value={enabled && mainRef ? { targets: toolTargets, container: containerRef } : null}
      >
        {placed.panes.map(({ pane, rect }) => {
          const key = paneKey(pane);
          const main = pane.kind === "main";
          const split = placed.panes.length > 1;
          const ownsTitleBarEnd = rect.top === 0 && rect.left + rect.width >= size.width - 1;
          return (
            <div
              key={key}
              data-split-main-pane={main || undefined}
              className={cn(
                "absolute flex min-h-0 min-w-0 flex-col",
                split ? "[contain:layout]" : "inset-0",
              )}
              style={split ? rect : undefined}
            >
              {main ? (
                children
              ) : pane.kind === "chat" ? (
                <SplitThreadPane threadKey={pane.threadKey} ownsTitleBarEnd={ownsTitleBarEnd} />
              ) : (
                <SplitToolPane
                  pane={pane}
                  ownsTitleBarEnd={ownsTitleBarEnd}
                  setToolTargets={setToolTargets}
                />
              )}
              {enabled && mainRef !== null ? (
                <SplitDropZone environmentId={mainRef.environmentId} targetKey={key} />
              ) : null}
            </div>
          );
        })}
      </WorkspaceToolPanesContext>
      {placed.dividers.map((divider) => (
        <SplitDivider key={divider.key} divider={divider} onPreview={setResize} />
      ))}
    </div>
  );
}

function SplitDivider({
  divider,
  onPreview,
}: {
  readonly divider: WorkspaceDivider;
  readonly onPreview: (next: { split: WorkspaceDivider["split"]; fraction: number } | null) => void;
}) {
  const gt = useGT();
  const { position, size, min, max, rect } = divider;
  const horizontal = divider.split.direction === "horizontal";
  function commit(split: WorkspaceDivider["split"], fraction: number) {
    updateWorkspaceLayout((layout) => ({
      ...layout,
      paneTree: resizeWorkspaceSplit(layout.paneTree, split, fraction),
    }));
  }
  const drag = useResizeDrag<HTMLDivElement>(() => {
    // The projected divider changes during a drag. Pointer-down captures the saved branch.
    const split = divider.split;
    if (max <= min) return null;
    return {
      width: position,
      edge: "right",
      axis: horizontal ? "x" : "y",
      focusHandle: true,
      bounds: { min, max },
      resize: (length) => {
        onPreview({ split, fraction: length / size });
        return length;
      },
      finish: (length, moved) => {
        if (moved) commit(split, length / size);
      },
      cleanup: () => onPreview(null),
    };
  });
  const handlers = {
    ref: drag.ref,
    onPointerDown: drag.onPointerDown,
    onPointerMove: drag.onPointerMove,
    onPointerUp: drag.onPointerUp,
    onPointerCancel: drag.onPointerCancel,
    onLostPointerCapture: drag.onLostPointerCapture,
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const backwards = horizontal ? "ArrowLeft" : "ArrowUp";
    const forwards = horizontal ? "ArrowRight" : "ArrowDown";
    if (event.key !== backwards && event.key !== forwards) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = size * KEYBOARD_RESIZE_STEP * (event.key === backwards ? -1 : 1);
    const next = Math.min(max, Math.max(min, position + delta));
    if (next !== position) commit(divider.split, next / size);
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      aria-label={gt`Resize split view`}
      aria-valuemin={Math.round((min / size) * 100)}
      aria-valuemax={Math.round((max / size) * 100)}
      aria-valuenow={Math.round((position / size) * 100)}
      className={cn(
        "group absolute z-40 touch-none select-none outline-none",
        horizontal ? "-ml-1 cursor-col-resize" : "-mt-1 cursor-row-resize",
      )}
      style={horizontal ? { ...rect, width: 8 } : { ...rect, height: 8 }}
      {...handlers}
      onKeyDown={onKeyDown}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute bg-border group-hover:bg-primary/50 group-focus-visible:bg-primary/60 group-active:bg-primary/60",
          horizontal ? "inset-y-0 left-1/2 w-px" : "inset-x-0 top-1/2 h-px",
        )}
      />
    </div>
  );
}

function SplitToolPane({
  pane,
  ownsTitleBarEnd,
  setToolTargets,
}: {
  readonly pane: Extract<WorkspacePane, { surfaceId: string }>;
  readonly ownsTitleBarEnd: boolean;
  readonly setToolTargets: React.Dispatch<
    React.SetStateAction<ReadonlyMap<string, HTMLDivElement>>
  >;
}) {
  const gt = useGT();
  const title =
    pane.kind === "terminal" ? gt`Terminal` : pane.kind === "preview" ? gt`Browser` : gt`Changes`;
  const { surfaceId } = pane;
  const registerTarget = useStableCallback((element: HTMLDivElement | null) => {
    setToolTargets((previous) => {
      if (element === null ? !previous.has(surfaceId) : previous.get(surfaceId) === element) {
        return previous;
      }
      const next = new Map(previous);
      if (element) next.set(surfaceId, element);
      else next.delete(surfaceId);
      return next;
    });
  });
  function returnToPanel() {
    closeSplitPane(paneKey(pane));
    const ref = parseScopedThreadKey(pane.threadKey);
    if (ref) useRightPanelStore.getState().activateSurface(ref, surfaceId);
  }
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={title}>
      <header
        className={cn(
          "flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-3",
          isElectron && ownsTitleBarEnd && "wco:pr-(--workspace-native-controls-inset)",
        )}
      >
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Return to right panel`}
          title={gt`Return to right panel`}
          onClick={returnToPanel}
        >
          <PanelRightIcon />
        </Button>
      </header>
      <div
        ref={registerTarget}
        data-workspace-terminal-surface={pane.kind === "terminal" ? surfaceId : undefined}
        tabIndex={-1}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      />
    </section>
  );
}

function SplitThreadPane(props: {
  readonly threadKey: string;
  /** The rightmost pane's header sits under the window controls on desktop. */
  readonly ownsTitleBarEnd: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  // Built here from the key alone, so a layout re-render does not re-render the embedded chat.
  const promote = () => promoteSplitPane(router, props.threadKey);
  const close = () => closeSplitPane(props.threadKey);
  const threadRef = parseScopedThreadKey(props.threadKey);
  const shell = useQuietThreadShell(threadRef);
  const showPanel = useStableCallback(promote);
  const { threadKey } = props;
  const visible = shell !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the split has no panel of its own, so a panel open promotes it while mounted
  useEffect(() => {
    const ref = parseScopedThreadKey(threadKey);
    if (visible && ref) return showPanelOnPage(ref, showPanel);
  }, [showPanel, threadKey, visible]);
  if (threadRef === null || shell === null) return null;
  const title = shell.title.trim() || gt`Untitled thread`;
  // The diff panel and terminal belong to the main view, so both make this thread the main one.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: promote,
    runShellCommand: promote,
  };
  return (
    <section
      aria-label={title}
      {...{ [SPLIT_PANE_THREAD_ATTRIBUTE]: props.threadKey }}
      // The attribute is how the embedded chat knows the keyboard is meant for it.
      data-side-chat-pane
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <header
        className={cn(
          "flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 border-b border-border pr-1.5 pl-3",
          isElectron && "drag-region",
          isElectron && props.ownsTitleBarEnd && "wco:pr-(--workspace-native-controls-inset)",
        )}
      >
        <ThreadActivityDot thread={shell} />
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium [-webkit-app-region:no-drag]"
          onClick={promote}
        >
          {title}
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="[-webkit-app-region:no-drag]"
          aria-label={gt`Make this the main thread`}
          title={gt`Make this the main thread`}
          onClick={promote}
        >
          <Maximize2Icon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="[-webkit-app-region:no-drag]"
          aria-label={gt`Close split pane`}
          title={gt`Close split pane`}
          onClick={close}
        >
          <XIcon />
        </Button>
      </header>
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </section>
  );
}

function SplitDropZone({
  environmentId,
  targetKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
}) {
  const dragging = useThreadContextDragActive();
  return dragging ? (
    <>
      {targetKey === "main" ? (
        <WorkspaceDropTarget environmentId={environmentId} targetKey={targetKey} placement="tab" />
      ) : null}
      <WorkspaceDropTarget environmentId={environmentId} targetKey={targetKey} placement="right" />
      <WorkspaceDropTarget environmentId={environmentId} targetKey={targetKey} placement="below" />
    </>
  ) : null;
}

function WorkspaceDropTarget({
  environmentId,
  targetKey,
  placement,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly placement: "tab" | "right" | "below";
}) {
  const gt = useGT();
  const router = useRouter();
  const targetRef = useRef<HTMLDivElement>(null);
  useThreadContextDrop(targetRef, environmentId, JSON.stringify([targetKey, placement]), (refs) => {
    const ref: ScopedThreadRef | undefined = refs[0];
    if (!ref) return;
    if (placement === "tab") openThreadInNewTab(router, ref);
    else
      openThreadInSplit(router, ref, placement === "right" ? "horizontal" : "vertical", targetKey);
  });
  const Icon =
    placement === "tab" ? PanelTopIcon : placement === "right" ? PanelRightIcon : Rows2Icon;
  return (
    <div
      ref={targetRef}
      {...threadContextDropTargetProps()}
      className={cn(
        "absolute z-30 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/40 bg-background/80 text-sm text-muted-foreground backdrop-blur-sm data-[thread-context-over=true]:border-primary data-[thread-context-over=true]:bg-primary/10 data-[thread-context-over=true]:text-foreground",
        placement === "tab" &&
          "top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[calc(min(max(25%,7rem),18rem)+1rem)] left-2 h-12",
        placement === "right" && "top-2 right-2 bottom-2 w-1/4 min-w-28 max-w-72 flex-col",
        placement === "below" && "right-[calc(min(max(25%,7rem),18rem)+1rem)] bottom-2 left-2 h-14",
      )}
    >
      <Icon className="size-5" />
      <span className="px-3 text-center">
        {placement === "tab"
          ? gt`Drop to open in a new tab`
          : placement === "right"
            ? gt`Drop to open beside`
            : gt`Drop to open below`}
      </span>
    </div>
  );
}
