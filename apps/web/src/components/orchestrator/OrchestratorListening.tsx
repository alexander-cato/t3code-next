import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorSubscriptions,
  type OrchestratorSubscription,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { CalendarClockIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useOrchestratorShells } from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { BackgroundWorkPullRequestLink } from "../chat/BackgroundWorkPullRequest";
import { restoreComposerActivityFocusOnRemoval } from "../chat/ComposerActivity";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";

export function useOrchestratorListening(threadRef: ScopedThreadRef) {
  const shells = useOrchestratorShells(threadRef);
  const schedules = useEnvironmentQuery(
    shells === null
      ? null
      : serverEnvironment.scheduledTasksLive({ environmentId: threadRef.environmentId, input: {} }),
  ).data;
  const subscriptions = orchestratorSubscriptions({
    orchestratorThreadId: threadRef.threadId,
    tasks: schedules?.tasks ?? [],
    threads: shells ?? [],
  });
  return { shells, subscriptions, timeZone: schedules?.timeZone };
}

export function OrchestratorSubscriptionList({
  threadRef,
  listening: { shells, subscriptions, timeZone },
}: {
  readonly threadRef: ScopedThreadRef;
  readonly listening: ReturnType<typeof useOrchestratorListening>;
}) {
  return (
    <ul className="mt-1 grid max-h-32 gap-1.5 overflow-y-auto border-border/50 border-t px-1 pt-1.5">
      {subscriptions.map((subscription) => (
        <SubscriptionRow
          key={subscription.key}
          threadRef={threadRef}
          subscription={subscription}
          timeZone={timeZone}
          watcherTitle={
            subscription.kind === "pull-request" && subscription.threadId !== threadRef.threadId
              ? (shells?.find((shell) => shell.id === subscription.threadId)?.title ?? null)
              : null
          }
        />
      ))}
    </ul>
  );
}

function SubscriptionRow({
  threadRef,
  subscription,
  timeZone,
  watcherTitle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly subscription: OrchestratorSubscription;
  readonly timeZone: string | undefined;
  /** The agent that watches the pull request, when it is not the orchestrator. */
  readonly watcherTitle: string | null;
}) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isTask = subscription.kind === "task";
  const canDelete = useAtomValue(
    serverEnvironment.deleteScheduledTask.permissionAtom(environmentId),
  );
  const canWatch = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, { reportFailure: true });
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const [removing, setRemoving] = useState(false);
  const title = isTask
    ? subscription.task.title
    : (subscription.pullRequest.snapshot?.title ?? subscription.pullRequest.repository);
  const remove = async () => {
    if (removing) return;
    setRemoving(true);
    if (subscription.kind === "task") {
      await deleteTask({ environmentId, input: { id: subscription.task.id } });
    } else {
      const { host, repository, number } = subscription.pullRequest;
      await watch({
        environmentId,
        input: { threadId: subscription.threadId, host, repository, number, watching: false },
      });
    }
    setRemoving(false);
  };
  return (
    <li ref={restoreComposerActivityFocusOnRemoval} className="flex items-start gap-2 text-xs">
      {isTask ? (
        <CalendarClockIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      ) : (
        <PullRequestGlyph.pullRequest
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
      )}
      <span className="grid min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5">
          {subscription.kind === "pull-request" ? (
            <span className="shrink-0">
              <BackgroundWorkPullRequestLink
                threadRef={threadRef}
                pullRequest={{
                  url: subscription.pullRequest.url,
                  number: subscription.pullRequest.number,
                  label: `#${subscription.pullRequest.number}`,
                }}
              />
            </span>
          ) : null}
          <span dir="auto" className="min-w-0 truncate">
            {title}
          </span>
        </span>
        {subscription.kind === "task" || watcherTitle !== null ? (
          <span dir="auto" className="truncate text-muted-foreground">
            {subscription.kind === "task"
              ? scheduleLabel(
                  subscription.task.schedule,
                  timestampFormat,
                  timeZone,
                  subscription.task.nextRunAt,
                  messages,
                )
              : watcherTitle}
          </span>
        ) : null}
      </span>
      {(isTask ? canDelete : canWatch) ? (
        <Button
          ref={restoreComposerActivityFocusOnRemoval}
          size="xs"
          variant="ghost"
          aria-disabled={removing}
          aria-label={gt`Stop listening to ${{ title }}`}
          onClick={() => void remove()}
        >
          {gt({ context: "stop something from waking the orchestrator" })`Remove`}
        </Button>
      ) : null}
    </li>
  );
}
