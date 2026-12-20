import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { reconcileQuestionQueue } from "@t3tools/client-runtime/state/question-inbox";
import { useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { isEditableFocused } from "../../lib/editableFocus";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { decisionInboxOpen, openDecisionInbox, questionInbox } from "../../state/questionInbox";
import { QuestionAnswer } from "../orchestrator/NextActions";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Kbd } from "../ui/kbd";

export function DecisionInbox() {
  const [open, setOpen] = useAtom(decisionInboxOpen);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the global inbox shortcut
  useEffect(
    () =>
      registerCommands({
        "workspace.decisions": (event) => {
          if (event.isComposing || event.defaultPrevented) return false;
          event.preventDefault();
          if (!event.repeat) openDecisionInbox();
        },
      }),
    [],
  );
  return (
    <Dialog open={open} onOpenChange={(next) => setOpen(next)}>
      {open ? <DecisionQueue /> : null}
    </Dialog>
  );
}

function retainInboxFocus(node: HTMLDivElement | null) {
  if (!node) return;
  return () => {
    if (node.contains(node.ownerDocument.activeElement)) {
      node.closest<HTMLElement>("[data-decision-inbox]")?.focus({ preventScroll: true });
    }
  };
}

function DecisionQueue() {
  const gt = useGT();
  const { entries, loading } = useAtomValue(questionInbox.queue);
  const setOpen = useAtomSet(decisionInboxOpen);
  const hadQuestions = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the global dialog before the empty state paints
  useLayoutEffect(() => {
    if (entries.length > 0) hadQuestions.current = true;
    else if (hadQuestions.current && !loading) setOpen(false);
  }, [entries.length, loading, setOpen]);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const [previous, setPrevious] = useState<{ keys: readonly string[]; current: string | null }>({
    keys: [],
    current: null,
  });
  const queue = reconcileQuestionQueue(
    previous,
    entries.map((item) => item.key),
  );
  if (queue !== previous) setPrevious(queue);
  const byKey = new Map(entries.map((item) => [item.key, item]));
  const current = queue.current === null ? undefined : byKey.get(queue.current);
  const index = current ? queue.keys.indexOf(current.key) : -1;
  const select = (key: string) => setPrevious({ keys: queue.keys, current: key });
  const move = (delta: number) => {
    const key = queue.keys[(index + delta + queue.keys.length) % queue.keys.length];
    if (key) select(key);
  };
  const source = current?.source;
  const project = projects.find(
    (item) => item.environmentId === source?.environmentId && item.id === source?.projectId,
  );
  const environment = environments.find((item) => item.environmentId === source?.environmentId);
  return (
    <DialogPopup
      data-decision-inbox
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
        <DialogTitle>
          {gt`Decisions`} · {entries.length}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        {current && source ? (
          <div className="grid min-w-0 gap-4">
            {entries.length > 1 && (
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
                      <span className="truncate text-muted-foreground">{item.source.title}</span>
                      <span className="truncate">{item.request.questions[0]?.question}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div
              key={current.key}
              ref={retainInboxFocus}
              className="grid min-w-0 gap-2"
              aria-live="polite"
            >
              <div className="wrap-anywhere text-xs text-muted-foreground">
                {[
                  environment?.label ?? source.environmentId,
                  project?.title ?? source.projectId,
                  source.title,
                ].join(" · ")}
              </div>
              <QuestionAnswer threadRef={current.ref} request={current.request} shortcuts />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
              <Button
                size="sm-touch"
                variant="ghost"
                disabled={entries.length < 2}
                onClick={() => move(-1)}
              >
                <Kbd>K</Kbd>
                {gt`Previous question`}
              </Button>
              <span>
                {index + 1} / {entries.length}
              </span>
              <Button
                size="sm-touch"
                variant="ghost"
                disabled={entries.length < 2}
                onClick={() => move(1)}
              >
                {gt`Skip for now`}
                <Kbd>J</Kbd>
              </Button>
            </div>
          </div>
        ) : (
          <p role="status" className="py-6 text-center text-sm text-muted-foreground">
            {loading ? gt`Loading…` : gt`No pending questions.`}
          </p>
        )}
      </DialogPanel>
    </DialogPopup>
  );
}
