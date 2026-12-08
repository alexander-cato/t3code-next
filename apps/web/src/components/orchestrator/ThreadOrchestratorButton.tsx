import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useOpenOrchestrator } from "../../hooks/useOpenOrchestrator";
import { useOrchestratorEnvironmentIds, useThreadOrchestrator } from "../../state/orchestrators";
import { Button } from "../ui/button";

/** In a chat's header, the way to the orchestrator it works for, or else to its project's. */
export function ThreadOrchestratorButton({
  threadRef,
  projectRef,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
}) {
  const gt = useGT();
  const owner = useThreadOrchestrator(threadRef);
  const supported = useOrchestratorEnvironmentIds().includes(threadRef.environmentId);
  const openOrchestrator = useOpenOrchestrator();
  if (!supported) return null;
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      aria-label={gt("Open orchestrator")}
      onClick={() => void openOrchestrator(owner ?? projectRef)}
    >
      <NetworkIcon aria-hidden />
      <span className="max-sm:hidden">
        <T>Orchestrator</T>
      </span>
    </Button>
  );
}
