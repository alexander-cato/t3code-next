import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";

import { useRightPanelStore } from "../rightPanelStore";
import { hubEnvironment } from "../state/hubs";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

/** Opens a project's orchestrator chat with its workers beside it. */
export function useOpenOrchestrator() {
  const router = useRouter();
  const open = useAtomCommand(hubEnvironment.open, { label: "open orchestrator" });
  return async ({ environmentId, projectId }: ScopedProjectRef) => {
    const result = await open({ environmentId, input: { projectId } });
    if (result._tag === "Failure") return;
    const threadRef = scopeThreadRef(environmentId, result.value.threadId);
    useRightPanelStore.getState().open(threadRef, "hub");
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
}
