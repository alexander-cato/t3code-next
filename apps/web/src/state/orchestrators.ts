import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentOrchestrator,
  type OrchestratorArrangement,
  type OrchestratorRequestChat,
  standingHostWork,
  orchestratorQueue,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import { createProjectPromptsAtom, type WorkPrompt } from "@t3tools/client-runtime/project-work";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentProjects } from "./projects";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "./session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  olderSettledThreads,
  orchestratorRequestRowsAtom,
} from "./threads";

// Offline ones too: the list keeps its last known state, as the threads do.
const orchestratorEnvironmentIdsAtom = Atom.make((get) => {
  const next = [...get(environmentPresentations.serverConfigsAtom)].flatMap(([id, config]) =>
    config.environment.capabilities.orchestrators === true &&
    sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationReadScope)
      ? [id]
      : [],
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null && arrayElementsEqual(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-orchestrator-environment-ids"));

export const orchestratorEnvironment = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom: orchestratorEnvironmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
  olderSettledAtom: olderSettledThreads.olderSettledAtom,
});

/** Every open request in a project, with the tasks each is about. */
export const projectPromptsAtom = createProjectPromptsAtom({
  projectStandingsAtom: orchestratorEnvironment.projectStandingsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  requestRowsAtom: orchestratorRequestRowsAtom,
});

/** The open requests of every project with an orchestrator there, for the Global list. */
const environmentPromptsAtom = Atom.family((key: string) => {
  const [environmentId, canWrite] = JSON.parse(key) as [EnvironmentId, boolean];
  return Atom.make((get) => {
    const prompts = new Map<ProjectId, ReadonlyArray<WorkPrompt>>();
    for (const lead of get(orchestratorEnvironment.arrangementAtom).orchestrators) {
      if (lead.environmentId !== environmentId) continue;
      prompts.set(
        lead.projectId,
        get(projectPromptsAtom({ environmentId, projectId: lead.projectId }, canWrite)),
      );
    }
    return prompts;
  }).pipe(Atom.setIdleTTL(0));
});

export function useEnvironmentPrompts(environmentId: EnvironmentId, canWrite: boolean) {
  return useAtomValue(environmentPromptsAtom(JSON.stringify([environmentId, canWrite])));
}

/** By `projectStandingKey`. */
export function useProjectStandings(): ReadonlyMap<string, ProjectStanding> {
  return useAtomValue(orchestratorEnvironment.projectStandingsAtom);
}

export function useCanReadProjectTasks(environmentId: EnvironmentId | null) {
  const supported = useAtomValue(
    orchestratorEnvironment.arrangementAtom,
    (arrangement) => environmentId !== null && arrangement.globalByEnvironmentId.has(environmentId),
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return supported && canRead;
}

/** Every environment's orchestrators. Keys are `threadKey`s, not `scopedThreadKey`s. */
export function useOrchestratorArrangement(): OrchestratorArrangement {
  return useAtomValue(orchestratorEnvironment.arrangementAtom);
}

const orchestratorListPendingAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (!presentation?.entry.enabled || presentation.entry.unsupportedReason !== undefined) {
      return false;
    }
    return (
      presentation.serverConfig === null ||
      (presentation.serverConfig.environment.capabilities.orchestrators === true &&
        get(orchestratorEnvironment.listPendingAtom(environmentId)))
    );
  }),
);

export function useOrchestratorListPending(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(orchestratorListPendingAtom(environmentId));
}

export function readOrchestratorArrangement(): OrchestratorArrangement {
  return appAtomRegistry.get(orchestratorEnvironment.arrangementAtom);
}

/** Environments whose server has orchestrators, connected or not. */
export function useOrchestratorEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(orchestratorEnvironmentIdsAtom);
}

const globalOrchestratorsAtom = Atom.make((get) => {
  const { globalByEnvironmentId } = get(orchestratorEnvironment.arrangementAtom);
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const projects = get(environmentProjects.projectsAtom);
  return get(environmentSummaries.identitiesAtom).flatMap(({ environmentId, label }) => {
    const existing = globalByEnvironmentId.get(environmentId);
    if (existing === undefined) return [];
    if (
      !existing &&
      (!connected.includes(environmentId) ||
        !get(orchestratorEnvironment.open.permissionAtom(environmentId)))
    )
      return [];
    // The chat needs a workspace only when it is first opened. Project filters never change it.
    const live = projects.filter(
      (project) => project.environmentId === environmentId && project.archivedAt == null,
    );
    const projectId =
      existing?.projectId ?? live.find((project) => !project.isScratch)?.id ?? live[0]?.id;
    return projectId === undefined
      ? []
      : [
          {
            ref: scopeProjectRef(environmentId, projectId),
            environmentLabel: label,
            threadRef: existing && scopeThreadRef(environmentId, existing.threadId),
          },
        ];
  });
}).pipe(Atom.withLabel("web-global-orchestrators"));

export function useGlobalOrchestrators() {
  return useAtomValue(globalOrchestratorsAtom);
}

const noHostRequests = Atom.make(null);

export function useStandingHost(
  threadRef: ScopedThreadRef | null,
  host: EnvironmentThreadShell | null,
) {
  const pending = useAtomValue(
    host && threadRef ? environmentThreadDetails.pendingRequestsAtom(threadRef) : noHostRequests,
  );
  const inlineDecisionIds = new Set(
    pending?.userInputs
      .filter((request) => request.decisionCard && request.questions.length)
      .map((request) => request.requestId),
  );
  const displayed = inlineDecisionIds.size;
  const remaining = Math.max(0, (host?.pendingDecisionCount ?? 0) - displayed);
  // Decisions above the composer have their own navigation. Keep other requests on the host reachable.
  const standingHost: OrchestratorRequestChat | null =
    host && displayed > 0
      ? {
          ...host,
          inlineDecisionIds,
          pendingDecisionCount: remaining,
          hasPendingUserInput:
            remaining > 0 ||
            (pending?.userInputs.length ?? 0) > displayed ||
            (host.source.pendingRuntimeRequest?.kind === "user_input" &&
              !host.source.pendingRuntimeRequest.orchestratorDecision),
        }
      : host;
  return { standingHost, displayed };
}

export function useOrchestratorWork(ref: ScopedThreadRef) {
  const canWrite = useEnvironmentScope(ref.environmentId, AuthSourceControlWriteScope);
  const work = useAtomValue(orchestratorEnvironment.workAtom(ref, canWrite));
  const own = work.find(
    ({ chat, section }) =>
      section === "inbox" && chat.environmentId === ref.environmentId && chat.id === ref.threadId,
  );
  const { standingHost, displayed } = useStandingHost(ref, own?.chat ?? null);
  const hostWork = displayed && standingHost ? standingHostWork(standingHost, canWrite) : null;
  const items =
    own && displayed && standingHost
      ? work.flatMap((item) =>
          item !== own ? [item] : hostWork ? [{ ...item, ...hostWork, chat: standingHost }] : [],
        )
      : work;
  const queue = orchestratorQueue(ref, useOrchestratorArrangement(), items);
  return { items, queue };
}

/** Whether chats there can be added to and removed from orchestrators now. */
export function readOrchestratorsSupported(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(orchestratorEnvironmentIdsAtom).includes(environmentId) &&
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId)
  );
}

const orchestratorAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => {
    const { orchestrators, globalByEnvironmentId } = get(orchestratorEnvironment.arrangementAtom);
    const global = globalByEnvironmentId.get(parseThreadKey(key).environmentId);
    if (global && threadKey(global) === key) return global;
    return orchestrators.find((orchestrator) => threadKey(orchestrator) === key) ?? null;
  }).pipe(Atom.withLabel(`web-orchestrator:${key}`)),
);

export function useOrchestrator(ref: ScopedThreadRef) {
  return useAtomValue(orchestratorAtomFamily(threadKey(ref)));
}

/** The orchestrator's shell and then its agents', held while nothing about them changes. */
const orchestratorShellsAtomFamily = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  let previous: ReadonlyArray<EnvironmentThreadShell | null> = [];
  return Atom.make((get) => {
    const agents = get(orchestratorAtomFamily(key))?.agents ?? [];
    const next = [threadId, ...agents.map((agent) => agent.threadId)].map((id) =>
      get(environmentThreadShells.quietThreadShellAtom({ environmentId, threadId: id })),
    );
    if (arrayElementsEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-orchestrator-shells:${key}`));
});

/** The chats that can wake an orchestrator, its own first, or null while it is not listed. */
export function useOrchestratorShells(
  ref: ScopedThreadRef,
): ReadonlyArray<EnvironmentThreadShell> | null {
  const key = threadKey(ref);
  const listed = useAtomValue(orchestratorAtomFamily(key)) !== null;
  const shells = useAtomValue(orchestratorShellsAtomFamily(key));
  return listed ? shells.filter((shell) => shell !== null) : null;
}

/** The orchestrator a chat works for. */
export function useThreadOrchestrator(ref: ScopedThreadRef): EnvironmentOrchestrator | null {
  return useOrchestratorArrangement().ownerByThreadKey.get(threadKey(ref)) ?? null;
}
