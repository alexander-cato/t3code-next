import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentOrchestrator,
  type OrchestratorArrangement,
  type ProjectStanding,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentThreadShells } from "./threads";

// Offline ones too: the list keeps its last known state, as the threads do.
const orchestratorEnvironmentIdsAtom = Atom.make((get) => {
  const next = [...get(environmentPresentations.serverConfigsAtom)].flatMap(([id, config]) =>
    config.environment.capabilities.orchestrators === true ? [id] : [],
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null && arrayElementsEqual(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-orchestrator-environment-ids"));

export const orchestratorEnvironment = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom: orchestratorEnvironmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
});

/** By `projectStandingKey`. */
export function useProjectStandings(): ReadonlyMap<string, ProjectStanding> {
  return useAtomValue(orchestratorEnvironment.projectStandingsAtom);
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

/** Whether chats there can be added to and removed from orchestrators now. */
export function readOrchestratorsSupported(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(orchestratorEnvironmentIdsAtom).includes(environmentId) &&
    appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId)
  );
}

const orchestratorAtomFamily = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      get(orchestratorEnvironment.arrangementAtom).orchestrators.find(
        (orchestrator) => threadKey(orchestrator) === key,
      ) ?? null,
  ).pipe(Atom.withLabel(`web-orchestrator:${key}`)),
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
