import { useAtomValue } from "@effect/atom-react";
import { environmentSessionGenerationAtom } from "@t3tools/client-runtime/state/runtime";
import { createVirtualMachineEnvironmentAtoms } from "@t3tools/client-runtime/state/virtual-machines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { createVirtualMachineDiscovery } from "./virtualMachineDiscovery";

export const virtualMachineEnvironment =
  createVirtualMachineEnvironmentAtoms(connectionAtomRuntime);

const noVirtualMachines = Atom.make(false);
const virtualMachinesSupported = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .virtualMachines === true,
  ).pipe(Atom.withLabel(`mobile-vm-supported:${environmentId}`)),
);
const discover = createVirtualMachineDiscovery({
  supported: virtualMachinesSupported,
  sessionGeneration: (environmentId) =>
    environmentSessionGenerationAtom(connectionAtomRuntime, environmentId),
  list: virtualMachineEnvironment.list,
});

/** VM state for environments whose server lists VMs as devices; null elsewhere. */
export function useVirtualMachineState(environmentId: EnvironmentId | null) {
  const supported = useAtomValue(
    environmentId === null ? noVirtualMachines : discover(environmentId),
  );
  return useEnvironmentQuery(
    supported && environmentId !== null
      ? virtualMachineEnvironment.state({ environmentId, input: {} })
      : null,
  );
}
