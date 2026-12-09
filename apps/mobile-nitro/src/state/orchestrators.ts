import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { createOrchestratorEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentThreadShells } from "./threads.ts";

const environmentIdsAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom)].flatMap(([id, config]) =>
    config.environment.capabilities.orchestrators === true ? [id] : [],
  ),
);

const orchestrators = createOrchestratorEnvironmentAtoms(connectionAtomRuntime, {
  environmentIdsAtom,
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
});

export function useOrchestratorOwnedThreadTitle(ref: ScopedThreadRef) {
  return useAtomValue(orchestrators.arrangementAtom, ({ ownedThreadTitleByKey }) =>
    ownedThreadTitleByKey.get(threadKey(ref)),
  );
}
