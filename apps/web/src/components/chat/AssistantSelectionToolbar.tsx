import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { useGT } from "gt-react";
import { MessageSquarePlusIcon, MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isMacPlatform } from "~/lib/utils";
import { chatMarkdownClipboardPayload, type MarkdownClipboardPayload } from "~/markdown-clipboard";
import { registerCommands } from "~/shortcuts/dispatcher";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { Textarea } from "../ui/textarea";
import { observeAssistantCitationCommentSource } from "./AssistantCitationSource";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

type CitationMode = "1" | "2" | "3";
type SelectionToolbarProps = {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor?: AssistantCitationSourceAnchor) => boolean;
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
  threadRef,
  onCite,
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
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [mode, setMode] = useState<CitationMode>("1");
  const [comment, setComment] = useState("");
  const toolbarRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftActionsRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const clipboardPayload = useRef<MarkdownClipboardPayload | null>(null);
  const enterPressed = useRef(false);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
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
    if (!source.isConnected) return;
    source.focus({ preventScroll: true });
    const nativeSelection = view.getSelection();
    nativeSelection?.removeAllRanges();
    nativeSelection?.addRange(range);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- transfers focus and paints the quote while the textarea owns native selection
  useLayoutEffect(() => {
    if (!editedSelection) return;
    // A live DOM range can shrink while the response streams.
    clipboardPayload.current = chatMarkdownClipboardPayload(editedSelection.copyRange);
    inputRef.current?.focus({ preventScroll: true });
    const stopObserving = observeAssistantCitationCommentSource({
      anchor: editedSelection.sourceAnchor,
      citation: editedSelection.citation,
      onUnavailable: dismiss,
    });
    return () => {
      stopObserving();
      clipboardPayload.current = null;
    };
  }, [dismiss, editedSelection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => {
      enterPressed.current = false;
      setSelection(null);
    };
    const update = (pointerType: string | null, immediate: boolean) => {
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
          // The message's own edge, so every selection in it shows the actions in one column.
          anchorLeft: captured.source.getBoundingClientRect().left,
        },
      };
      const show = () => {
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
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        inputRef.current ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) view.document.addEventListener("keydown", focusActions, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", focusActions, true);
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
    inputRef.current?.focus({ preventScroll: true });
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
      next?.focus({ preventScroll: true });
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
  const confirm = (destination: NonNullable<typeof activeMode>) => {
    if (!destination.action || tooLong) return;
    const citation = withAssistantCitationComment(selection.citation, comment);
    if (destination.action(citation, editing ? undefined : selection.sourceAnchor) === false)
      return;
    clearNativeSelection();
    dismiss();
  };
  const { messageId } = selection.citation;
  const readable = readFromHere?.canRead(messageId) === true;
  const read = () => {
    const { range } = selection.sourceAnchor;
    readFromHere?.read(messageId, range.startContainer, range.startOffset);
    clearNativeSelection();
    dismiss();
  };
  if (!modes.length && !readable) return null;
  const readButton = readable ? (
    <Button type="button" size="sm" variant="ghost" onClick={read}>
      <Volume2Icon aria-hidden="true" />
      {gt`Read from here`}
    </Button>
  ) : null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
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
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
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
          onClick={() => (editing ? selectMode(destination.id) : confirm(destination))}
        >
          <destination.icon aria-hidden="true" />
          {destination.id === "1" && tooLong ? gt`Shorten selection` : destination.label}
        </Button>
      ))}
      {editing ? null : readButton}
      {editing && activeMode ? (
        <div className="flex basis-full flex-col gap-1 p-0.5">
          <Textarea
            ref={inputRef}
            aria-label={gt`Comment on selected text`}
            aria-description={gt`Tab to change where the quote goes. F6 for more actions. Enter to add it to a draft. Shift+Enter for a new line. Escape to cancel.`}
            placeholder={gt`Add an optional comment...`}
            maxLength={ASSISTANT_CITATION_MAX_COMMENT_LENGTH}
            rows={1}
            size="sm"
            dir="auto"
            value={comment}
            onChange={(event) => setComment(event.currentTarget.value)}
          />
          <div ref={draftActionsRef} className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex flex-wrap items-center gap-1">
              {readButton}
              <Button type="button" size="xs" variant="ghost" onClick={copyQuote}>
                {isCopied ? gt`Copied` : gt`Copy quote`}
              </Button>
            </div>
            <Button ref={confirmRef} type="button" size="xs" onClick={() => confirm(activeMode)}>
              {gt`Add to draft`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>,
    portalContainer ?? document.body,
  );
}
