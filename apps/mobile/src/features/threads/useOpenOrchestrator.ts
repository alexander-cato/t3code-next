import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isOrchestratorThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useProject } from "../../state/entities";
import { hubEnvironment, useHubsSupported } from "../../state/hubs";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

/** Opens the orchestrator of a chat's project; undefined in that chat and where there is none. */
export function useOpenOrchestrator(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "id"> | null,
): (() => Promise<void>) | undefined {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const open = useAtomCommand(hubEnvironment.open, { reportFailure: false });
  const environmentId = thread?.environmentId ?? null;
  const supported = useHubsSupported(environmentId);
  const permitted = useAtomValue(hubEnvironment.open.permissionAtom(environmentId));
  const project = useProject(
    thread && { environmentId: thread.environmentId, projectId: thread.projectId },
  );
  if (!thread || !supported || !permitted || !project || project.isScratch) return undefined;
  if (isOrchestratorThreadId(thread.id)) return undefined;
  return async () => {
    const opened = await open({
      environmentId: thread.environmentId,
      input: { projectId: thread.projectId },
    });
    if (opened._tag === "Failure") {
      if (isAtomCommandInterrupted(opened)) return;
      const error = squashAtomCommandFailure(opened);
      Dialog.alert(
        gt("Could not open the orchestrator"),
        error instanceof Error ? error.message : gt("An error occurred."),
      );
      return;
    }
    selectDetail({
      name: "Thread",
      params: { environmentId: thread.environmentId, threadId: opened.value.threadId },
    });
  };
}
