import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressure,
  HostPressureKind,
  hostPressureWarningKinds,
} from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export function hostPressureSummary(strained: ReadonlyArray<ShownHostPressure>) {
  const count = strained.length;
  const kind = strained[0]!.kinds[0]!;
  if (strained.some((entry) => entry.kinds[0] !== kind))
    return msg`${{ count }} machines need attention`;
  switch (kind) {
    case "memory":
      return msg`${{ count }} machines are low on memory`;
    case "disk":
      return msg`${{ count }} machines are almost out of disk space`;
    case "io":
      return msg`${{ count }} machines have disk I/O waits`;
    case "cpu":
      return msg`${{ count }} machines are overloaded`;
  }
}

export function hostPressureTitle(kind: HostPressureKind, name: string | null) {
  switch (kind) {
    case "memory":
      return name === null ? msg("Low on memory") : msg`${{ name }} is low on memory`;
    case "disk":
      return name === null
        ? msg("Almost out of disk space")
        : msg`${{ name }} is almost out of disk space`;
    case "io":
      return name === null ? msg("Disk I/O waits") : msg`Disk I/O waits on ${{ name }}`;
    case "cpu":
      return name === null ? msg("Machine overloaded") : msg`${{ name }} is overloaded`;
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
export function hostPressureExplanation(
  kind: HostPressureKind,
  pressure: HostPressure | null,
  formatBytes: (bytes: number) => string,
) {
  switch (kind) {
    case "memory":
      if (pressure?.macOSMemory) return macOSMemoryMessage(pressure.macOSMemory, formatBytes);
      return msg(
        "Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.",
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? msg("Agents fail once the disk is full. Remove worktrees you no longer need.")
        : msg`${{ free: formatBytes(pressure.diskFreeBytes) }} left where CCode keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`;
    case "cpu":
      return msg("Some tasks are waiting for a free CPU.");
    case "io":
      return msg("Some tasks are waiting for disk reads or writes.");
  }
}

export function macOSMemoryMessage(
  memory: NonNullable<HostPressure["macOSMemory"]>,
  formatBytes: (bytes: number) => string,
) {
  return memory.agentBytes === null
    ? msg("macOS can include local agents and their tools in CCode’s memory total.")
    : msg`Local agents and their tools use about ${{ usage: formatBytes(memory.agentBytes) }}. macOS can include this in CCode’s memory total.`;
}

import { type ClockStore, deadlineStore } from "./clock.ts";

/** A cause of a machine's warning, hidden on this device. */
export const HostPressureDismissal = Schema.Struct({
  environmentId: Schema.String,
  kind: HostPressureKind,
  /** The episode's start time; null from a server that does not send it. */
  since: Schema.NullOr(Schema.Number),
  /** When it may show again, in epoch ms; null hides it until the episode ends. */
  until: Schema.NullOr(Schema.Number),
});
export type HostPressureDismissal = typeof HostPressureDismissal.Type;

export const HostPressureDismissals = Schema.Array(HostPressureDismissal);
export type HostPressureDismissals = typeof HostPressureDismissals.Type;

export type HostPressureHide = "untilClear" | "hour" | "tomorrow";

export interface HostPressureTarget {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}

const HOUR_MS = 60 * 60 * 1000;

const episodeOf = (pressure: HostPressure, kind: HostPressureKind) =>
  kind === "memory" && pressure.macOSMemory
    ? pressure.macOSMemory.since
    : (pressure.severeSince?.[kind] ?? null);

export const hostPressureNoticeKind = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);

/** Advances through elapsed dismissal deadlines, with no ticks between them. */
export function hostPressureDismissalClock(dismissals: HostPressureDismissals): ClockStore<number> {
  const deadlines = new Map<number, ReturnType<typeof deadlineStore>>();
  for (const { until } of dismissals) {
    if (until !== null && !deadlines.has(until)) deadlines.set(until, deadlineStore(until));
  }
  return {
    getSnapshot: () => {
      let elapsed = 0;
      for (const [until, store] of deadlines) {
        if (until > elapsed && store.getSnapshot()) elapsed = until;
      }
      return elapsed;
    },
    subscribe: (listener) => {
      const subscriptions = Array.from(deadlines.values(), (store) => store.subscribe(listener));
      return () => {
        for (const unsubscribe of subscriptions) unsubscribe();
      };
    },
  };
}

/**
 * The CPU and I/O causes share one overload notice. A timed hide covers the notice until its
 * deadline, and "until it clears" covers the server's current episode.
 */
export function shownHostPressureKinds(
  dismissals: HostPressureDismissals,
  target: HostPressureTarget,
  now: number,
): ReadonlyArray<HostPressureKind> {
  return hostPressureWarningKinds(target.pressure).filter((kind) => {
    const since = episodeOf(target.pressure, kind);
    return !dismissals.some(
      (dismissal) =>
        dismissal.environmentId === target.environmentId &&
        hostPressureNoticeKind(dismissal.kind) === hostPressureNoticeKind(kind) &&
        (dismissal.until === null
          ? since !== null && dismissal.since === since
          : now < dismissal.until),
    );
  });
}

/** Without episode times the end of a problem is unknowable, so only timed hides are offered. */
export function canHideHostPressureUntilClear(targets: ReadonlyArray<HostPressureTarget>): boolean {
  return targets.every((target) => target.pressure.severeSince !== undefined);
}

/** 9:00 the next local day, the default "Tomorrow" snooze. */
function tomorrowMorning(now: number): number {
  // oxlint-disable-next-line effecttsgo/global-date -- the device's local calendar, outside any Effect.
  const date = new Date(now);
  // Hour first: advancing a late time can land in a DST gap and roll into the day after.
  date.setHours(9, 0, 0, 0);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

/** A target with the kinds its notice displayed. */
export interface ShownHostPressure extends HostPressureTarget {
  readonly kinds: ReadonlyArray<HostPressureKind>;
}

/**
 * Hides the kinds the notice displayed, dropping hides that have expired. Not recomputed here:
 * a hide expiring between render and press would hide a kind the user never saw.
 */
export function hideHostPressure(
  dismissals: HostPressureDismissals,
  targets: ReadonlyArray<ShownHostPressure>,
  hide: HostPressureHide,
  now: number,
): HostPressureDismissals {
  const added = targets.flatMap((target) =>
    target.kinds.map((kind): HostPressureDismissal => {
      const since = episodeOf(target.pressure, kind);
      return {
        environmentId: target.environmentId,
        kind,
        since,
        until:
          hide === "tomorrow"
            ? tomorrowMorning(now)
            : hide === "hour" || since === null
              ? now + HOUR_MS
              : null,
      };
    }),
  );
  const replaced = (dismissal: HostPressureDismissal) =>
    added.some(
      (next) => next.environmentId === dismissal.environmentId && next.kind === dismissal.kind,
    );
  return [
    ...dismissals.filter(
      (dismissal) => !replaced(dismissal) && (dismissal.until === null || now < dismissal.until),
    ),
    ...added,
  ];
}
