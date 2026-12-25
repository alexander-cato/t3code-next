import { orchestratorEvidenceLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorTask } from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useThreadActions } from "../../hooks/useThreadActions";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { RelativeTime } from "./OrchestratorChats";

export function TaskEvidence({
  task,
  label,
}: {
  readonly task: OrchestratorTask;
  readonly label?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  if (task.evidence.length === 0) return null;
  return (
    <details className="text-muted-foreground text-xs">
      <summary className="cursor-pointer">
        {label ? `${label} · ` : null}
        {gt`Evidence`} · {task.evidence.length}
      </summary>
      <ol className="mt-1.5 grid gap-1.5 border-s border-border ps-2">
        {task.evidence.map(({ stage, detail, at, target }) => (
          <li key={`${stage}:${target ?? ""}:${at}`}>
            <div className="flex items-baseline justify-between gap-1">
              <span className="font-medium text-foreground">
                {orchestratorEvidenceLabel(stage, m)}
                {target ? ` · ${target}` : null}
              </span>
              <RelativeTime at={at} />
            </div>
            <p dir="auto" className="wrap-anywhere">
              {detail}
            </p>
          </li>
        ))}
      </ol>
    </details>
  );
}

export function useUnarchiveTask(environmentId: EnvironmentId, onNavigate?: () => void) {
  const gt = useGT();
  const m = useMessages();
  const connected = useEnvironmentShellStatus(environmentId) === "live";
  const { unarchiveThread } = useThreadActions();
  const canUnarchive =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && connected;
  const [restoring, setRestoring] = useState<ThreadId | null>(null);
  const unarchive = async (ref: ScopedThreadRef) => {
    if (!canUnarchive || restoring !== null) return;
    setRestoring(ref.threadId);
    const result = await unarchiveThread(ref, { navigate: true });
    setRestoring(null);
    if (result._tag === "Success") onNavigate?.();
    else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to unarchive thread`,
          description: formatEnvironmentQueryError(result.cause, m),
        }),
      );
    }
  };
  return { canUnarchive, restoring, unarchive };
}

export function UnarchiveTaskButton({
  action,
  title,
  threadRef,
}: {
  readonly action: ReturnType<typeof useUnarchiveTask>;
  readonly title: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  if (!action.canUnarchive) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={action.restoring !== null}
      aria-label={gt`Unarchive ${{ title }}`}
      onClick={() => void action.unarchive(threadRef)}
    >{gt`Unarchive`}</Button>
  );
}
