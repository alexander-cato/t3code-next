import { useGT } from "gt-react";
import { MinusIcon } from "lucide-react";
import { useId, useState, type MouseEvent, type ReactNode } from "react";

import { Button } from "../ui/button";
import type { ThreadNowItem } from "./ThreadNow";

type ActivityKind = "agents" | "pull-requests" | "triggers" | "goal";

export interface ComposerActivityItem {
  readonly id: ActivityKind;
  readonly label: string;
  readonly count?: number | undefined;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly summary?: ReactNode;
  readonly actions?: ReactNode;
  readonly details?: ReactNode;
  readonly onOpen?: () => void;
}

function preserveEditorFocus(event: MouseEvent<HTMLButtonElement>) {
  const editor = event.currentTarget.ownerDocument.activeElement;
  if (
    event.button === 0 &&
    editor instanceof HTMLElement &&
    (editor.isContentEditable || editor.matches("[data-orchestrator-decision] input")) &&
    editor.closest("[data-chat-composer-overlay]") ===
      event.currentTarget.closest("[data-chat-composer-overlay]")
  ) {
    event.preventDefault();
  }
}

export function restoreComposerActivityFocusOnRemoval(control: HTMLElement | null) {
  if (control === null) return;
  return () => {
    const { ownerDocument } = control;
    if (!control.contains(ownerDocument.activeElement)) return;
    const decision = control.closest("[data-orchestrator-decision]");
    const activity = control.closest("[data-composer-activity]");
    const composer = control.closest("[data-chat-composer-overlay]");
    const pillId = control
      .closest("[data-composer-activity-details]")
      ?.getAttribute("aria-labelledby");
    // The ref detaches before removal. Wait for React to commit the surviving controls.
    queueMicrotask(() => {
      if (control.isConnected || ownerDocument.activeElement !== ownerDocument.body) return;
      const answer = decision?.isConnected
        ? decision.querySelector<HTMLElement>(
            '[data-decision-answers] button:enabled:not([aria-disabled="true"])',
          )
        : null;
      const next =
        answer ??
        (pillId ? ownerDocument.getElementById(pillId) : null) ??
        (activity?.isConnected
          ? activity.querySelector<HTMLElement>("[data-composer-activity-pill]")
          : composer?.querySelector<HTMLElement>(
              'button[data-chat-composer-transition-prompt], [data-testid="composer-editor"]',
            ));
      if (next?.isConnected) next.focus({ preventScroll: next !== answer });
    });
  };
}

export function ComposerActivity({
  items,
  goal,
  announcement,
  compact = false,
}: {
  readonly items: ReadonlyArray<ComposerActivityItem>;
  readonly goal: ThreadNowItem | null;
  readonly compact?: boolean;
  readonly announcement?: string | null;
}) {
  const gt = useGT();
  const label = gt`Active work`;
  const baseId = useId();
  const detailsId = `${baseId}-details`;
  const [selected, setSelected] = useState<ActivityKind | null>(null);
  const entries: ReadonlyArray<ComposerActivityItem> =
    goal === null
      ? items
      : [
          ...items,
          {
            id: "goal" as const,
            label: gt`Goal`,
            icon: goal.icon,
            title: goal.title,
            meta: goal.meta,
            summary: goal.description,
            actions: goal.actions,
          },
        ];
  const active = entries.find((item) => item.id === selected);
  if (selected !== null && active === undefined) setSelected(null);
  const controls =
    entries.length === 0 ? null : (
      <section
        data-composer-activity
        aria-label={label}
        className="mb-2 flex min-w-0 flex-col-reverse gap-2"
      >
        <div
          className={
            compact ? "flex flex-wrap items-center gap-1.5" : "flex flex-wrap items-center gap-2"
          }
        >
          {entries.map((item) => (
            <Button
              key={item.id}
              ref={restoreComposerActivityFocusOnRemoval}
              id={`${baseId}-${item.id}`}
              size="sm-pill"
              variant={compact && active === item ? "default" : "outline"}
              data-composer-activity-pill
              data-pressed={active === item ? "" : undefined}
              aria-expanded={item.onOpen ? undefined : active === item}
              aria-controls={active === item ? detailsId : undefined}
              onMouseDown={preserveEditorFocus}
              onClick={() => {
                setSelected(item.onOpen || active === item ? null : item.id);
                item.onOpen?.();
              }}
            >
              {item.label}
              {item.count === undefined ? null : (
                <span
                  className={
                    compact ? "tabular-nums opacity-80" : "text-muted-foreground tabular-nums"
                  }
                >
                  {item.count}
                </span>
              )}
            </Button>
          ))}
        </div>
        {active ? (
          <div
            ref={restoreComposerActivityFocusOnRemoval}
            id={detailsId}
            data-composer-activity-details
            role="region"
            aria-labelledby={`${baseId}-${active.id}`}
            className="min-w-0 rounded-xl border border-border/70 bg-popover px-2.5 py-1.5 text-popover-foreground text-xs shadow-xs"
          >
            <div className="flex min-w-0 items-start gap-2">
              <span aria-hidden className="mt-1 shrink-0 text-muted-foreground [&_svg]:size-3.5">
                {active.icon}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 font-medium">{active.title}</span>
                  {active.meta ? (
                    <span className="text-muted-foreground tabular-nums">{active.meta}</span>
                  ) : null}
                  {active.actions ? (
                    <span className="flex flex-wrap items-center gap-x-2">{active.actions}</span>
                  ) : null}
                </div>
                {active.summary ? (
                  <div dir="auto" className="truncate pb-0.5 text-muted-foreground">
                    {active.summary}
                  </div>
                ) : null}
              </div>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Collapse activity details`}
                onMouseDown={preserveEditorFocus}
                onClick={(event) => {
                  const { ownerDocument } = event.currentTarget;
                  if (ownerDocument.activeElement === event.currentTarget) {
                    ownerDocument.getElementById(`${baseId}-${active.id}`)?.focus();
                  }
                  setSelected(null);
                }}
              >
                <MinusIcon aria-hidden />
              </Button>
            </div>
            {active.details}
          </div>
        ) : null}
      </section>
    );
  return (
    <>
      {announcement !== undefined ? (
        <span role="status" className="sr-only">
          {announcement}
        </span>
      ) : null}
      {controls}
    </>
  );
}
