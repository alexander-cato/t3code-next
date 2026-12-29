import { useRef } from "react";

import { observeResize } from "~/lib/observeResize";

import {
  filterVisibleThreadListThreads,
  type VisibleThreadListThread,
} from "@t3tools/client-runtime/state/thread-list";

// AppSidebarLayout owns this so drawer and Settings remounts preserve the chosen project scope.
// Only route changes may widen that scope; scroll position is lost on remount.
// Leaving Settings commits the router's location before its matches, briefly hiding thread params.
// Ignore null keys so the same thread does not look new during that gap.
export interface SidebarRouteReveal {
  observedKey: string | null;
  pendingKey: string | null;
  // A draft's first send names its thread without navigating; the user is not looking for it.
  pendingInPlace?: boolean;
}

function pendingSidebarRouteReveal(
  reveal: SidebarRouteReveal,
  routeKey: string | null,
  inPlace = false,
): string | null {
  if (routeKey === null) return null;
  if (reveal.observedKey !== routeKey) {
    // The thread the app loads on is no move the user made, so the list stays at its top.
    const loadedHere = reveal.observedKey === null;
    reveal.observedKey = routeKey;
    reveal.pendingKey = routeKey;
    reveal.pendingInPlace = inPlace || loadedHere;
  }
  return reveal.pendingKey;
}

function completeSidebarRouteReveal(reveal: SidebarRouteReveal): void {
  reveal.pendingKey = null;
}

const REVEAL_MARGIN_PX = 48;

function scrollerOf(row: HTMLElement): HTMLElement | null {
  for (let node = row.parentElement; node !== null; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

/**
 * Scrolls the list only for a row none of which shows, and stops a margin short of the edge so the
 * row is not cut off there. A row that shows at all is found, and moving the list would only lose
 * the user's place in it.
 */
function scrollHiddenRowIntoView(row: HTMLElement): void {
  const scroller = scrollerOf(row);
  if (scroller === null) return;
  const view = scroller.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (box.bottom > view.top && box.top < view.bottom) return;
  const margin = Math.max(0, Math.min(REVEAL_MARGIN_PX, (view.height - box.height) / 2));
  scroller.scrollTop +=
    box.top < view.top ? box.top - view.top - margin : box.bottom - view.bottom + margin;
}

// Each route change and each later mount scroll to the open thread once. Render records
// the route, so a thread left before its row mounted still counts as a change.
// The row can mount after the route, once its shells arrive, so its ref scrolls.
export function useActiveRowReveal(
  reveal: SidebarRouteReveal,
  routeKey: string | null,
  inPlace = false,
) {
  const mountRevealOwed = useRef(true);
  pendingSidebarRouteReveal(reveal, routeKey, inPlace);
  // Returns a ref cleanup while it waits on a hidden row, so an unmount releases the wait.
  const revealRow = (row: HTMLElement | null, rowKey: string): (() => void) | undefined => {
    if (row === null) return undefined;
    if (reveal.pendingKey !== rowKey && !mountRevealOwed.current) return undefined;
    const revealInPlace = reveal.pendingKey === rowKey && reveal.pendingInPlace === true;
    // A row under the pointer was just clicked, so it is in view. Both cases skip the scroll,
    // so settle them before measuring: this runs mid-commit, where a measure forces layout.
    if (revealInPlace || row.matches(":hover")) {
      completeSidebarRouteReveal(reveal);
      mountRevealOwed.current = false;
      return undefined;
    }
    let frameId: number | null = null;
    let stopWaiting: (() => void) | null = null;
    const cancel = () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      stopWaiting?.();
      stopWaiting = null;
    };
    const attemptReveal = () => {
      frameId = null;
      if (!row.isConnected) return;
      if (reveal.pendingKey !== rowKey && !mountRevealOwed.current) return;
      if (row.matches(":hover")) {
        completeSidebarRouteReveal(reveal);
        mountRevealOwed.current = false;
        return;
      }
      // The closed narrow sheet keeps rows mounted but hidden, and opening it does not
      // re-render them, so wait for the row's outer box (outside content-visibility:auto
      // skipped descendants) to appear before spending the reveal.
      if (row.getClientRects().length === 0) {
        const observedBox = row.closest<HTMLElement>("[data-thread-item], li") ?? row;
        const observedTargets = observedBox === row ? row : [observedBox, row];
        stopWaiting = observeResize(observedTargets, (entries) => {
          if (!entries.some((e) => e.contentRect.width > 0 || e.contentRect.height > 0)) return;
          if (row.getClientRects().length === 0) return;
          stopWaiting?.();
          stopWaiting = null;
          frameId = requestAnimationFrame(attemptReveal);
        });
        return;
      }
      completeSidebarRouteReveal(reveal);
      mountRevealOwed.current = false;
      // Keyboard activation can come from a focused row scrolled out of view.
      scrollHiddenRowIntoView(row);
    };
    // Defer out of React's commit phase so layout runs once before paint rather than forcing
    // a synchronous reflow mid-commit, while still revealing content-visibility:auto rows.
    frameId = requestAnimationFrame(attemptReveal);
    return cancel;
  };
  return revealRow;
}

type RevealProject = Pick<VisibleThreadListThread, "environmentId" | "projectId"> & {
  readonly projectKey: string;
};

// Render records the route before deciding, so the first render of a new route
// already widens the scope. Only a route reveal widens: the once-per-mount
// scroll never changes a scope the user chose.
export function resolveSidebarRouteReveal(input: {
  readonly reveal: SidebarRouteReveal;
  readonly routeKey: string | null;
  readonly routeKeyInPlace: boolean;
  readonly isSearching: boolean;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly findTarget: (key: string) => VisibleThreadListThread | RevealProject | undefined;
}): {
  readonly pendingKey: string | null;
  readonly hiddenThread: VisibleThreadListThread | RevealProject | null;
} {
  const { reveal, routeKey, isSearching, scopedProjectKeys, delegatedUnderParent, findTarget } =
    input;
  const pendingKey = pendingSidebarRouteReveal(reveal, routeKey, input.routeKeyInPlace);
  // Search results replace the thread list; the reveal waits for it to return.
  const target =
    pendingKey === null || isSearching || scopedProjectKeys === null
      ? undefined
      : findTarget(pendingKey);
  const widensScope =
    target !== undefined &&
    scopedProjectKeys !== null &&
    ("projectKey" in target
      ? !scopedProjectKeys.has(target.projectKey)
      : filterVisibleThreadListThreads([target], { delegatedUnderParent }).length === 1 &&
        filterVisibleThreadListThreads([target], { scopedProjectKeys, delegatedUnderParent })
          .length === 0);
  return { pendingKey, hiddenThread: widensScope ? target : null };
}
