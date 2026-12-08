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

/** Open chats' states, most pressing first. */
export const OPEN_CHAT_STATES = ["needs-you", "failed", "working", "idle"] as const;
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
  readonly expanded: boolean;
  /** Every agent still in play. */
  readonly agents: ReadonlyArray<OrchestratorAgent>;
  readonly listedAgents: ReadonlyArray<OrchestratorAgent>;
}

/** Arranges the sidebar section. `openThreadKey` is a `scopedThreadKey`. */
export function arrangeSidebarOrchestrators(input: {
  readonly projects: ReadonlyArray<OrchestratorProject>;
  readonly statusOf: (project: OrchestratorProject) => OrchestratorRowStatus | null;
  /** Project keys, or null for every project. */
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  /** By `threadKey`: threads the tag filter hides, and snoozed ones, which have their own shelf. */
  readonly hiddenThreadKeys: ReadonlySet<string>;
  readonly expandedKeys: ReadonlyArray<string>;
  readonly showAll: boolean;
  readonly openThreadKey: string | null;
}): {
  readonly rows: ReadonlyArray<SidebarOrchestratorRow>;
  /** Projects the short list leaves out, whether or not it is showing all. */
  readonly moreCount: number;
  /** Chats that need the user, the left out rows' included. */
  readonly needsYouCount: number;
} {
  const isOpen = (ref: ScopedThreadRef) => scopedThreadKey(ref) === input.openThreadKey;
  const all = input.projects
    .filter(({ key }) => input.scopedProjectKeys?.has(key) !== false)
    .map((project): SidebarOrchestratorRow => {
      const { environmentId } = project.ref;
      const agentRef = (agent: OrchestratorAgent) => scopeThreadRef(environmentId, agent.threadId);
      const agents = (project.orchestrator?.agents ?? []).filter(
        (agent) => !agent.settled && !input.hiddenThreadKeys.has(threadKey(agentRef(agent))),
      );
      const expanded = input.expandedKeys.includes(project.key);
      return {
        ...project,
        threadRef:
          project.orchestrator && scopeThreadRef(environmentId, project.orchestrator.threadId),
        status: input.statusOf(project),
        expanded,
        agents,
        // The open agent stays listed, however far down or folded away it is.
        listedAgents: agents.filter(
          (agent, index) =>
            (expanded && index < ORCHESTRATOR_AGENT_PREVIEW_COUNT) || isOpen(agentRef(agent)),
        ),
      };
    });
  const short = all.filter(
    ({ status, threadRef, ref, orchestrator }, index) =>
      index < ORCHESTRATOR_PROJECT_COUNT ||
      (status !== null && status.kind !== "quiet" && status.kind !== "idle") ||
      (threadRef !== null && isOpen(threadRef)) ||
      orchestrator?.agents.some((agent) =>
        isOpen(scopeThreadRef(ref.environmentId, agent.threadId)),
      ),
  );
  return {
    rows: input.showAll ? all : short,
    moreCount: all.length - short.length,
    needsYouCount: all.reduce(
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
