import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  orchestratorHubChats,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, plural, part } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useOpenOrchestrator } from "../../hooks/useOpenOrchestrator";
import {
  useOrchestratorEnvironmentIds,
  useProjectStandings,
  useThreadOrchestrator,
} from "../../state/orchestrators";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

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

  if (owner === null) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`Open orchestrator`}
            onClick={() => void openOrchestrator(projectRef)}
          />
        }
        label={
          <>
            <T>Open project orchestrator</T>
          </>
        }
      >
        <NetworkIcon aria-hidden />
        <span className="max-w-32 truncate max-sm:hidden @max-[36rem]/chat-header:hidden">
          <T>Orchestrator</T>
        </span>
      </SharedTooltipTrigger>
    );
  }

  return <ManagedOrchestratorPill owner={owner} onOpen={() => void openOrchestrator(owner)} />;
}

function ManagedOrchestratorPill({
  owner,
  onOpen,
}: {
  readonly owner: NonNullable<ReturnType<typeof useThreadOrchestrator>>;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const standing = useProjectStandings().get(
    projectStandingKey({ environmentId: owner.environmentId, projectId: owner.projectId }),
  );
  const host = useQuietThreadShell({
    environmentId: owner.environmentId,
    threadId: owner.threadId,
  });
  const canWrite = useEnvironmentScope(owner.environmentId, AuthSourceControlWriteScope);
  const needsYouCount = orchestratorHubChats(standing, host, canWrite)["needs-you"].length;
  const orchestratorName = owner.title.trim() || gt`Orchestrator`;
  const ariaLabel =
    needsYouCount > 0
      ? gt`Return to ${{ orchestrator: orchestratorName }} (${plural({ count: needsYouCount }, { one: part`${{ count: needsYouCount }} needs you`, other: part`${{ count: needsYouCount }} need you` })})`
      : gt`Return to ${{ orchestrator: orchestratorName }}`;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="xs"
          variant={needsYouCount > 0 ? "warning-outline" : "outline"}
          aria-label={ariaLabel}
          onClick={onOpen}
        />
      }
      label={
        <div className="flex flex-col gap-0.5">
          <span>{gt`Managed by ${{ orchestrator: orchestratorName }}`}</span>
          <span className="text-muted-foreground">
            {needsYouCount > 0
              ? gt`${plural({ count: needsYouCount }, { one: part`${{ count: needsYouCount }} chat needs you`, other: part`${{ count: needsYouCount }} chats need you` })} · Click to return`
              : gt`Click to return to orchestrator`}
          </span>
        </div>
      }
    >
      <NetworkIcon aria-hidden />
      <span className="max-w-32 truncate max-sm:hidden @max-[36rem]/chat-header:hidden">
        {orchestratorName}
      </span>
      {needsYouCount > 0 ? (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
          <span>{needsYouCount}</span>
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}
