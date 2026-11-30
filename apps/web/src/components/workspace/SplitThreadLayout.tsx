import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Columns2Icon, Maximize2Icon, PanelTopIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import { isElectron } from "../../env";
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
  MIN_PANE_WIDTH_PX,
  resizePaneSizes,
  updateWorkspaceLayout,
  useWorkspaceLayoutStore,
  visiblePaneCount,
  visiblePaneSizes,
} from "../../workspaceLayoutStore";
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

const KEYBOARD_RESIZE_STEP = 0.02;

/**
 * The routed thread with the split panes beside it. The main pane always renders through the same
 * element, so opening or closing a pane never remounts its chat. Panes that do not fit the width
 * wait off screen; the store keeps them for a wider window.
 */
export function SplitThreadLayout({
  mainThreadKey,
  enabled,
  children,
}: {
  readonly mainThreadKey: string | null;
  /** False under Settings or Usage, where only the main thread stays mounted. */
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const storedPanes = useWorkspaceLayoutStore((state) => state.panes);
  const storedSizes = useWorkspaceLayoutStore((state) => state.paneSizes);
  const openablePanes = useOpenableThreadKeys(storedPanes);
  const containerRef = useRef<HTMLDivElement>(null);
  const [fitCount, setFitCount] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the layout's width to know how many panes fit
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    return observeResize(element, (entries) => {
      const entry = entries.at(-1);
      if (entry) setFitCount(visiblePaneCount(Number.MAX_SAFE_INTEGER, entry.contentRect.width));
    });
  }, []);

  const shownPanes =
    enabled && mainThreadKey !== null
      ? storedPanes
          .map((key, index) => ({ key, storeIndex: index + 1 }))
          .filter(({ key }) => key !== mainThreadKey && openablePanes.includes(key))
          .slice(0, fitCount)
      : [];
  const sizes = visiblePaneSizes(
    [storedSizes[0] ?? 1, ...shownPanes.map(({ storeIndex }) => storedSizes[storeIndex] ?? 1)],
    shownPanes.length,
  );
  const split = shownPanes.length > 0;
  const mainRef = mainThreadKey === null ? null : parseScopedThreadKey(mainThreadKey);

  return (
    <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1">
      <div
        data-split-main-pane
        // Fixed titlebar controls inside the main chat stay over the main pane, not the last split.
        className={cn("relative flex min-h-0 min-w-0 flex-col", split && "[contain:layout]")}
        style={{ flex: `${sizes[0]} 1 0px`, minWidth: split ? MIN_PANE_WIDTH_PX : undefined }}
      >
        {children}
        {enabled && mainRef !== null ? (
          <SplitDropZone environmentId={mainRef.environmentId} mainThreadKey={mainThreadKey} />
        ) : null}
      </div>
      {shownPanes.map(({ key }, index) => (
        <SplitPaneSlot
          key={key}
          threadKey={key}
          sizes={sizes}
          paneIndex={index + 1}
          last={index === shownPanes.length - 1}
          containerRef={containerRef}
          onResize={(nextSizes) =>
            commitVisibleSizes(nextSizes, [0, ...shownPanes.map(({ storeIndex }) => storeIndex)])
          }
        />
      ))}
    </div>
  );
}

/** Writes the shown panes' widths back, keeping the share of panes too wide to show. */
function commitVisibleSizes(visibleSizes: readonly number[], storeIndexes: readonly number[]) {
  updateWorkspaceLayout((layout) => {
    const shownTotal = storeIndexes.reduce((sum, index) => sum + (layout.paneSizes[index] ?? 0), 0);
    if (!(shownTotal > 0)) return layout;
    const paneSizes = [...layout.paneSizes];
    storeIndexes.forEach((storeIndex, index) => {
      paneSizes[storeIndex] = (visibleSizes[index] ?? 0) * shownTotal;
    });
    return { ...layout, paneSizes };
  });
}

function SplitPaneSlot(props: {
  readonly threadKey: string;
  /** Width fractions of every shown pane, the main one first. */
  readonly sizes: readonly number[];
  /** This pane's index in `sizes`; its divider sits between it and the one before. */
  readonly paneIndex: number;
  readonly last: boolean;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly onResize: (sizes: number[]) => void;
}) {
  const gt = useGT();
  const { sizes, paneIndex } = props;
  const leftSize = sizes[paneIndex - 1]!;
  const size = sizes[paneIndex]!;
  const minFraction = () =>
    MIN_PANE_WIDTH_PX / Math.max(props.containerRef.current?.getBoundingClientRect().width ?? 0, 1);
  const drag = useResizeDrag<HTMLDivElement>((event) => {
    const right = event.currentTarget.parentElement;
    const left = right?.previousElementSibling;
    if (!(right instanceof HTMLElement) || !(left instanceof HTMLElement)) return null;
    const leftWidth = left.getBoundingClientRect().width;
    const pairWidth = leftWidth + right.getBoundingClientRect().width;
    const pairSize = leftSize + size;
    const leftAt = (width: number) => (width / pairWidth) * pairSize;
    return {
      width: leftWidth,
      edge: "right",
      bounds: { min: MIN_PANE_WIDTH_PX, max: pairWidth - MIN_PANE_WIDTH_PX },
      // Writes the flex weights straight to the two panes, so the chats do not re-render per frame.
      resize: (width) => {
        left.style.flexGrow = String(leftAt(width));
        right.style.flexGrow = String(pairSize - leftAt(width));
        return width;
      },
      finish: (width, moved) => {
        if (moved)
          props.onResize(
            sizes.with(paneIndex - 1, leftAt(width)).with(paneIndex, pairSize - leftAt(width)),
          );
      },
      cleanup: (committed) => {
        if (committed) return;
        left.style.flexGrow = String(leftSize);
        right.style.flexGrow = String(size);
      },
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
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" ? -KEYBOARD_RESIZE_STEP : KEYBOARD_RESIZE_STEP;
    props.onResize(resizePaneSizes(sizes, paneIndex - 1, step, minFraction()));
  };
  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-col border-l border-border"
      style={{ flex: `${size} 1 0px`, minWidth: MIN_PANE_WIDTH_PX }}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={gt("Resize split view")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round((leftSize / (leftSize + size)) * 100)}
        className="group absolute inset-y-0 -left-1 z-40 w-2 cursor-col-resize touch-none select-none outline-none"
        {...handlers}
        onKeyDown={onKeyDown}
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-primary/50 group-focus-visible:bg-primary/60 group-active:bg-primary/60"
        />
      </div>
      <SplitThreadPane threadKey={props.threadKey} ownsTitleBarEnd={props.last} />
    </div>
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
  if (threadRef === null || shell === null) return null;
  const title = shell.title.trim() || gt("Untitled thread");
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
          aria-label={gt("Make this the main thread")}
          title={gt("Make this the main thread")}
          onClick={promote}
        >
          <Maximize2Icon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="[-webkit-app-region:no-drag]"
          aria-label={gt("Close split pane")}
          title={gt("Close split pane")}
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

/**
 * While a thread is dragged out of the sidebar or palette, the main pane's top edge opens it in a
 * new tab and its right edge opens it beside.
 */
function SplitDropZone({
  environmentId,
  mainThreadKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly mainThreadKey: string | null;
}) {
  const dragging = useThreadContextDragActive();
  return dragging ? (
    <>
      <WorkspaceDropTarget
        environmentId={environmentId}
        targetKey={`tab:${mainThreadKey ?? ""}`}
        placement="tab"
      />
      <WorkspaceDropTarget
        environmentId={environmentId}
        targetKey={`split:${mainThreadKey ?? ""}`}
        placement="split"
      />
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
  readonly placement: "tab" | "split";
}) {
  const gt = useGT();
  const router = useRouter();
  const targetRef = useRef<HTMLDivElement>(null);
  useThreadContextDrop(targetRef, environmentId, targetKey, (refs) => {
    const ref: ScopedThreadRef | undefined = refs[0];
    if (!ref) return;
    if (placement === "tab") openThreadInNewTab(router, ref);
    else openThreadInSplit(router, ref);
  });
  return (
    <div
      ref={targetRef}
      {...threadContextDropTargetProps()}
      className={cn(
        "absolute z-30 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/40 bg-background/80 text-sm text-muted-foreground backdrop-blur-sm data-[thread-context-over=true]:border-primary data-[thread-context-over=true]:bg-primary/10 data-[thread-context-over=true]:text-foreground",
        placement === "tab"
          ? "top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[calc(min(max(25%,7rem),18rem)+1rem)] left-2 h-12"
          : "inset-y-2 right-2 w-1/4 min-w-28 max-w-72 flex-col",
      )}
    >
      {placement === "tab" ? (
        <PanelTopIcon className="size-5" />
      ) : (
        <Columns2Icon className="size-5" />
      )}
      <span className="px-3 text-center">
        {placement === "tab" ? gt("Drop to open in a new tab") : gt("Drop to open beside")}
      </span>
    </div>
  );
}
