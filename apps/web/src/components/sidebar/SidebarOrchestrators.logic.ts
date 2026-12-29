import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  projectShelf,
  projectShelves,
  type ProjectRowStatus,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { OrchestratorProject } from "../../orchestratorProjects";

export const ORCHESTRATOR_PROJECT_COUNT = 8;

const PRESSING_CHAT_STATES = ["needs-you", "failed", "working"] as const;

/** Open chats' states, most pressing first. */
export const OPEN_CHAT_STATES = [...PRESSING_CHAT_STATES, "idle"] as const;
export type OpenChatState = (typeof OPEN_CHAT_STATES)[number];

export type OrchestratorRowStatus = ProjectRowStatus;

export interface SidebarOrchestratorRow extends OrchestratorProject {
  /** Null until the chat is first opened. */
  readonly threadRef: ScopedThreadRef | null;
  readonly status: OrchestratorRowStatus | null;
  readonly hasOpenAgents: boolean;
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
        agent.addedBy === "orchestrator" &&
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

/** Arranges orchestrator rows for the sidebar. `openThreadKey` is a `scopedThreadKey`. */
export function arrangeSidebarOrchestrators(input: {
  readonly projects: ReadonlyArray<OrchestratorProject>;
  readonly statusOf: (project: OrchestratorProject) => OrchestratorRowStatus | null;
  /** By `projectStandingKey`. */
  readonly standings: ReadonlyMap<string, Pick<ProjectStanding, "recentlyUsed">>;
  /** Project keys, or null for every project. */
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** By `threadKey`: threads the tag filter hides, and snoozed ones, which have their own shelf. */
  readonly hiddenThreadKeys: ReadonlySet<string>;
  readonly showAll: boolean;
  readonly openThreadKey: string | null;
  /** Threads whose rows the short list never leaves out, as it keeps the open one. */
  readonly keptThreadKeys?: ReadonlySet<string>;
}): {
  readonly shelves: ReturnType<typeof projectShelves<SidebarOrchestratorRow>>;
  /** Project rows in the displayed status shelves. */
  readonly rows: ReadonlyArray<SidebarOrchestratorRow>;
  /** All workspace rows for picker actions. */
  readonly allRows: ReadonlyArray<SidebarOrchestratorRow>;
  /** Active rows the short list leaves out, whether or not it is showing all. */
  readonly moreCount: number;
  /** Chats that need the user across active rows, the left out rows' included. */
  readonly needsYouCount: number;
} {
  const allRows = input.projects.map((project): SidebarOrchestratorRow => {
    const { environmentId } = project.ref;
    const hasOpenAgents =
      project.orchestrator?.agents.some(
        (agent) =>
          !agent.settled &&
          !input.hiddenThreadKeys.has(threadKey({ environmentId, threadId: agent.threadId })),
      ) ?? false;
    const threadRef =
      project.orchestrator && scopeThreadRef(environmentId, project.orchestrator.threadId);
    return {
      ...project,
      threadRef,
      status: input.statusOf(project),
      hasOpenAgents,
    };
  });
  const scoped = allRows.filter(({ key }) => input.scopedProjectKeys?.has(key) !== false);
  // The sidebar's Needs you row lists what waits on the user, so a project that needs them leads
  // the group it would be in anyway instead of forming a second list of the same requests.
  const needsYou = (row: SidebarOrchestratorRow) => row.status?.kind === "needs-you";
  const shelfOf = (row: SidebarOrchestratorRow) =>
    needsYou(row) ? "working" : projectShelf(row.status, input.standings.get(row.key), row.project);
  let quietCount = 0;
  const short = scoped.filter(
    (row) =>
      shelfOf(row) !== "projects" ||
      ++quietCount <= ORCHESTRATOR_PROJECT_COUNT ||
      isOrchestratorRowOpen(row, input.openThreadKey) ||
      (row.threadRef !== null &&
        input.keptThreadKeys?.has(scopedThreadKey(row.threadRef)) === true),
  );
  const listed = input.showAll ? scoped : short;
  const shelves = projectShelves(
    [...listed.filter(needsYou), ...listed.filter((row) => !needsYou(row))],
    (row) => ({ shelf: shelfOf(row) }),
  );
  return {
    shelves,
    rows: shelves.flatMap(({ rows }) => rows),
    allRows,
    moreCount: scoped.length - short.length,
    needsYouCount: scoped.reduce(
      (total, { status }) => total + (status?.kind === "needs-you" ? status.count : 0),
      0,
    ),
  };
}

/** The section's chats top to bottom, as previous and next thread walk them. */
export function sidebarOrchestratorThreadKeys(
  rows: ReadonlyArray<SidebarOrchestratorRow>,
): ReadonlyArray<string> {
  return rows.flatMap((row) => (row.threadRef === null ? [] : [scopedThreadKey(row.threadRef)]));
}
