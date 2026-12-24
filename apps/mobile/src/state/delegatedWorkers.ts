import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  delegatedWorkerAttentionByParent,
  sameDelegatedWorkerAttention,
  type DelegatedWorkerAttention,
} from "@t3tools/client-runtime/state/delegated-worker-attention";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells } from "./threads";

const NO_WORKERS: ReadonlyArray<DelegatedWorkerAttention> = [];

// Keeps the previous list while the workers and their causes are unchanged, so a shell tick
// elsewhere does not re-render the parent's chat.
const workerAttentionAtomFamily = Atom.family((parentKey: string) => {
  let previous = NO_WORKERS;
  return Atom.make((get) => {
    const next =
      delegatedWorkerAttentionByParent(get(environmentThreadShells.quietThreadShellsAtom)).get(
        parentKey,
      ) ?? NO_WORKERS;
    if (sameDelegatedWorkerAttention(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`mobile-delegated-worker-attention:${parentKey}`));
});

const EMPTY_ATOM = Atom.make(NO_WORKERS).pipe(
  Atom.withLabel("mobile-delegated-worker-attention:none"),
);

/** Delegated workers under `parent` that the server's health check flagged, longest stuck first. */
export function useDelegatedWorkerAttention(
  parent: ScopedThreadRef | null,
): ReadonlyArray<DelegatedWorkerAttention> {
  return useAtomValue(
    parent === null ? EMPTY_ATOM : workerAttentionAtomFamily(scopedThreadKey(parent)),
  );
}
