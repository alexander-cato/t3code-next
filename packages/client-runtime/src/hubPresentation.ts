import type { HubConfig, HubSnapshot, HubTask, HubTaskBucket } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type HubTaskGroupId = "waiting" | "working" | "queued" | "todo" | "done";

const GROUP_OF_STATE: Record<HubTask["state"], HubTaskGroupId> = {
  waiting_on_user: "waiting",
  dispatching: "working",
  working: "working",
  queued: "queued",
  todo: "todo",
  completed: "done",
  failed: "done",
  cancelled: "done",
};

const GROUP_ORDER: ReadonlyArray<HubTaskGroupId> = ["waiting", "working", "queued", "todo", "done"];

export interface HubTaskGroup {
  readonly id: HubTaskGroupId;
  readonly tasks: ReadonlyArray<HubTask>;
}

/** Tasks that need the user first, then running, queued, to-do and finished work. */
export function groupHubTasks(tasks: ReadonlyArray<HubTask>): ReadonlyArray<HubTaskGroup> {
  const byGroup = new Map<HubTaskGroupId, HubTask[]>();
  for (const task of tasks) {
    const group = GROUP_OF_STATE[task.state];
    const list = byGroup.get(group);
    if (list) list.push(task);
    else byGroup.set(group, [task]);
  }
  return GROUP_ORDER.flatMap((id) => {
    const list = byGroup.get(id);
    if (!list) return [];
    // Queued work and to-dos read oldest first; other groups show the latest change on top.
    const sorted = [...list].sort((left, right) =>
      id === "queued" || id === "todo"
        ? left.updatedAt.localeCompare(right.updatedAt)
        : right.updatedAt.localeCompare(left.updatedAt),
    );
    return [{ id, tasks: sorted }];
  });
}

export function hubTaskGroupLabel(id: HubTaskGroupId, resolve: MFunctionType = mFallback): string {
  switch (id) {
    case "waiting":
      return resolve(msg("Waiting on you"));
    case "working":
      return resolve(msg("Working", { $context: "hub workers that are running" }));
    case "queued":
      return resolve(msg("Queued", { $context: "hub tasks waiting for a free worker" }));
    case "todo":
      return resolve(msg("To-dos"));
    case "done":
      return resolve(msg("Finished", { $context: "hub tasks that ended" }));
  }
}

export function hubTaskStateLabel(
  state: HubTask["state"],
  resolve: MFunctionType = mFallback,
): string {
  switch (state) {
    case "todo":
      return resolve(msg("To-do"));
    case "queued":
      return resolve(msg("Queued", { $context: "hub task state" }));
    case "dispatching":
      return resolve(msg("Starting", { $context: "hub task state" }));
    case "working":
      return resolve(msg("Working", { $context: "hub task state" }));
    case "waiting_on_user":
      return resolve(msg("Waiting on you"));
    case "completed":
      return resolve(msg("Done", { $context: "hub task state" }));
    case "failed":
      return resolve(msg("Failed", { $context: "hub task state" }));
    case "cancelled":
      return resolve(msg("Cancelled", { $context: "hub task state" }));
  }
}

export function hubTaskStateVariant(
  state: HubTask["state"],
): "warning" | "info" | "secondary" | "success" | "error" | "outline" {
  switch (state) {
    case "waiting_on_user":
      return "warning";
    case "dispatching":
    case "working":
      return "info";
    case "queued":
      return "secondary";
    case "todo":
      return "outline";
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
      return "secondary";
  }
}

export interface HubTaskActions {
  /** Hand a to-do to its model. */
  readonly queue: boolean;
  /** Send a stalled task to its worker again, under the same key. */
  readonly retry: boolean;
  /** Give up on a stalled task; its history stays. */
  readonly stop: boolean;
  readonly edit: boolean;
  readonly cancel: boolean;
  /** A confirmed worker run exists; the user continues there. */
  readonly openWorker: boolean;
}

export function hubTaskActions(task: HubTask): HubTaskActions {
  const hasRun = task.runId !== null;
  switch (task.state) {
    case "todo":
      return {
        queue: true,
        retry: false,
        stop: false,
        edit: true,
        cancel: true,
        openWorker: false,
      };
    case "queued":
      return {
        queue: false,
        retry: false,
        stop: false,
        edit: true,
        cancel: true,
        openWorker: false,
      };
    case "waiting_on_user":
      return {
        queue: false,
        retry: task.stalled ?? !hasRun,
        stop: task.stalled ?? !hasRun,
        edit: false,
        cancel: false,
        openWorker: hasRun,
      };
    case "dispatching":
    case "working":
    case "completed":
    case "failed":
    case "cancelled":
      return {
        queue: false,
        retry: false,
        stop: false,
        edit: false,
        cancel: false,
        openWorker: hasRun,
      };
  }
}

export function hubBusyWorkerCount(tasks: ReadonlyArray<HubTask>): number {
  return tasks.filter((task) => task.state === "dispatching" || task.state === "working").length;
}

const HUB_FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isHubFileName(name: string): boolean {
  return HUB_FILE_NAME.test(name);
}

/** A file name the Hub accepts, from a title such as the coordinator chat's. */
export function hubFileNameFrom(title: string, fallback = "hub"): string {
  const normalized = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  const start = normalized.startsWith("-") ? 1 : 0;
  const truncated = normalized.slice(start, start + 64);
  const slug = truncated.endsWith("-") ? truncated.slice(0, -1) : truncated;
  return isHubFileName(slug) ? slug : fallback;
}

const DEFAULT_HUB_CONCURRENCY = 3;

export function defaultHubConfig(threadTitle: string): HubConfig {
  return {
    concurrency: DEFAULT_HUB_CONCURRENCY,
    instructions: "",
    libraryName: hubFileNameFrom(threadTitle),
    paused: false,
  };
}

const BUCKET_OF_GROUP: Record<HubTaskGroupId, HubTaskBucket> = {
  waiting: "waiting_on_user",
  working: "running",
  queued: "queued",
  todo: "todo",
  done: "settled",
};

export function hubTaskGroupBucket(id: HubTaskGroupId): HubTaskBucket {
  return BUCKET_OF_GROUP[id];
}

/** Where the group's next page starts, or null when the live page holds all of it. */
export function hubTaskGroupNextCursor(snapshot: HubSnapshot, id: HubTaskGroupId): string | null {
  return snapshot.nextTaskCursors?.[BUCKET_OF_GROUP[id]] ?? null;
}

/**
 * An older page's tasks that are not already shown. The live snapshot stays authoritative: a
 * task that moved since the page was read keeps its live row.
 */
export function unseenHubTasks(
  tasks: ReadonlyArray<HubTask>,
  seen: ReadonlySet<string>,
): ReadonlyArray<HubTask> {
  const fresh = new Set<string>();
  return tasks.filter((task) => {
    if (seen.has(task.key) || fresh.has(task.key)) return false;
    fresh.add(task.key);
    return true;
  });
}
