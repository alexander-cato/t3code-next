import { createHubEnvironmentAtoms } from "@t3tools/client-runtime/state/hubs";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentServerConfig } from "./entities";
import { useEnvironmentQuery } from "./query";

export const hubEnvironment = createHubEnvironmentAtoms(connectionAtomRuntime);

export function useHubsSupported(environmentId: EnvironmentId | null): boolean {
  return useEnvironmentServerConfig(environmentId)?.environment.capabilities.hubs === true;
}

/** The thread's Hub where its server runs Hubs; `data.config` is null for a chat without one. */
export function useThreadHub(environmentId: EnvironmentId | null, threadId: ThreadId | null) {
  const supported = useHubsSupported(environmentId);
  return useEnvironmentQuery(
    supported && environmentId !== null && threadId !== null
      ? hubEnvironment.snapshot({ environmentId, input: { coordinatorThreadId: threadId } })
      : null,
  );
}
