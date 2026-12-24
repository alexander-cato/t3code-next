import { useAtomValue } from "@effect/atom-react";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { MessageSquarePlusIcon, MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import {
  type MouseEvent,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  resolveSelectionToolbarSpace,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isMacPlatform } from "~/lib/utils";
import {
  chatMarkdownClipboardPayload,
  type MarkdownClipboardPayload,
} from "@t3tools/shared/markdownClipboard";
import { registerCommands } from "~/shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";

type CitationMode = "1" | "2" | "3";
type SelectionToolbarProps = {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  /** Starts a new chat in the project whose unsent draft cites the selection. */
  onNewChat?: ((citation: AssistantCitation) => void) | undefined;
  /** Reads a reply aloud from the start of the selection. */
  readFromHere?: {
    readonly canRead: (messageId: MessageId) => boolean;
    readonly read: (messageId: MessageId, node: Node, offset: number) => void;
  };
};

export function AssistantSelectionToolbar(props: SelectionToolbarProps) {
  const hiddenThread = use(HiddenThreadContext);
  if (hiddenThread) return null;
  return (
    <VisibleAssistantSelectionToolbar
      key={JSON.stringify([props.threadRef.environmentId, props.threadRef.threadId])}
      {...props}
    />
  );
}

function VisibleAssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  onAskInSideChat,
  onNewChat,
  readFromHere,
}: SelectionToolbarProps) {
  const [capturedSelection, setSelection] = useState<{
    citation: AssistantCitation;
    copyRange: Range;
    interactive: boolean;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft" | "release"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [sourceUnavailable, setSourceUnavailable] = useState(false);
  const [mode, setMode] = useState<CitationMode>("1");
  const [comment, setComment] = useState("");
  const toolbarRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftLayout = useRef<{ above?: boolean; previousEnd: number }>({ previousEnd: 0 });
  const draftActionsRef = useRef<HTMLDivElement>(null);
  const readRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const clipboardPayload = useRef<MarkdownClipboardPayload | null>(null);
  const enterPressed = useRef(false);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const mac = isMacPlatform(navigator.platform);
  const selection =
    capturedSelection?.sourceAnchor.viewport === viewport ? capturedSelection : null;
  const tooLong =
    !!selection && selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const modes = [
    {
      id: "1" as const,
      action: onCite,
      icon: QuoteIcon,
      label: gt({ context: "verb, button that quotes the selected text" })`Cite`,
      actionLabel: gt`Cite selection in composer`,
    },
    {
      id: "2" as const,
      action: onAskInSideChat,
      icon: MessagesSquareIcon,
      label: gt`Ask in side chat`,
    },
    {
      id: "3" as const,
      action: onNewChat,
      icon: MessageSquarePlusIcon,
      label: gt({ context: "button that sends the selected text to a new chat" })`New chat`,
      actionLabel: gt`Start a new chat with the selection`,
    },
  ].filter(({ action }) => action !== undefined);
  const activeMode = modes.find(({ id }) => id === mode) ?? modes[0];
  const editing = !!selection?.interactive && !backgroundThread && !tooLong && !!activeMode;
  const editedSelection = editing ? selection : null;

  const dismiss = useStableCallback(() => {
    actionsRef.current?.cancel();
    enterPressed.current = false;
    setSelection(null);
  });
  const cancelEditing = () => {
    if (!editedSelection) return;
    dismiss();
    const { source, range } = editedSelection.sourceAnchor;
    if (sourceUnavailable || !source.isConnected) return;
    source.focus({ preventScroll: true });
    const nativeSelection = view.getSelection();
    nativeSelection?.removeAllRanges();
    nativeSelection?.addRange(range);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- transfers focus and paints the quote while the textarea owns native selection
  useLayoutEffect(() => {
    if (!editedSelection) return;
    draftLayout.current = { previousEnd: 0 };
    // A live DOM range can shrink while the response streams.
    clipboardPayload.current = chatMarkdownClipboardPayload(editedSelection.copyRange);
    inputRef.current?.focus({ preventScroll: true });
    const stopObserving = observeAssistantCitationCommentSource({
      anchor: editedSelection.sourceAnchor,
      citation: editedSelection.citation,
      onUnavailable: () => {
        // Virtualization can remove the message while its captured quote is still being edited.
        const input = inputRef.current;
        if (!input?.value) return dismiss();
        if (input.ownerDocument.activeElement === readRef.current) input.focus();
        setSourceUnavailable(true);
      },
    });
    return () => {
      stopObserving();
      clipboardPayload.current = null;
    };
  }, [dismiss, editedSelection]);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const citeButton = citeButtonRef.current;
    if (citeButton && !citeButton.disabled) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        // Screen readers can select reply text while focus stays in the composer.
        (!context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection())))
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
    }
    if (
      backgroundThread ||
      inputRef.current ||
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection || editing) return;
    toolbar.style.translate = "";
    toolbar.style.maxHeight = "";
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      release: onCite ? (selection.placement.release ?? null) : null,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- anchors the portal to the live range as the column, comment and visual viewport resize
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    const input = inputRef.current;
    if (!toolbar || !input || !editedSelection) return;
    const { source, range, viewport } = editedSelection.sourceAnchor;
    const visual = view.visualViewport;
    const draft = draftLayout.current;
    let edited = false;
    const place = () => {
      const bounds = viewport.getBoundingClientRect();
      const rect = sourceUnavailable ? bounds : range.getBoundingClientRect();
      const column = sourceUnavailable ? viewport.querySelector("[data-timeline-root]") : source;
      const screen = {
        left: visual?.offsetLeft ?? 0,
        top: visual?.offsetTop ?? 0,
        right: visual ? visual.offsetLeft + visual.width : view.innerWidth,
        bottom: visual ? visual.offsetTop + visual.height : view.innerHeight,
      };
      const space = resolveSelectionToolbarSpace({
        bounds,
        source: column?.getBoundingClientRect() ?? bounds,
        selection: rect,
        viewport: screen,
      });
      toolbar.style.maxWidth = `${Math.max(0, space.right - space.left)}px`;
      const availableHeight = Math.max(0, space.bottom - space.top);
      toolbar.style.maxHeight = `${availableHeight}px`;
      // Leave room for both action rows, including when their buttons wrap.
      const actions =
        toolbar.offsetHeight - input.offsetHeight + (toolbar.scrollHeight - toolbar.clientHeight);
      input.style.maxHeight = `min(12rem, 30dvh, ${Math.max(0, availableHeight - actions)}px)`;
      const { width } = toolbar.getBoundingClientRect();
      const x = Math.max(space.left, Math.min(rect.left, space.right - width));
      // Flipping an open editor as the quote moves can jump a full toolbar height.
      if (draft.above === undefined) draft.above = space.above >= space.below;
      toolbar.style.left = `${x}px`;
      toolbar.style.top = `${space.top}px`;
      // A wrap can paint before the next placement frame. Here 100% tracks the toolbar height.
      toolbar.style.translate = draft.above
        ? `0 max(0px, ${space.above}px - 100%)`
        : `0 clamp(0px, ${availableHeight - space.below}px, ${availableHeight}px - 100%)`;
      if (view.document.activeElement === input) {
        const followEnd = edited || input.scrollTop >= draft.previousEnd - 1;
        draft.previousEnd = input.scrollHeight - input.clientHeight;
        if (followEnd && input.selectionStart === input.value.length) {
          input.scrollTop = draft.previousEnd;
        }
        if (toolbar.scrollHeight > toolbar.clientHeight) input.scrollIntoView({ block: "nearest" });
      }
      edited = false;
    };
    place();
    let frame: number | undefined;
    const schedule = () => {
      if (frame !== undefined) return;
      frame = view.requestAnimationFrame(() => {
        frame = undefined;
        place();
      });
    };
    const onInput = () => {
      edited = true;
      schedule();
    };
    const stop = observeResize([toolbar, viewport, source], schedule);
    toolbar.addEventListener("input", onInput);
    viewport.addEventListener("scroll", schedule, true);
    view.addEventListener("resize", schedule);
    visual?.addEventListener("resize", schedule);
    visual?.addEventListener("scroll", schedule);
    return () => {
      stop();
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      toolbar.removeEventListener("input", onInput);
      viewport.removeEventListener("scroll", schedule, true);
      view.removeEventListener("resize", schedule);
      visual?.removeEventListener("resize", schedule);
      visual?.removeEventListener("scroll", schedule);
    };
  }, [editedSelection, sourceUnavailable, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.selectionChanged();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => {
      enterPressed.current = false;
      setSelection(null);
    };
    const update = (
      release: SelectionPoint | null,
      pointerType: string | null,
      immediate: boolean,
    ) => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!nativeSelection || !captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      const nextSelection = {
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        copyRange: nativeSelection.getRangeAt(0).cloneRange(),
        interactive: immediate && pointerType !== null && pointerType !== "touch",
        citation: {
          version: 1 as const,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        placement: {
          bounds: viewportRect,
          selection: rect,
          // The message's own edge, so selections without a release point share one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
          release,
        },
      };
      const show = () => {
        setSourceUnavailable(false);
        setMode("1");
        setComment("");
        setSelection(nextSelection);
      };
      // Complete the focus handoff before the next input event can reach the page.
      if (nextSelection.interactive && !backgroundThread) flushSync(show);
      else show();
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      isEditing: () => inputRef.current !== null,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    // Cite belongs to whichever visible timeline owns the selection; Tab stays foreground-only.
    view.document.addEventListener("keydown", handleKeyDown, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, view, viewport]);

  const copyQuote = () => {
    const payload = clipboardPayload.current;
    const toolbar = toolbarRef.current;
    if (payload && toolbar) {
      copyToClipboard(
        payload.text,
        undefined,
        { "text/html": payload.html },
        {
          fallbackContainer: toolbar,
        },
      );
    }
  };
  const selectMode = (id: CitationMode) => {
    enterPressed.current = false;
    setMode(id);
    inputRef.current?.focus();
    inputRef.current?.scrollIntoView({ block: "nearest" });
  };
  const handleEditingKey = useStableCallback((event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return false;
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (
      mod &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "c" &&
      event.target === inputRef.current &&
      !comment
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) copyQuote();
      return true;
    }
    if (mod && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const destination = modes.find(({ id }) => id === event.key);
      if (destination) selectMode(destination.id);
      return true;
    }
    if (event.altKey || event.metaKey || event.ctrlKey) return false;
    const inInput = event.target === inputRef.current;
    if (event.key === "Tab" && inInput && activeMode) {
      const index = modes.indexOf(activeMode);
      const next = modes[(index + (event.shiftKey ? -1 : 1) + modes.length) % modes.length];
      if (next) selectMode(next.id);
    } else if (event.key === "F6") {
      enterPressed.current = false;
      const next = inInput ? draftActionsRef.current?.querySelector("button") : inputRef.current;
      next?.focus();
    } else if (event.key === "Escape") {
      cancelEditing();
    } else if (
      event.key === "Enter" &&
      !event.shiftKey &&
      (inInput || event.target === confirmRef.current)
    ) {
      if (!event.repeat) enterPressed.current = true;
    } else {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims editing shortcuts before the app's global thread jumps
  useLayoutEffect(() => {
    if (!editing) return;
    return registerCommands(
      {},
      {
        capture: true,
        when: (event) =>
          event.target instanceof Node && toolbarRef.current?.contains(event.target) === true,
        onKeyDown: handleEditingKey,
      },
    );
  }, [editing, handleEditingKey]);

  if (!selection) return null;
  const clearNativeSelection = () => {
    const current = view.getSelection();
    if (current?.anchorNode && selection.sourceAnchor.source.contains(current.anchorNode)) {
      current.removeAllRanges();
    }
  };
  const confirm = (
    destination: NonNullable<typeof activeMode>,
    event?: MouseEvent<HTMLButtonElement>,
  ) => {
    if (!destination.action || tooLong) return;
    const citation = withAssistantCitationComment(selection.citation, comment);
    let sourceAnchor = editing ? undefined : selection.sourceAnchor;
    // Keyboard activation reports detail 0. Keep the editor clear of a tapping finger.
    if (
      sourceAnchor &&
      event &&
      event.detail > 0 &&
      !("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    ) {
      const source = sourceAnchor.source.getBoundingClientRect();
      sourceAnchor = {
        ...sourceAnchor,
        clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
      };
    }
    if (destination.action(citation, sourceAnchor) === false) return;
    clearNativeSelection();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = !sourceUnavailable && readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    clearNativeSelection();
    dismiss();
  };
  if (!modes.length && !readable) return null;
  const readButton = readable ? (
    <Button
      ref={readRef}
      type="button"
      size={editing ? "xs" : "sm"}
      variant="ghost-muted"
      onClick={read}
    >
      <Volume2Icon aria-hidden="true" />
      {gt`Read from here`}
    </Button>
  ) : null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex w-max flex-wrap gap-0.5 overflow-auto overscroll-contain dropdown-glass rounded-xl p-1 text-popover-foreground shadow-lg has-[textarea]:w-88 has-[textarea]:p-1.5"
      onPointerDown={(event) => {
        if (event.target !== inputRef.current) event.preventDefault();
      }}
      onCopy={(event) => {
        if (!editing || event.target !== inputRef.current || comment) return;
        const payload = clipboardPayload.current;
        if (!payload) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", payload.text);
        event.clipboardData.setData("text/html", payload.html);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          dismiss();
        }
      }}
      onKeyUp={(event) => {
        if (event.key !== "Enter" || !enterPressed.current || !activeMode) return;
        // A held Enter must not repeat into the composer once its draft has the citation.
        enterPressed.current = false;
        if (
          (event.target === inputRef.current || event.target === confirmRef.current) &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          confirm(activeMode);
        }
      }}
    >
      {modes.map((destination) => (
        <Button
          key={destination.id}
          ref={destination.id === "1" ? citeButtonRef : undefined}
          type="button"
          size={editing ? "xs" : "sm"}
          variant="ghost-muted"
          disabled={tooLong}
          data-assistant-cite-action={
            destination.id === "1" ? (tooLong ? "disabled" : "enabled") : undefined
          }
          aria-label={
            editing
              ? undefined
              : destination.id === "1" && tooLong
                ? gt`Selection is too long to cite`
                : destination.actionLabel
          }
          aria-pressed={editing ? destination === activeMode : undefined}
          aria-keyshortcuts={editing ? `${mac ? "Meta" : "Control"}+${destination.id}` : undefined}
          data-pressed={editing && destination === activeMode ? "" : undefined}
          onClick={(event) => (editing ? selectMode(destination.id) : confirm(destination, event))}
        >
          <destination.icon aria-hidden="true" />
          {destination.id === "1" && tooLong ? gt`Shorten selection` : destination.label}
        </Button>
      ))}
      {editing ? null : readButton}
      {editing && activeMode ? (
        <div className="flex min-w-0 basis-full flex-col gap-1 pt-1">
          <textarea
            ref={inputRef}
            aria-label={gt`Comment on selected text`}
            aria-description={gt`Tab to change where the quote goes. F6 for more actions. Enter to add it to a draft. Shift+Enter for a new line. Escape to cancel.`}
            placeholder={gt`Add an optional comment...`}
            maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH}
            rows={1}
            className="field-sizing-content block w-full resize-none overscroll-contain bg-transparent px-2 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
            dir="auto"
            value={comment}
            onChange={(event) => setComment(event.currentTarget.value)}
          />
          <div ref={draftActionsRef} className="flex flex-wrap items-center justify-end gap-1">
            <div className="me-auto flex flex-wrap items-center gap-1">
              {readButton}
              <Button type="button" size="xs" variant="ghost-muted" onClick={copyQuote}>
                {isCopied ? gt`Copied` : gt`Copy quote`}
              </Button>
            </div>
            <Button
              ref={confirmRef}
              variant="secondary"
              type="button"
              size="xs"
              onClick={() => confirm(activeMode)}
            >
              {gt`Add to draft`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}
