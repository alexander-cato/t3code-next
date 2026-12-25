import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

/** Whether an environment lists VMs. While read, it asks for the inventory once per permitted session. */
export function createVirtualMachineDiscovery<A, E>(options: {
  readonly supported: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly sessionGeneration: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly list: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Record<string, never> },
    A,
    E
  > & { readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean> };
}) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(options.supported(environmentId))) return false;
      const generation = get(options.sessionGeneration(environmentId));
      const allowed = get(options.list.permissionAtom(environmentId));
      // Only the subscription publishes inventory; a retired session's list reply cannot replace it.
      if (generation !== 0 && allowed)
        void runAtomCommand(get.registry, options.list, { environmentId, input: {} });
      return true;
    }).pipe(Atom.withLabel(`mobile-vm-discovery:${environmentId}`)),
  );
}
