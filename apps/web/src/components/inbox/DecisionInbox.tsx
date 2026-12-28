import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { delegatedWorkerAttentionTitle } from "@t3tools/client-runtime/state/delegated-worker-attention";
import { reconcileQuestionQueue } from "@t3tools/client-runtime/state/question-inbox";
import { useLocation, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { isEditableFocused } from "../../lib/editableFocus";
import { FAILURE_GUIDANCE, NEEDS_YOU_REASON_LABELS, type NeedsYouEntry } from "../../needsYou";
import { type CommandHandler, registerCommands } from "../../shortcuts/dispatcher";
import { useProjects, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { decisionInboxOpen, openDecisionInbox } from "../../state/questionInbox";
import { environmentThreadDetails } from "../../state/threads";
import { isThreadPoppedOut, useThreadPopout } from "../../threadPopoutStore";
import { openNeedsYouEntry, openThread } from "../../workspaceActions";
import { ApprovalCard } from "../chat/ChildThreadApprovals";
import { QuestionAnswer } from "../orchestrator/NextActions";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Kbd } from "../ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { type NeedsYouItem, useNeedsYouInbox } from "./useNeedsYouInbox";

export function DecisionInbox() {
  const [open, setOpen] = useAtom(decisionInboxOpen);
  const [resumeKey, setResumeKey] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the global inbox shortcut
  useEffect(() => {
    const openInbox: CommandHandler = (event) => {
      if (event.isComposing || event.defaultPrevented) return false;
      event.preventDefault();
      if (!event.repeat) openDecisionInbox();
    };
    return registerCommands({
      "workspace.decisions": openInbox,
      "thread.nextNeedsYou": openInbox,
    });
  }, []);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setResumeKey(null);
        setOpen(next);
      }}
    >
      {open ? <DecisionQueue resumeKey={resumeKey} onFollowLink={setResumeKey} /> : null}
    </Dialog>
  );
}

/** Keeps the inbox's keys working when the focused control is about to go, or already has. */
function recoverInboxFocus(item: HTMLElement) {
  const { activeElement, body } = item.ownerDocument;
  if (activeElement === body || item.contains(activeElement)) {
    item.closest<HTMLElement>("[data-decision-inbox]")?.focus({ preventScroll: true });
  }
}

/**
 * Takes focus that drops to the page, as when an approval menu closes after its trigger is gone.
 * Capture runs before the workspace's own recovery, which would move it to the chat behind.
 */
function holdInboxFocus(inbox: HTMLDivElement | null) {
  if (!inbox) return;
  const doc = inbox.ownerDocument;
  let frame = 0;
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (doc.activeElement === doc.body) inbox.focus({ preventScroll: true });
    });
  };
  doc.addEventListener("focusout", onFocusOut, true);
  return () => {
    cancelAnimationFrame(frame);
    doc.removeEventListener("focusout", onFocusOut, true);
  };
}

function retainInboxFocus(node: HTMLDivElement | null) {
  if (!node) return;
  return () => recoverInboxFocus(node);
}

interface InboxSelection {
  readonly keys: readonly string[];
  readonly current: string | null;
  /** The item the user moved to, which nothing that loads later replaces. */
  readonly picked?: string | undefined;
}

/**
 * Keeps the queue's order and place, with chats last. Chats list before their threads' requests
 * have loaded, so the selection leaves one for the first request unless the user picked it.
 */
function reconcileInbox(
  previous: InboxSelection,
  items: ReadonlyArray<NeedsYouItem>,
): InboxSelection {
  const chats = new Set(items.flatMap((item) => (item.kind === "chat" ? [item.key] : [])));
  const queue = reconcileQuestionQueue(
    previous,
    items.map((item) => item.key),
  );
  const requests = queue.keys.filter((key) => !chats.has(key));
  const keys = [...requests, ...queue.keys.filter((key) => chats.has(key))];
  const current =
    queue.current !== null && chats.has(queue.current) && queue.current !== previous.picked
      ? (requests[0] ?? queue.current)
      : queue.current;
  if (
    current === previous.current &&
    keys.length === previous.keys.length &&
    keys.every((key, index) => key === previous.keys[index])
  )
    return previous;
  return { keys, current, picked: previous.picked };
}

function chatReason(entry: NeedsYouEntry, messages: ReturnType<typeof useMessages>) {
  if (entry.failure) return messages(FAILURE_GUIDANCE[entry.failure][0]);
  return entry.reason === "worker" && entry.worker
    ? delegatedWorkerAttentionTitle(entry.worker.reason, messages)
    : messages(NEEDS_YOU_REASON_LABELS[entry.reason]);
}

function InboxApprovalCard({
  item,
  header,
}: {
  item: Extract<NeedsYouItem, { kind: "approval" }>;
  header?: ReactNode;
}) {
  const live = useAtomValue(environmentThreadDetails.statusAtom(item.ref)) === "live";
  const container = useRef<HTMLDivElement>(null);
  return (
    <div ref={container} className={header ? "flex min-h-0 flex-col" : undefined}>
      <ApprovalCard
        entry={{ thread: item.ref, title: item.source.title, approval: item.approval }}
        live={live}
        heading={!header}
        inboxHeader={header}
        onResponding={() => {
          if (container.current) recoverInboxFocus(container.current);
        }}
      />
    </div>
  );
}

function DecisionQueue({
  resumeKey,
  onFollowLink,
}: {
  readonly resumeKey: string | null;
  readonly onFollowLink: (key: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const { items, loading } = useNeedsYouInbox();
  const setOpen = useAtomSet(decisionInboxOpen);
  const hadItems = useRef(false);
  const gesture = useRef({
    touch: false,
    inputAt: -Infinity,
    changedAt: -Infinity,
    clickedKey: null as string | null,
  });
  const shownKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the global dialog before the empty state paints
  useLayoutEffect(() => {
    if (items.length > 0) hadItems.current = true;
    else if (hadItems.current && !loading) setOpen(false);
  }, [items.length, loading, setOpen]);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const [previous, setPrevious] = useState<InboxSelection>({ keys: [], current: null });
  const queue = reconcileInbox(previous, items);
  if (!previous.picked && resumeKey && queue.keys.includes(resumeKey)) {
    setPrevious({ keys: queue.keys, current: resumeKey, picked: resumeKey });
  } else if (queue !== previous) setPrevious(queue);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- time the item swap so a click aimed at the old one is ignored
  useLayoutEffect(() => {
    if (shownKey.current !== null) gesture.current.changedAt = performance.now();
    shownKey.current = queue.current;
  }, [queue.current]);
  const byKey = new Map(items.map((item) => [item.key, item]));
  const current = queue.current === null ? undefined : byKey.get(queue.current);
  const active = useThreadRouteRef();
  const location = useLocation();
  const linkClick = useRef<MouseEvent | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait for the route started by this link to finish
  useEffect(() => {
    if (!queue.current) return;
    const key = queue.current;
    let destination: string | undefined;
    const started = router.subscribe("onBeforeLoad", ({ toLocation }) => {
      const click = linkClick.current;
      destination = click && click.eventPhase !== Event.NONE ? toLocation.href : undefined;
    });
    const resolved = router.subscribe("onResolved", ({ toLocation }) => {
      if (destination !== toLocation.href) return;
      destination = undefined;
      if (
        router.state.matches.some(
          (match) => match.status === "error" || match.status === "notFound",
        )
      )
        return;
      onFollowLink(key);
      setOpen(false);
    });
    return () => {
      started();
      resolved();
    };
  }, [queue.current, onFollowLink, router, setOpen]);
  const index = current ? queue.keys.indexOf(current.key) : -1;
  const select = (key: string) => setPrevious({ keys: queue.keys, current: key, picked: key });
  const move = (delta: number) => {
    const key = queue.keys[(index + delta + queue.keys.length) % queue.keys.length];
    if (key) select(key);
  };
  const ref = current ? (current.kind === "chat" ? current.entry.ref : current.ref) : null;
  const activePopout = useThreadPopout(active);
  const sourcePopout = useThreadPopout(ref);
  const visibleHost = !activePopout && active?.environmentId === ref?.environmentId ? active : null;
  const previewRef = visibleHost ?? (sourcePopout ? null : ref);
  const source = useThreadShell(ref);
  const project = projects.find(
    (item) => item.environmentId === source?.environmentId && item.id === source?.projectId,
  );
  const environment = environments.find((item) => item.environmentId === ref?.environmentId);
  const openChat = () => {
    if (!current) return;
    setOpen(false);
    if (current.kind === "chat") openNeedsYouEntry(router, current.entry);
    else openThread(router, current.ref);
  };
  const permission =
    current?.kind === "approval" && current.approval.accessRequest ? current : null;
  // The full permission reader supplies its own scrollable panel and fixed footer.
  const Panel = permission ? Fragment : DialogPanel;
  const origin = current && ref && (
    <div className="flex min-w-0 items-start justify-between gap-2">
      <div className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
        {[
          environment?.label ?? ref.environmentId,
          project?.title ?? source?.projectId,
          current.kind === "chat" ? current.entry.title : current.source.title,
        ]
          .filter(Boolean)
          .join(" · ")}
      </div>
      <Button size="xs" variant="outline" onClick={openChat}>
        <T>Open chat</T>
      </Button>
    </div>
  );
  const rowText = (item: NeedsYouItem) =>
    item.kind === "question"
      ? item.request.questions[0]?.question
      : item.kind === "approval"
        ? messages(NEEDS_YOU_REASON_LABELS.approval)
        : chatReason(item.entry, messages);
  return (
    <DialogPopup
      ref={holdInboxFocus}
      data-decision-inbox
      className={permission ? "max-w-2xl" : undefined}
      onPointerDownCapture={(event) => {
        gesture.current.touch = event.pointerType === "touch";
      }}
      onKeyDownCapture={() => {
        gesture.current.inputAt = performance.now();
      }}
      onClickCapture={(event) => {
        linkClick.current =
          event.target instanceof Element && event.target.closest("[data-decision-links]")
            ? event.nativeEvent
            : null;
        const now = performance.now();
        const { touch, inputAt, changedAt, clickedKey } = gesture.current;
        if (event.detail <= 1) gesture.current.clickedKey = queue.current;
        gesture.current.inputAt = now;
        const restOfDoubleClick = event.detail > 1 && clickedKey !== queue.current;
        // Too soon to be meant for this item. Taps do not reliably report a double click.
        const replacedUnderPointer =
          event.detail > 0 && now - changedAt < 350 && (touch || changedAt - inputAt > 2000);
        if (
          (restOfDoubleClick || replacedUnderPointer) &&
          event.target instanceof Element &&
          event.target.closest("[data-inbox-item]")
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey ||
          isEditableFocused(event.target)
        )
          return;
        const key = event.key;
        if (event.repeat && key === "Enter") event.preventDefault();
        if (key !== "j" && key !== "k" && !/^[1-9]$/.test(key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (key === "j" || key === "k") move(key === "j" ? 1 : -1);
        else
          event.currentTarget
            .querySelector<HTMLButtonElement>(`[data-answer-shortcut="${key}"]`)
            ?.click();
      }}
    >
      <DialogHeader>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 pe-7">
          <DialogTitle>
            {gt({ context: "list of threads waiting on the user" })`Needs you`} · {items.length}
          </DialogTitle>
          {permission && items.length > 1 && (
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                aria-label={gt`Previous`}
                onClick={() => move(-1)}
              >
                <ChevronLeftIcon />
              </Button>
              <Select
                value={permission.key}
                onValueChange={(key) => {
                  if (key !== null) select(key);
                }}
              >
                <SelectTrigger
                  variant="ghost"
                  size="xs"
                  aria-label={gt({ context: "list of threads waiting on the user" })`Needs you`}
                >
                  <SelectValue>
                    {index + 1} / {items.length}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {queue.keys.map((key) => {
                    const item = byKey.get(key)!;
                    return (
                      <SelectItem key={key} value={key}>
                        <span className="block max-w-[min(26rem,65vw)] truncate">
                          {item.kind === "chat" ? item.entry.title : item.source.title} ·{" "}
                          {rowText(item)}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
              <Button
                variant="ghost"
                size="icon"
                aria-label={gt`Skip for now`}
                onClick={() => move(1)}
              >
                <ChevronRightIcon />
              </Button>
            </div>
          )}
        </div>
      </DialogHeader>
      <Panel>
        {permission ? (
          <div
            key={permission.key}
            ref={retainInboxFocus}
            data-inbox-item
            className="flex min-h-0 flex-col"
            aria-live="polite"
          >
            <InboxApprovalCard item={permission} header={origin} />
          </div>
        ) : current && ref ? (
          <div className="grid min-w-0 gap-4">
            {items.length > 1 && (
              <div className="grid max-h-[22dvh] min-w-0 gap-0.5 overflow-y-auto overscroll-contain">
                {queue.keys.map((key) => {
                  const item = byKey.get(key)!;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-current={key === current.key}
                      ref={
                        key === current.key
                          ? (node) => {
                              node?.scrollIntoView({ block: "nearest" });
                            }
                          : undefined
                      }
                      onClick={() => select(key)}
                      className="grid min-h-9 min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-center gap-2 rounded-md px-2 text-start text-xs hover:bg-muted aria-current:bg-accent"
                    >
                      <span className="truncate text-muted-foreground">
                        {item.kind === "chat" ? item.entry.title : item.source.title}
                      </span>
                      <span className="truncate">{rowText(item)}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div
              key={current.key}
              ref={retainInboxFocus}
              data-inbox-item
              className="grid min-w-0 gap-2"
              aria-live="polite"
            >
              {origin}
              {current.kind === "question" ? (
                <QuestionAnswer
                  threadRef={current.ref}
                  request={current.request}
                  shortcuts
                  inboxPreview={{
                    threadRef: previewRef,
                    projectId: current.source.projectId,
                    isCurrent: () =>
                      router.state.location === location &&
                      !!previewRef &&
                      !isThreadPoppedOut(previewRef),
                    reveal: () => {
                      onFollowLink(current.key);
                      setOpen(false);
                      if (!visibleHost) openThread(router, current.ref);
                    },
                  }}
                />
              ) : current.kind === "approval" ? (
                <InboxApprovalCard item={current} />
              ) : (
                <>
                  <p className="text-sm font-medium">{chatReason(current.entry, messages)}</p>
                  {current.entry.failure && (
                    <p className="text-sm text-muted-foreground">
                      {messages(FAILURE_GUIDANCE[current.entry.failure][1])}
                    </p>
                  )}
                </>
              )}
            </div>
            {items.length > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
                <Button size="sm-touch" variant="ghost" onClick={() => move(-1)}>
                  <Kbd>K</Kbd>
                  {gt`Previous`}
                </Button>
                <span>
                  {index + 1} / {items.length}
                </span>
                <Button size="sm-touch" variant="ghost" onClick={() => move(1)}>
                  {gt`Skip for now`}
                  <Kbd>J</Kbd>
                </Button>
              </div>
            )}
          </div>
        ) : (
          <p role="status" className="py-6 text-center text-sm text-muted-foreground">
            {loading ? gt`Loading…` : gt`Nothing needs you right now.`}
          </p>
        )}
      </Panel>
    </DialogPopup>
  );
}
