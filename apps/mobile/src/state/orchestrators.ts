import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorHubHost,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import type { EnvironmentId, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { environmentThreadShells } from "./threads";

const sameIds = (left: ReadonlyArray<EnvironmentId>, right: ReadonlyArray<EnvironmentId>) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * Environments whose projects have orchestrators. Offline ones too: the list keeps its last known
 * state, as the threads do.
 */
export const orchestratorEnvironmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([environmentId, config]) =>
    config.environment.capabilities.orchestrators === true ? [environmentId] : [],
  ),
).pipe(Atom.withEquality(sameIds), Atom.withLabel("mobile:orchestrator-environment-ids"));

export const orchestratorEnvironment = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom: orchestratorEnvironmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
});

export function useProjectStanding(ref: ScopedProjectRef) {
  return useAtomValue(
    orchestratorEnvironment.projectStandingsAtom,
    (standings) => standings.get(projectStandingKey(ref)) ?? null,
  );
}

export function useOrchestratorHubHost(shell: EnvironmentThreadShell | null) {
  return useAtomValue(orchestratorEnvironment.projectStandingsAtom, () =>
    orchestratorHubHost(shell),
  );
}

export function useOrchestratorArrangement() {
  return useAtomValue(orchestratorEnvironment.arrangementAtom);
}

export function useOrchestratorOwnedThreadTitle(ref: ScopedThreadRef | null) {
  return useAtomValue(orchestratorEnvironment.arrangementAtom, ({ ownedThreadTitleByKey }) =>
    ref === null ? null : (ownedThreadTitleByKey.get(threadKey(ref)) ?? null),
  );
}

/** An orchestrator by its own chat; null for any other chat. */
export function useOrchestrator(ref: ScopedThreadRef) {
  return useAtomValue(
    orchestratorEnvironment.arrangementAtom,
    ({ orchestrators }) =>
      orchestrators.find(
        (orchestrator) =>
          orchestrator.threadId === ref.threadId &&
          orchestrator.environmentId === ref.environmentId,
      ) ?? null,
  );
}

/** The orchestrator an agent's chat works for. */
export function useOrchestratorOwner(ref: ScopedThreadRef | null) {
  return useAtomValue(orchestratorEnvironment.arrangementAtom, ({ ownerByThreadKey }) =>
    ref === null ? null : (ownerByThreadKey.get(threadKey(ref)) ?? null),
  );
}

export function useOrchestratorsSupported(environmentId: EnvironmentId | null) {
  return useAtomValue(
    orchestratorEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.includes(environmentId),
  );
}

/** Whether this device may add chats to and remove them from orchestrators there. */
export function useCanSetOrchestratorAgent(environmentId: EnvironmentId | null) {
  const supported = useOrchestratorsSupported(environmentId);
  const permitted = useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId));
  const connected = useAtomValue(
    connectedEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.includes(environmentId),
  );
  return supported && permitted && connected;
}
