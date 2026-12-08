import { useAtomValue } from "@effect/atom-react";
import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { Atom } from "effect/reactivity";

import { isNestedInOrchestrators } from "../features/orchestrators/orchestratorSectionItems";
import { appAtomRegistry } from "./atom-registry";
import { orchestratorEnvironment } from "./orchestrators";
import { environmentServerConfigsAtom } from "./server";
import { steadyNavigationThreadShellsAtom } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

export const threadArrangementOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

export const threadDropBusyAtom = Atom.make(false).pipe(Atom.keepAlive);

// The reordered sections leave out threads listed under Orchestrators.
const arrangedThreadShellsAtom = Atom.make((get) => {
  const { nestedThreadKeys } = get(orchestratorEnvironment.arrangementAtom);
  return get(steadyNavigationThreadShellsAtom).filter(
    (thread) => !isNestedInOrchestrators(thread, nestedThreadKeys),
  );
});

export const { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder } =
  createPendingThreadOrderHold({
    registry: appAtomRegistry,
    threadsAtom: arrangedThreadShellsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    queuedThreadKeysAtom,
    label: "mobile:pending-thread-order",
  });

export function usePendingThreadOrder() {
  return useAtomValue(pendingThreadOrderAtom);
}
