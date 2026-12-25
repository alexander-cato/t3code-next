import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";

import {
  openWork,
  useOrchestratorPanelStore,
} from "../components/orchestrator/orchestratorPanelStore";
import { ensureOrchestrator } from "../orchestratorActions";
import { useRightPanelStore } from "../rightPanelStore";
import { buildThreadRouteParams } from "../threadRoutes";

/** Opens an orchestrator chat, creating it the first time. */
export function useOpenOrchestrator() {
  const router = useRouter();
  return async (
    projectRef: ScopedProjectRef,
    scope: "project" | "global" = "project",
    view?: "work" | "history",
  ) => {
    const threadRef = await ensureOrchestrator(projectRef, scope);
    if (threadRef === null) return;
    if (view === "work") openWork(threadRef, "hub");
    else if (view) {
      useOrchestratorPanelStore.getState().setView(threadRef, view);
      useRightPanelStore.getState().open(threadRef, "hub");
    }
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
}
