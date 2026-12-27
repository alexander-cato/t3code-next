import { useAtomValue } from "@effect/atom-react";
import { orchestratorQueue } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  createEnvironmentPromptsAtom,
  createProjectPromptsAtom,
} from "@t3tools/client-runtime/project-work";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { environmentProjects } from "./projects";
import { environmentSession, sessionHasScope, useEnvironmentScope } from "./session";
import {
  environmentThreadShells,
  olderSettledThreads,
  orchestratorRequestRowsAtom,
} from "./threads";

const sameIds = (left: ReadonlyArray<EnvironmentId>, right: ReadonlyArray<EnvironmentId>) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * Environments whose projects have orchestrators. Offline ones too: the list keeps its last known
 * state, as the threads do.
 */
export const orchestratorEnvironmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([environmentId, config]) =>
    config.environment.capabilities.orchestrators === true &&
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationReadScope,
    )
      ? [environmentId]
      : [],
  ),
).pipe(Atom.withEquality(sameIds), Atom.withLabel("mobile:orchestrator-environment-ids"));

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
export const environmentPromptsAtom = createEnvironmentPromptsAtom({
  arrangementAtom: orchestratorEnvironment.arrangementAtom,
  projectPromptsAtom,
});

/** A global chat stays accessible without permission to create another one. */
export const globalOrchestratorHostsAtom = Atom.make((get) => {
  const { globalByEnvironmentId } = get(orchestratorEnvironment.arrangementAtom);
  const hosts = new Map<EnvironmentId, EnvironmentProject>();
  const projects = get(environmentProjects.projectsAtom);
  for (const [environmentId, global] of globalByEnvironmentId) {
    if (
      !global &&
      (!get(connectedEnvironmentIdsAtom).includes(environmentId) ||
        !get(orchestratorEnvironment.open.permissionAtom(environmentId)))
    )
      continue;
    const candidates = projects.filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null || project.id === global?.projectId),
    );
    const host =
      candidates.find((project) => project.id === global?.projectId) ??
      candidates.find((project) => !project.isScratch) ??
      candidates[0];
    if (host) hosts.set(environmentId, host);
  }
  return hosts;
});

export function useOrchestratorWork(ref: ScopedThreadRef) {
  const canWrite = useEnvironmentScope(ref.environmentId, AuthSourceControlWriteScope);
  const items = useAtomValue(orchestratorEnvironment.workAtom(ref, canWrite));
  const queue = orchestratorQueue(ref, useOrchestratorArrangement(), items);
  return { items, queue };
}

export function useOrchestratorArrangement() {
  return useAtomValue(orchestratorEnvironment.arrangementAtom);
}

export function useCanReadProjectTasks(environmentId: EnvironmentId | null) {
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const supported = useAtomValue(
    orchestratorEnvironment.arrangementAtom,
    (arrangement) => environmentId !== null && arrangement.globalByEnvironmentId.has(environmentId),
  );
  return permitted && supported;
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
    ({ orchestrators, globalByEnvironmentId }) => {
      const global = globalByEnvironmentId.get(ref.environmentId);
      if (global?.threadId === ref.threadId) return global;
      return (
        orchestrators.find(
          (orchestrator) =>
            orchestrator.threadId === ref.threadId &&
            orchestrator.environmentId === ref.environmentId,
        ) ?? null
      );
    },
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
