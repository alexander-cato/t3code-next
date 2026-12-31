import { createVirtualMachineEnvironmentAtoms } from "@t3tools/client-runtime/state/virtual-machines";
import {
  isLumeRefusedError,
  LUME_REFUSED_MESSAGE,
} from "@t3tools/client-runtime/state/virtual-machines-copy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";

import type { MessageResolver } from "../i18n/messages";
import { useServerConfigs } from "./entities";
import { formatEnvironmentQueryError } from "./query";
import { connectionAtomRuntime } from "../connection/runtime";

export const virtualMachineEnvironment =
  createVirtualMachineEnvironmentAtoms(connectionAtomRuntime);

export function formatVirtualMachineError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver,
): string {
  return isLumeRefusedError(Cause.squash(cause))
    ? resolve(LUME_REFUSED_MESSAGE)
    : formatEnvironmentQueryError(cause, resolve);
}

export function useVirtualMachinesSupported(environmentId: EnvironmentId | null): boolean {
  const configs = useServerConfigs();
  return (
    environmentId !== null &&
    configs.get(environmentId)?.environment.capabilities.virtualMachines === true
  );
}
