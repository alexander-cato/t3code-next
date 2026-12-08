import { createHubEnvironmentAtoms } from "@t3tools/client-runtime/state/hubs";
import { isOrchestratorThreadId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentServerConfig } from "./entities";
import { useEnvironmentQuery } from "./query";

export const hubEnvironment = createHubEnvironmentAtoms(connectionAtomRuntime);

export function useHubsSupported(environmentId: EnvironmentId | null): boolean {
  return (
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.projectOrchestrators ===
    true
  );
}

/** An orchestrator chat's tasks and settings; no data for any other chat. */
export function useThreadHub(environmentId: EnvironmentId | null, threadId: ThreadId | null) {
  const supported = useHubsSupported(environmentId);
  return useEnvironmentQuery(
    supported && environmentId !== null && threadId !== null && isOrchestratorThreadId(threadId)
      ? hubEnvironment.snapshot({ environmentId, input: { coordinatorThreadId: threadId } })
      : null,
  );
}
