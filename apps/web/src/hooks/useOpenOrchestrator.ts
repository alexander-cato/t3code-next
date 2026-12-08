import type { ScopedProjectRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";

import { ensureOrchestrator } from "../orchestratorActions";
import { buildThreadRouteParams } from "../threadRoutes";

/** Opens a project's orchestrator chat, creating it the first time. */
export function useOpenOrchestrator() {
  const router = useRouter();
  return async (projectRef: ScopedProjectRef) => {
    const threadRef = await ensureOrchestrator(projectRef);
    if (threadRef === null) return;
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
}
