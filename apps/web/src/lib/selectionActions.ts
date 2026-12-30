import { isElementOfAnyWindow } from "./ownerWindow";

export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
const SELECTION_TOOLBAR_GAP = 6;
const SELECTION_TOOLBAR_MARGIN = 8;
// Where the cursor lands inside the toolbar: on its first action, past the border and padding.
const RELEASE_INSET = { x: 16, y: 14 };

export type SelectionPoint = { x: number; y: number };

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
export function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar with its first action under `release`, where a mouse drag let go.
 * Near the right edge it drops just below `release` instead, so a later action is never under the
 * cursor. Without `release` (keyboard, touch, multi-click, scroll restore) it sits above the
 * selection at `anchorLeft`, or below it. It stays inside `bounds` and the window.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    release?: SelectionPoint | null;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, release, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height;
  const x = Math.max(
    minLeft,
    Math.min(release ? release.x - RELEASE_INSET.x : anchorLeft, maxLeft),
  );
  if (release) {
    const onCursor = release.y - RELEASE_INSET.y;
    if (release.x - RELEASE_INSET.x <= maxLeft && onCursor >= minTop && onCursor <= maxTop) {
      return { x, y: onCursor };
    }
    const below = release.y + SELECTION_TOOLBAR_GAP;
    const above = release.y - SELECTION_TOOLBAR_GAP - size.height;
    // A drag can let go over the composer or above the timeline.
    return { x, y: Math.max(minTop, Math.min(below <= maxTop ? below : above, maxTop)) };
  }
  const above = Math.max(selection.top, bounds.top) - SELECTION_TOOLBAR_GAP - size.height;
  const below = Math.min(selection.bottom, bounds.bottom) + SELECTION_TOOLBAR_GAP;
  return {
    x,
    // A selection that fills the viewport leaves room on neither side, so the toolbar pins to its top.
    y: above >= minTop ? above : below <= maxTop ? below : minTop,
  };
}

/** The timeline can extend behind the side panels. Only the message column is clear. */
export function resolveSelectionToolbarSpace({
  bounds,
  source,
  selection,
  viewport,
}: {
  bounds: SelectionRect;
  source: SelectionRect;
  selection: SelectionRect;
  viewport: SelectionRect;
}) {
  const left = Math.max(
    source.left,
    Math.max(bounds.left, viewport.left) + SELECTION_TOOLBAR_MARGIN,
  );
  const right = Math.min(
    source.right,
    Math.min(bounds.right, viewport.right) - SELECTION_TOOLBAR_MARGIN,
  );
  // When pinch-panning clips the column, extend only enough to keep the editor usable.
  const minHeight = Math.min(120, bounds.bottom - bounds.top);
  const top =
    Math.max(viewport.top, Math.min(bounds.top, viewport.bottom - minHeight)) +
    SELECTION_TOOLBAR_MARGIN;
  const bottom =
    Math.min(viewport.bottom, Math.max(bounds.bottom, viewport.top + minHeight)) -
    SELECTION_TOOLBAR_MARGIN;
  const minWidth = Math.min(160, source.right - source.left);
  const screenLeft = viewport.left + SELECTION_TOOLBAR_MARGIN;
  const screenRight = viewport.right - SELECTION_TOOLBAR_MARGIN;
  return {
    left: Math.max(screenLeft, Math.min(left, screenRight - minWidth)),
    right: Math.min(screenRight, Math.max(right, screenLeft + minWidth)),
    top,
    bottom,
    above: Math.min(bottom, selection.top - SELECTION_TOOLBAR_GAP) - top,
    below: bottom - Math.max(top, selection.bottom + SELECTION_TOOLBAR_GAP),
  };
}

type SelectionRect = { left: number; top: number; right: number; bottom: number };

/** The boxes that clip `element`'s content, from itself up to but excluding `until`. */
export function selectionClipRects(element: Element | null, until: Element | null = null) {
  const clips: SelectionRect[] = [];
  for (let current = element; current && current !== until; current = current.parentElement) {
    const style = getComputedStyle(current);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = current.getBoundingClientRect();
    const left = bounds.left + current.clientLeft;
    const top = bounds.top + current.clientTop;
    clips.push({
      left: clipX ? left : -Infinity,
      right: clipX ? left + current.clientWidth : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + current.clientHeight : Infinity,
    });
  }
  return clips;
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  const { left, top, right, bottom } = intersectSelectionRects(rect, clips);
  return right > left && bottom > top;
}

export function intersectSelectionRects(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  isEditing = () => false,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  isEditing?: () => boolean;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. The action must then sit clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  /** `release` is where a single-click mouse or pen drag let go; null for every other selection. */
  onSelection: (
    release: SelectionPoint | null,
    pointerType: string | null,
    immediate: boolean,
  ) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  let pointerDown = false;
  let outsideTouch: PointerEvent | null = null;
  let pointerType: string | null = null;
  let extendingWithKeyboard = false;
  let keyboardStart: Range | null = null;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let restoreOnFocus = false;
  let release: SelectionPoint | null = null;
  let timer: number | null = null;
  let frame: number | null = null;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);
  const isResizeHandle = (target: EventTarget | null) =>
    isEditing() &&
    isElementOfAnyWindow(target) &&
    target.closest('[role="separator"][aria-orientation], [data-sidebar="rail"]');
  const currentRange = () => {
    const selection = document.getSelection();
    return selection?.rangeCount ? selection.getRangeAt(0) : null;
  };

  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const clearOutsideTouch = () => {
    if (!outsideTouch) return;
    outsideTouch = null;
    view.removeEventListener("pointermove", trackOutsideTouch, true);
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = extendingWithKeyboard = false;
    clearOutsideTouch();
    keyboardStart = null;
    dismissed = true;
    restorable = restoreOnFocus = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const onContextMenu = () => {
    cancel();
    onDismiss("interaction");
  };
  const schedule = (delay: number, point: SelectionPoint | null = null) => {
    restorable = true;
    release = point;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(point, pointerType, false);
      });
    }, delay);
  };
  const onPointerDown = (event: PointerEvent) => {
    clearOutsideTouch();
    if (!event.isPrimary) return;
    if (isActionTarget(event.target) || isResizeHandle(event.target)) {
      cancel();
      return;
    }
    // A second contact or pointercancel turns an apparent outside tap into a pinch or pan.
    if (event.pointerType === "touch" && isEditing()) {
      outsideTouch = event;
      view.addEventListener("pointermove", trackOutsideTouch, true);
      return;
    }
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = extendingWithKeyboard = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary || outsideTouch !== null) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    pointerType = event.pointerType;
    dismissed = !gestureActive;
  };
  const trackOutsideTouch = (event: PointerEvent) => {
    if (!outsideTouch || event.pointerId !== outsideTouch.pointerId) return;
    const distance = Math.hypot(
      event.clientX - outsideTouch.clientX,
      event.clientY - outsideTouch.clientY,
    );
    if (distance > 8) clearOutsideTouch();
    else if (event.type === "pointerup") dismiss();
  };
  const onPointerUp = (event: PointerEvent) => {
    trackOutsideTouch(event);
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    if (event.isPrimary && event.button === 0) pointerDown = false;
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    if (event.detail >= 2 && !immediateMultiClick) {
      schedule(SELECTION_MULTI_CLICK_INTERVAL_MS);
    } else {
      restorable = true;
      // Under a finger the actions would be hidden.
      release =
        event.detail >= 2 || pointerType === "touch"
          ? null
          : { x: event.clientX, y: event.clientY };
      onSelection(release, pointerType, true);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = false;
      dismissed = false;
      if (
        event.shiftKey &&
        (event.target === document.body || event.composedPath().includes(element)) &&
        /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/.test(event.key)
      ) {
        if (!extendingWithKeyboard) keyboardStart = currentRange()?.cloneRange() ?? null;
        extendingWithKeyboard = true;
        pointerType = "keyboard";
      } else if (!extendingWithKeyboard) {
        pointerType = null;
      }
    }
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key !== "Shift" || !extendingWithKeyboard || event.shiftKey) return;
    extendingWithKeyboard = false;
    const start = keyboardStart;
    keyboardStart = null;
    const range = currentRange();
    if (
      !range ||
      range.collapsed ||
      (start &&
        range.startContainer === start.startContainer &&
        range.startOffset === start.startOffset &&
        range.endContainer === start.endContainer &&
        range.endOffset === start.endOffset)
    ) {
      return;
    }
    restorable = true;
    onSelection(null, "keyboard", true);
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target) || isResizeHandle(event.target)) cancel();
    else if (!pointerDown && (extendingWithKeyboard || getActionElement?.())) dismiss();
  };
  const dismissUnlessEditing = () => {
    clearOutsideTouch();
    if (!isEditing()) dismiss();
  };
  const onBlur = () => {
    // Focus inside the action element cancels the observer while its actions stay shown.
    const restore = (!dismissed && restorable) || Boolean(getActionElement?.());
    dismiss();
    restoreOnFocus = restore;
  };
  const onFocus = () => {
    if (!restoreOnFocus) return;
    restoreOnFocus = dismissed = false;
    schedule(0, release);
  };
  const scrollMovesSelection = (scroller: Node) => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) return true;
    const range = selection.getRangeAt(0);
    const common = range.commonAncestorContainer;
    // A selection in a shadow tree is outside `element` here, so what moves it is unknown.
    if (!element.contains(common) || scroller.contains(common)) return true;
    if (!range.intersectsNode(scroller)) return false;
    // A triple-click range can end at offset 0 of the next block without selecting its text.
    const inside = range.cloneRange();
    if (!scroller.contains(range.startContainer)) inside.setStart(scroller, 0);
    if (!scroller.contains(range.endContainer)) inside.setEnd(scroller, scroller.childNodes.length);
    return inside.toString() !== "";
  };
  const onScroll = (event: Event) => {
    // Reflow can scroll the timeline while a focused comment follows its source.
    if (isEditing()) return;
    if (!scrollMovesSelection(event.target as Node)) return;
    cancelPending();
    release = null;
    // Autoscroll during a drag must not cancel that gesture's eventual release.
    if (!pointerDown && !extendingWithKeyboard) {
      if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SCROLL_SETTLE_MS);
      else dismissed = true;
    }
    onDismiss("cancel");
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", dismissUnlessEditing);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  // Capture ends the extension before an element's own keyup listener reports a selection that
  // document.getSelection() cannot see, such as one inside the file editor.
  document.addEventListener("keyup", onKeyUp, true);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", onBlur);
  view.addEventListener("focus", onFocus);
  view.addEventListener("resize", dismissUnlessEditing);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    selectionChanged() {
      if (isActionTarget(document.activeElement)) return;
      if (pointerDown || gestureActive) {
        onDismiss("cancel");
      } else if (!extendingWithKeyboard && !dismissed && timer === null && frame === null) {
        schedule(0);
      }
    },
    dispose() {
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", dismissUnlessEditing);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keyup", onKeyUp, true);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", onBlur);
      view.removeEventListener("focus", onFocus);
      view.removeEventListener("resize", dismissUnlessEditing);
    },
  };
}
