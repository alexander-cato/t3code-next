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

// Continuous rotation keeps the compositor active on high-refresh displays.
const continuousTaskMotion = false;

const observeRunningGlyph = (element: HTMLSpanElement | null) =>
  observeVisibleAnimation(element, { pauseWhileBlurred: true });

// A transform on an HTML wrapper can composite without animating the SVG itself.
export function RunningTaskGlyph({ className }: { readonly className?: string }) {
  return (
    <span
      aria-hidden
      data-slot="running-task-glyph"
      ref={continuousTaskMotion ? observeRunningGlyph : undefined}
      className={cn(
        "inline-flex shrink-0",
        continuousTaskMotion && "motion-safe:visible-animate-spin",
        className,
      )}
    >
      <LoaderCircleIcon className="size-full" />
    </span>
  );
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
  decorative = false,
  size = "default",
  className,
}: {
  readonly status: TaskStatus;
  readonly icon?: TaskStatusColor | undefined;
  readonly stage?: Pick<TaskStatus, "label" | "color"> | null;
  readonly decorative?: boolean;
  readonly size?: "default" | "small" | "inline";
  readonly className?: string;
}) {
  const { Icon } = TASK_STATUS_PRESENTATION[icon ?? status.color];
  const colorClassName = TASK_STATUS_PRESENTATION[status.color].className;
  const changes = useTaskStatusChanges(`${status.color}:${status.label}`);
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
        changes > 0 && "motion-safe:animate-task-status-change",
        colorClassName,
        className,
      )}
    >
      {status.running ? (
        <RunningTaskGlyph
          className={cn(
            "size-[1em]",
            changes > 0 && !continuousTaskMotion && "motion-safe:animate-task-chip-pop",
          )}
        />
      ) : (
        <span
          aria-hidden
          className={cn(
            "inline-flex size-[1em]",
            changes > 0 && "motion-safe:animate-task-chip-pop",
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
