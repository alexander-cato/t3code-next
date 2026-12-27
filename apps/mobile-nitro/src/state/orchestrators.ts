import { useAtomValue } from "@effect/atom-react";
import {
  chatTaskStage,
  createOrchestratorRequestRowsAtom,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  createEnvironmentPromptsAtom,
  createProjectPromptsAtom,
} from "@t3tools/client-runtime/project-work";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { isGlobalOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import {
  serverEnvironment,
  environmentSession,
  sessionHasScope,
  useEnvironmentScope,
} from "./server.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  olderSettledThreads,
} from "./threads.ts";

export const orchestratorEnvironmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([id, config]) =>
    config.environment.capabilities.orchestrators === true &&
    sessionHasScope(get(environmentSession.sessionStateAtom(id)), AuthOrchestrationReadScope)
      ? [id]
      : [],
  ),
);

export const orchestrators = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom: orchestratorEnvironmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
  olderSettledAtom: olderSettledThreads.olderSettledAtom,
});

export const orchestratorRequestRowsAtom = createOrchestratorRequestRowsAtom({
  quietThreadAtom: environmentThreadDetails.quietThreadAtom,
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
  quietVisibleTurnItemsAtom: environmentThreadDetails.quietVisibleTurnItemsAtom,
});

/** Every open request in a project, with the tasks each is about. */
export const projectPromptsAtom = createProjectPromptsAtom({
  projectStandingsAtom: orchestrators.projectStandingsAtom,
  quietThreadShellAtom: environmentThreadShells.quietThreadShellAtom,
  requestRowsAtom: orchestratorRequestRowsAtom,
});

/** The open requests of every project with an orchestrator there, for the Global list. */
export const environmentPromptsAtom = createEnvironmentPromptsAtom({
  arrangementAtom: orchestrators.arrangementAtom,
  projectPromptsAtom,
});

export function useOrchestratorOwnedThreadTitle(ref: ScopedThreadRef) {
  return useAtomValue(orchestrators.arrangementAtom, ({ ownedThreadTitleByKey }) =>
    ownedThreadTitleByKey.get(threadKey(ref)),
  );
}

export function useTasksProjectId(ref: ScopedThreadRef | null, projectId: ProjectId | null) {
  const canRead = useEnvironmentScope(ref?.environmentId ?? null, AuthOrchestrationReadScope);
  return useAtomValue(
    orchestrators.arrangementAtom,
    ({ ownerByThreadKey, globalByEnvironmentId }) =>
      canRead &&
      ref &&
      !isGlobalOrchestratorThreadId(ref.threadId) &&
      globalByEnvironmentId.has(ref.environmentId)
        ? (ownerByThreadKey.get(threadKey(ref))?.projectId ?? projectId)
        : null,
  );
}

/** Where an orchestrator's chat stands in its project's stages; null for other chats. */
export function useOwnedThreadStage(thread: EnvironmentThreadShell, owned: boolean) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(thread.environmentId));
  if (!owned) return null;
  const stages = resolveTaskStages(
    resolveProjectSettings(settings ?? DEFAULT_SERVER_SETTINGS, thread.projectId).settings
      .taskStages,
  );
  return chatTaskStage(thread, stages);
}
