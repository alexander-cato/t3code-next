import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { turnDiffSections } from "@t3tools/client-runtime/state/thread-repositories";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { useState } from "react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { environmentUnreachableAtom } from "../../state/presentation";
import { useFilesystemReadAccess } from "../../state/filesystem";
import { useCheckpointDiff } from "../../state/queries";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { environmentThreadDetails, useEnvironmentThread } from "../../state/threads";
import ChatMarkdown from "../ChatMarkdown";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { firstPromptResult } from "./promptComparison";

function useRunStatusLabel(status: OrchestrationV2RunStatus | undefined) {
  const gt = useGT();
  switch (status) {
    case "completed":
    case "waiting":
      return gt`Completed`;
    case "failed":
      return gt`Failed`;
    case "cancelled":
    case "interrupted":
      return gt`Stopped`;
    case "rolled_back":
      return gt`Reverted`;
    case "running":
      return gt`Running`;
    case "queued":
      return gt`Queued`;
    default:
      return gt`Starting…`;
  }
}

function ResultChanges({
  threadRef,
  checkpoint,
  status,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly checkpoint: ThreadCheckpointSummary | undefined;
  readonly status: OrchestrationV2RunStatus | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { canReadFiles, isPending, error } = useFilesystemReadAccess(
    threadRef.environmentId,
    messages,
  );
  const turnCount =
    checkpoint?.status === "ready" || checkpoint?.repositories?.length
      ? checkpoint.checkpointTurnCount
      : null;
  const diff = useCheckpointDiff(
    {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      fromTurnCount: 0,
      toTurnCount: turnCount,
      ignoreWhitespace: false,
    },
    { enabled: canReadFiles && status !== "rolled_back" },
  );

  if (!canReadFiles) {
    return (
      <p>{isPending ? gt`Checking file access…` : (error ?? gt`You do not have file access.`)}</p>
    );
  }
  if (status === "rolled_back") return <p>{gt`This turn was reverted.`}</p>;
  if (diff.error) return <p>{gt`Could not load the diff.`}</p>;
  if (diff.data) {
    const sections = turnDiffSections(diff.data, gt`Worktree`);
    if (sections.length === 0) return <p>{gt`No file changes.`}</p>;
    return sections.map((section) => (
      <div key={section.key} className="min-w-0">
        {sections.length > 1 ? (
          <h3 className="mb-2 text-xs font-medium text-foreground">{section.name}</h3>
        ) : null}
        <pre className="max-h-[60vh] overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
          {section.diff}
        </pre>
      </div>
    ));
  }
  if (checkpoint && turnCount === null) return <p>{gt`Checkpoint diff unavailable.`}</p>;
  if (status === "failed" || status === "cancelled" || status === "interrupted") {
    return <p>{gt`This turn ended without a diff.`}</p>;
  }
  return <p>{gt`Waiting for the checkpoint diff…`}</p>;
}

function PromptResultColumn({
  threadRef,
  showChanges,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly showChanges: boolean;
}) {
  const gt = useGT();
  const state = useEnvironmentThread(threadRef.environmentId, threadRef.threadId);
  const unavailableEnvironment = useAtomValue(environmentUnreachableAtom(threadRef.environmentId));
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(threadRef.environmentId));
  const checkpoints = useAtomValue(environmentThreadDetails.checkpointSummariesAtom(threadRef));
  const projection = Option.getOrNull(state.data);
  const result = projection ? firstPromptResult(projection) : null;
  const run = result?.run;
  const selection = run?.modelSelection ?? projection?.thread.modelSelection;
  const provider = providers.find((candidate) => candidate.instanceId === selection?.instanceId);
  const modelName = provider?.models.find((model) => model.slug === selection?.model)?.name;
  const providerName = provider
    ? resolveProviderInstanceDisplayName(provider)
    : selection?.instanceId;
  const unavailable =
    unavailableEnvironment ||
    state.status === "deleted" ||
    (projection === null && Option.isSome(state.error));
  const statusLabel = useRunStatusLabel(run?.status);
  const checkpoint = checkpoints.find((entry) => entry.runId === run?.id);

  return (
    <article className="min-w-0 rounded-xl border border-border bg-card">
      <header className="flex items-start justify-between gap-2 border-b border-border p-4">
        <div className="min-w-0">
          <h2 className="break-all text-sm font-semibold">
            {modelName ?? selection?.model ?? gt`Worktree thread`}
          </h2>
          {providerName ? (
            <div className="break-all text-xs text-muted-foreground">{providerName}</div>
          ) : null}
          <div className="mt-2">
            <Badge variant="secondary">{unavailable ? gt`Unavailable` : statusLabel}</Badge>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          render={
            <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(threadRef)} />
          }
        >
          {gt`Open thread`}
          <ArrowUpRightIcon />
        </Button>
      </header>
      <div className="flex flex-col gap-3 p-4 text-sm text-muted-foreground">
        {unavailable ? (
          <p>{gt`This thread is unavailable.`}</p>
        ) : showChanges ? (
          <ResultChanges threadRef={threadRef} checkpoint={checkpoint} status={run?.status} />
        ) : run?.completedAt && run.status !== "rolled_back" && result?.replyText ? (
          <ChatMarkdown
            text={result.replyText}
            cwd={projection?.thread.worktreePath ?? undefined}
            threadRef={threadRef}
            environmentId={threadRef.environmentId}
            parseRawHtml={false}
          />
        ) : run?.completedAt ? (
          <p>{gt`No final reply available.`}</p>
        ) : (
          <p>{gt`Waiting for the final reply…`}</p>
        )}
      </div>
    </article>
  );
}

export function PromptComparisonPage({
  environmentId,
  threadIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadIds: ReadonlyArray<ThreadId>;
}) {
  const gt = useGT();
  const [view, setView] = useState("replies");

  return (
    <SidebarInset className="h-dvh min-w-0 overflow-auto">
      <WorkspacePageContainer width="expanded">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-xl font-semibold">{gt`Compare results`}</h1>
          {threadIds.length > 1 ? (
            <ToggleGroup
              aria-label={gt`Result view`}
              value={[view]}
              onValueChange={(values) => {
                if (values[0]) setView(values[0]);
              }}
            >
              <Toggle value="replies">{gt`Final replies`}</Toggle>
              <Toggle value="changes">{gt`File changes`}</Toggle>
            </ToggleGroup>
          ) : null}
        </header>
        {threadIds.length > 1 ? (
          <div className="grid auto-cols-[minmax(min(100%,19rem),1fr)] grid-flow-col items-start gap-4 overflow-x-auto pb-3">
            {threadIds.map((threadId) => (
              <PromptResultColumn
                key={threadId}
                threadRef={scopeThreadRef(environmentId, threadId)}
                showChanges={view === "changes"}
              />
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {gt`Send a prompt to two or more models to compare their results.`}
          </p>
        )}
      </WorkspacePageContainer>
    </SidebarInset>
  );
}
