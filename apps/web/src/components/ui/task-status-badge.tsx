import type { TaskStatusColor } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleIcon,
  CircleXIcon,
  CompassIcon,
  EyeIcon,
  FileDiffIcon,
  FlaskConicalIcon,
  HourglassIcon,
  LoaderCircleIcon,
  type LucideIcon,
  MessageCircleQuestionMarkIcon,
  OctagonXIcon,
  PackageCheckIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

const TASK_STATUS_PRESENTATION = {
  queued: { Icon: CircleDashedIcon, className: "text-task-queued" },
  planning: { Icon: CompassIcon, className: "text-task-planning" },
  working: { Icon: LoaderCircleIcon, className: "text-task-working" },
  testing: { Icon: FlaskConicalIcon, className: "text-task-testing" },
  "agent-wait": { Icon: HourglassIcon, className: "text-task-agent-wait" },
  "needs-input": {
    Icon: MessageCircleQuestionMarkIcon,
    className: "font-semibold text-task-needs-input",
  },
  approval: {
    Icon: ShieldAlertIcon,
    className: "font-semibold text-task-approval",
  },
  ci: { Icon: CircleDotDashedIcon, className: "text-task-ci" },
  "ci-failed": {
    Icon: CircleXIcon,
    className: "font-semibold text-task-ci-failed",
  },
  conflicts: {
    Icon: PullRequestGlyph.conflicting,
    className: "font-semibold text-task-conflicts",
  },
  "changes-requested": {
    Icon: FileDiffIcon,
    className: "font-semibold text-task-changes-requested",
  },
  review: { Icon: EyeIcon, className: "text-task-review" },
  draft: { Icon: PullRequestGlyph.draft, className: "text-task-draft" },
  "merge-wait": { Icon: PullRequestGlyph.pullRequest, className: "text-task-merge-wait" },
  merged: { Icon: PullRequestGlyph.merged, className: "text-task-merged" },
  released: { Icon: PackageCheckIcon, className: "text-task-released" },
  failed: {
    Icon: OctagonXIcon,
    className: "font-semibold text-task-failed",
  },
  complete: { Icon: CircleCheckIcon, className: "text-task-complete font-normal" },
  idle: { Icon: CircleIcon, className: "text-task-idle font-normal" },
} as const satisfies Record<TaskStatusColor, { Icon: LucideIcon; className: string }>;

const observeRunningGlyph = (element: HTMLSpanElement | null) =>
  observeVisibleAnimation(element, { pauseWhileBlurred: true });

// A transform on an HTML wrapper can composite without animating the SVG itself.
export function RunningTaskGlyph({
  className,
  rotate = false,
}: {
  readonly className?: string;
  readonly rotate?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-slot="running-task-glyph"
      ref={rotate ? observeRunningGlyph : undefined}
      className={cn("inline-flex shrink-0", rotate && "motion-safe:sidebar-working", className)}
    >
      <LoaderCircleIcon className="size-full" />
    </span>
  );
}

export function animateSidebarResult(element: HTMLSpanElement | null) {
  if (!element || document.hidden || !document.hasFocus()) return;
  if (typeof IntersectionObserver === "undefined") return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motion.matches) return;

  // Only the first intersection can start the cue. Scrolling back must not replay it.
  let animation: Animation | undefined;
  const stop = () => {
    observer.disconnect();
    animation?.cancel();
    motion.removeEventListener("change", stop);
    document.removeEventListener("visibilitychange", stop);
    window.removeEventListener("blur", stop);
  };
  const observer = new IntersectionObserver(([entry]) => {
    if (
      !entry?.isIntersecting ||
      !element.isConnected ||
      getComputedStyle(element).getPropertyValue("--sidebar-motion").trim() === "paused"
    )
      return stop();
    if (animation) return;
    animation = element.animate(
      [{ transform: "scale(0.8)" }, { transform: "scale(1.12)" }, { transform: "scale(1)" }],
      { duration: 280, easing: "ease-out" },
    );
    animation.onfinish = stop;
    animation.oncancel = stop;
  });
  motion.addEventListener("change", stop);
  document.addEventListener("visibilitychange", stop);
  window.addEventListener("blur", stop);
  observer.observe(element);
  return stop;
}

export interface TaskStatus {
  readonly color: TaskStatusColor;
  readonly label: string;
  /** True while work is actively running. */
  readonly running: boolean;
}

export function useTaskStatusChanges(statusKey: string | null) {
  const [previous, setPrevious] = useState({ statusKey, changes: 0 });
  if (previous.statusKey !== statusKey) {
    setPrevious({ statusKey, changes: previous.changes + 1 });
  }
  return previous.changes;
}

/** A glyph and short label, with one transition when the status changes. */
export function TaskStatusBadge({
  status,
  icon,
  stage,
  motion,
  resultRef,
  decorative = false,
  size = "default",
  className,
}: {
  readonly status: TaskStatus;
  readonly icon?: TaskStatusColor | undefined;
  readonly stage?: Pick<TaskStatus, "label" | "color"> | null;
  readonly motion?: "sidebar" | undefined;
  readonly resultRef?: React.RefCallback<HTMLSpanElement> | undefined;
  readonly decorative?: boolean;
  readonly size?: "default" | "small" | "inline";
  readonly className?: string;
}) {
  const { Icon } = TASK_STATUS_PRESENTATION[icon ?? status.color];
  const colorClassName = TASK_STATUS_PRESENTATION[status.color].className;
  const changes = useTaskStatusChanges(motion ? null : `${status.color}:${status.label}`);
  const transition = !motion && changes > 0;
  return (
    <span
      key={changes}
      aria-hidden={decorative || undefined}
      data-slot="task-status"
      data-status={status.color}
      className={cn(
        "inline-flex shrink-0 items-center gap-[0.2em] whitespace-nowrap font-medium tabular-nums",
        decorative && "select-none",
        size === "small" && "text-xs",
        size === "inline" && "text-inline-status",
        transition && "motion-safe:animate-task-status-change",
        colorClassName,
        className,
      )}
    >
      {status.running ? (
        <RunningTaskGlyph
          rotate={motion === "sidebar"}
          className={cn("size-[1em]", transition && "motion-safe:animate-task-chip-pop")}
        />
      ) : (
        <span
          key={motion && (icon ?? status.color)}
          aria-hidden
          ref={resultRef}
          className={cn(
            "inline-flex size-[1em]",
            transition && "motion-safe:animate-task-chip-pop",
          )}
        >
          <Icon className="size-full" />
        </span>
      )}
      {status.label}
      {stage ? (
        <span
          className={cn(
            TASK_STATUS_PRESENTATION[stage.color].className,
            "max-w-[12ch] truncate font-normal",
          )}
        >
          {" · "}
          {stage.label}
        </span>
      ) : null}
    </span>
  );
}
