import { useAtomValue } from "@effect/atom-react";
import { chatTaskStage } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import { DEFAULT_SERVER_SETTINGS, type ScopedThreadRef } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveTaskStages } from "@t3tools/shared/taskStages";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells } from "./threads.ts";

const environmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([id, config]) =>
    config.environment.capabilities.orchestrators === true ? [id] : [],
  ),
);

export const orchestrators = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
});

export function useOrchestratorOwnedThreadTitle(ref: ScopedThreadRef) {
  return useAtomValue(orchestrators.arrangementAtom, ({ ownedThreadTitleByKey }) =>
    ownedThreadTitleByKey.get(threadKey(ref)),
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
