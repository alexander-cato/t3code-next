import type { ProjectShelf } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts";

import type { ProjectStatus } from "./projectStatus";

export interface OrchestratorsHeaderListItem {
  readonly type: "list-orchestrators";
  readonly key: string;
  readonly shelf: ProjectShelf;
  readonly collapsed: boolean;
  readonly count: number;
}

/** A project's orchestrator, whether or not its chat exists yet. */
export interface OrchestratorListItem extends ProjectStatus {
  readonly type: "list-orchestrator";
  readonly key: string;
  /** The global chat uses this project only as its initial workspace. */
  readonly global?: boolean;
  readonly project: EnvironmentProject;
  /** Another listed project has the same name. */
  readonly showsEnvironment: boolean;
  readonly threadId: ThreadId | null;
  /** Set when there is no state to show instead. */
  readonly lastActiveAt: string | null;
  readonly hasAgents: boolean;
  readonly expanded: boolean;
}

/** With nothing hidden it offers to show fewer projects. */
export interface OrchestratorsMoreListItem {
  readonly type: "list-orchestrators-more";
  readonly key: "list-orchestrators-more";
  readonly hiddenCount: number;
}

/** Separates the threads below from the orchestrators above. */
export interface ThreadsHeaderListItem {
  readonly type: "list-threads-header";
  readonly key: "list-threads-header";
}

export type OrchestratorSectionListItem =
  | OrchestratorsHeaderListItem
  | OrchestratorListItem
  | OrchestratorsMoreListItem
  | ThreadsHeaderListItem;

export function isOrchestratorSectionItem<Item extends { readonly type: string }>(
  item: Item,
): item is Extract<Item, OrchestratorSectionListItem> {
  return item.type.startsWith("list-orchestrator") || item.type === "list-threads-header";
}

export function orchestratorSectionItemsAreEqual(
  previous: { readonly type: string },
  item: OrchestratorSectionListItem,
): boolean {
  return (
    previous.type === item.type &&
    Object.entries(item).every(([field, value]) => {
      const before = (previous as unknown as Record<string, unknown>)[field];
      return field === "wait" ? sameWait(before, value) : before === value;
    })
  );
}

// A scheduled wake is an object, rebuilt with each list.
const sameWait = (before: unknown, after: unknown) =>
  before === after ||
  (typeof before === "object" &&
    before !== null &&
    "wakeAt" in before &&
    typeof after === "object" &&
    after !== null &&
    "wakeAt" in after &&
    before.wakeAt === after.wakeAt);

/** Orchestrators and their open agents are listed under Orchestrators; pinned ones also stay in Pinned. */
export function isNestedInOrchestrators(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "pinnedAt">,
  nestedThreadKeys: ReadonlySet<string> | undefined,
): boolean {
  return (
    nestedThreadKeys !== undefined &&
    nestedThreadKeys.size > 0 &&
    thread.pinnedAt == null &&
    nestedThreadKeys.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))
  );
}
