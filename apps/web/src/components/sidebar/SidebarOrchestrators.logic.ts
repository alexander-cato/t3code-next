import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  orchestratorAgentState,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { OrchestratorAgent, ScopedThreadRef } from "@t3tools/contracts";

import type { OrchestratorProject } from "../../orchestratorProjects";

export const ORCHESTRATOR_PROJECT_COUNT = 8;
export const ORCHESTRATOR_AGENT_PREVIEW_COUNT = 8;

const PRESSING_CHAT_STATES = ["needs-you", "failed", "working"] as const;

/** Open chats' states, most pressing first. */
export const OPEN_CHAT_STATES = [...PRESSING_CHAT_STATES, "idle"] as const;
export type OpenChatState = (typeof OPEN_CHAT_STATES)[number];

export type OrchestratorRowStatus =
  | { readonly kind: OpenChatState; readonly count: number }
  | { readonly kind: "quiet"; readonly activeAt: string };

/** The orchestrator's own chat counts too, though a finished turn only until it is read. */
export function orchestratorRowStatus(
  standing: ProjectStanding | undefined,
  own: { readonly shell: EnvironmentThreadShell; readonly unread: boolean } | null,
): OrchestratorRowStatus | null {
  const ownState = own === null ? null : orchestratorAgentState({ settled: false }, own.shell);
  for (const kind of OPEN_CHAT_STATES) {
    const ownCount = ownState === kind && (kind !== "idle" || own?.unread) ? 1 : 0;
    const count = (standing?.chats[kind].length ?? 0) + ownCount;
    if (count > 0) return { kind, count };
  }
  const activeAt = [standing?.lastActiveAt, own?.shell.latestRun?.completedAt]
    .filter((at) => at != null)
    .toSorted()
    .at(-1);
  return activeAt === undefined ? null : { kind: "quiet", activeAt };
}

export interface SidebarOrchestratorRow extends OrchestratorProject {
  /** Null until the chat is first opened. */
  readonly threadRef: ScopedThreadRef | null;
  readonly status: OrchestratorRowStatus | null;
  /** True when the orchestrator or an unsettled agent has an unseen completion. */
  readonly hasUnread: boolean;
  readonly hasOpenAgents: boolean;
  readonly expanded: boolean;
  /** Open attached chats eligible for a row under this orchestrator. */
  readonly agents: ReadonlyArray<OrchestratorAgent>;
  readonly listedAgents: ReadonlyArray<OrchestratorAgent>;
}

export function isOrchestratorRowOpen(
  row: Pick<SidebarOrchestratorRow, "threadRef" | "ref" | "orchestrator">,
  openThreadKey: string | null,
): boolean {
  if (openThreadKey === null) return false;
  if (row.threadRef !== null && scopedThreadKey(row.threadRef) === openThreadKey) return true;
  return (
    row.orchestrator?.agents.some(
      (agent) =>
        scopedThreadKey(scopeThreadRef(row.ref.environmentId, agent.threadId)) === openThreadKey,
    ) ?? false
  );
}

export function isOrchestratorRowPressing(row: Pick<SidebarOrchestratorRow, "status">): boolean {
  return PRESSING_CHAT_STATES.some((kind) => row.status?.kind === kind);
}

function findPressingOrchestrator<Row extends Pick<SidebarOrchestratorRow, "threadRef" | "status">>(
  rows: readonly Row[],
): Row | undefined {
  for (const kind of PRESSING_CHAT_STATES) {
    const row = rows.find(
      (candidate) => candidate.threadRef !== null && candidate.status?.kind === kind,
    );
    if (row !== undefined) return row;
  }
  return undefined;
}

export function pickPrimaryOrchestratorRow(
  rows: readonly SidebarOrchestratorRow[],
  openThreadKey: string | null,
): SidebarOrchestratorRow | null {
  return (
    rows.find((row) => isOrchestratorRowOpen(row, openThreadKey)) ??
    findPressingOrchestrator(rows) ??
    rows.find((row) => row.threadRef !== null) ??
    rows[0] ??
    null
  );
}

export function resolveOrchestratorFolderDot(
  rows: ReadonlyArray<Pick<SidebarOrchestratorRow, "threadRef" | "status" | "hasUnread">>,
  collapsed: boolean,
) {
  const kind = findPressingOrchestrator(rows)?.status?.kind;
  if (kind === "needs-you") return "attention";
  if (kind === "failed" || kind === "working") return kind;
  return collapsed && rows.some((row) => row.threadRef !== null && row.hasUnread) ? "unread" : null;
}

/** A collapsed folder keeps only the rows needed to show its current chat. */
export function folderVisibleOrchestratorRows(
  rows: readonly SidebarOrchestratorRow[],
  folderCollapsed: boolean,
  openThreadKey: string | null,
): ReadonlyArray<SidebarOrchestratorRow & { readonly threadRef: ScopedThreadRef }> {
  return rows.flatMap((row) => {
    if (row.threadRef === null) return [];
    const existing = { ...row, threadRef: row.threadRef };
    if (!folderCollapsed) return [existing];
    if (!isOrchestratorRowOpen(row, openThreadKey)) return [];
    return [
      {
        ...existing,
        expanded: false,
        listedAgents: row.listedAgents.filter(
          (agent) =>
            scopedThreadKey(scopeThreadRef(row.ref.environmentId, agent.threadId)) ===
            openThreadKey,
        ),
      },
    ];
  });
}

/** Arranges orchestrator rows for both the compact default-mode strip and project folders. `openThreadKey` is a `scopedThreadKey`. */
export function arrangeSidebarOrchestrators(input: {
  readonly projects: ReadonlyArray<OrchestratorProject>;
  readonly statusOf: (project: OrchestratorProject) => OrchestratorRowStatus | null;
  readonly isUnread?: (ref: ScopedThreadRef) => boolean;
  /** Project keys, or null for every project. */
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** By `threadKey`: threads the tag filter hides, and snoozed ones, which have their own shelf. */
  readonly hiddenThreadKeys: ReadonlySet<string>;
  /** By `scopedThreadKey`: chats already in the Pinned section. */
  readonly pinnedThreadKeys: ReadonlySet<string>;
  readonly expandedKeys: ReadonlyArray<string>;
  readonly showAll: boolean;
  readonly openThreadKey: string | null;
}): {
  /** Rows for the compact default-mode strip (only active orchestrators or scoped projects). */
  readonly rows: ReadonlyArray<SidebarOrchestratorRow>;
  /** Every orchestrator-capable project row, for folder headers and the project picker. */
  readonly allRows: ReadonlyArray<SidebarOrchestratorRow>;
  /** Active rows the short list leaves out, whether or not it is showing all. */
  readonly moreCount: number;
  /** Chats that need the user across active rows, the left out rows' included. */
  readonly needsYouCount: number;
} {
  const isOpen = (ref: ScopedThreadRef) => scopedThreadKey(ref) === input.openThreadKey;
  const allRows = input.projects.map((project): SidebarOrchestratorRow => {
    const { environmentId } = project.ref;
    const agentRef = (agent: OrchestratorAgent) => scopeThreadRef(environmentId, agent.threadId);
    const openAgents = (project.orchestrator?.agents ?? []).filter(
      (agent) => !agent.settled && !input.hiddenThreadKeys.has(threadKey(agentRef(agent))),
    );
    const agents = openAgents.filter(
      (agent) =>
        agent.addedBy !== "orchestrator" &&
        !input.pinnedThreadKeys.has(scopedThreadKey(agentRef(agent))),
    );
    const expanded = input.expandedKeys.includes(project.key);
    const threadRef =
      project.orchestrator && scopeThreadRef(environmentId, project.orchestrator.threadId);
    const hasUnread =
      (threadRef !== null && input.isUnread?.(threadRef) === true) ||
      openAgents.some((agent) => input.isUnread?.(agentRef(agent)) === true);
    return {
      ...project,
      threadRef,
      status: input.statusOf(project),
      hasUnread,
      hasOpenAgents: openAgents.length > 0,
      expanded,
      agents,
      // The open attached chat stays listed, however far down or folded away it is.
      listedAgents: agents.filter(
        (agent, index) =>
          (expanded && index < ORCHESTRATOR_AGENT_PREVIEW_COUNT) || isOpen(agentRef(agent)),
      ),
    };
  });
  const scoped = allRows.filter(({ key }) => input.scopedProjectKeys?.has(key) !== false);
  // Only show projects that actually have an active orchestrator chat, active/waiting agents,
  // an open orchestrator/agent thread, or are explicitly scoped by the project filter.
  const active = scoped.filter(
    (row) =>
      row.orchestrator !== null ||
      row.hasOpenAgents ||
      isOrchestratorRowOpen(row, input.openThreadKey) ||
      (input.scopedProjectKeys !== null && input.scopedProjectKeys.has(row.key)),
  );
  const short = active.filter(
    (row, index) =>
      index < ORCHESTRATOR_PROJECT_COUNT ||
      isOrchestratorRowPressing(row) ||
      isOrchestratorRowOpen(row, input.openThreadKey),
  );
  return {
    rows: input.showAll ? active : short,
    allRows,
    moreCount: active.length - short.length,
    needsYouCount: active.reduce(
      (total, { status }) => total + (status?.kind === "needs-you" ? status.count : 0),
      0,
    ),
  };
}

/** The section's chats top to bottom, as previous and next thread walk them. */
export function sidebarOrchestratorThreadKeys(
  rows: ReadonlyArray<SidebarOrchestratorRow>,
): ReadonlyArray<string> {
  return rows.flatMap((row) =>
    row.threadRef === null
      ? []
      : [
          scopedThreadKey(row.threadRef),
          ...row.listedAgents.map((agent) =>
            scopedThreadKey(scopeThreadRef(row.ref.environmentId, agent.threadId)),
          ),
        ],
  );
}
