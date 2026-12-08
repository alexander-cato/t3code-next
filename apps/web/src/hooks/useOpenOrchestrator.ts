import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { useRightPanelStore } from "../rightPanelStore";
import { hubEnvironment } from "../state/hubs";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

/** Opens a project's orchestrator chat with its workers beside it. */
export function useOpenOrchestrator() {
  const gt = useGT();
  const router = useRouter();
  const open = useAtomCommand(hubEnvironment.open, {
    label: "open orchestrator",
    reportFailure: false,
  });
  return async ({ environmentId, projectId }: ScopedProjectRef) => {
    const result = await open({ environmentId, input: { projectId } });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt("Could not open the orchestrator"),
        description: error instanceof Error ? error.message : gt("An error occurred."),
      });
      return;
    }
    const threadRef = scopeThreadRef(environmentId, result.value.threadId);
    useRightPanelStore.getState().open(threadRef, "hub");
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
}
