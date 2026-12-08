import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorSubscriptions,
  type OrchestratorSubscription,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { CalendarClockIcon, RadioIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useOrchestratorShells } from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

/** The schedules, webhooks and pull requests that wake an orchestrator; hidden without any. */
export function OrchestratorListening({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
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
  if (shells === null || subscriptions.length === 0) return null;
  return (
    <Popover>
      <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
        <RadioIcon aria-hidden />
        <span className="@max-lg:sr-only">
          {gt("Listening", { $context: "what wakes an orchestrator without the user" })}
        </span>
        <span className="tabular-nums">{subscriptions.length}</span>
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact">
        <p className="font-medium text-sm">
          <T>Wakes this orchestrator</T>
        </p>
        <ul className="mt-2 grid max-h-72 gap-2 overflow-y-auto">
          {subscriptions.map((subscription) => (
            <SubscriptionRow
              key={subscription.key}
              threadRef={threadRef}
              subscription={subscription}
              timeZone={schedules?.timeZone}
              watcherTitle={
                subscription.kind === "pull-request" && subscription.threadId !== threadRef.threadId
                  ? (shells.find((shell) => shell.id === subscription.threadId)?.title ?? null)
                  : null
              }
            />
          ))}
        </ul>
      </PopoverPopup>
    </Popover>
  );
}

function SubscriptionRow({
  threadRef: { environmentId },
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
    : (subscription.pullRequest.snapshot?.title ??
      `${subscription.pullRequest.repository}#${subscription.pullRequest.number}`);
  const remove = async () => {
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
    <li className="flex items-start gap-2 text-sm">
      {isTask ? (
        <CalendarClockIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      ) : (
        <PullRequestGlyph.pullRequest
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
      )}
      <span className="grid min-w-0 flex-1">
        <span dir="auto" className="truncate">
          {title}
        </span>
        <span className="text-muted-foreground text-xs">
          {subscription.kind === "task"
            ? scheduleLabel(
                subscription.task.schedule,
                timestampFormat,
                timeZone,
                subscription.task.nextRunAt,
                messages,
              )
            : watcherTitle
              ? gt("Changes to #{number}, watched by {agent}", {
                  number: String(subscription.pullRequest.number),
                  agent: watcherTitle,
                })
              : gt("Changes to pull request #{number}", {
                  number: String(subscription.pullRequest.number),
                })}
        </span>
      </span>
      {(isTask ? canDelete : canWatch) ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={removing}
          aria-label={gt("Stop listening to {title}", { title })}
          onClick={() => void remove()}
        >
          {gt("Remove", { $context: "stop something from waking the orchestrator" })}
        </Button>
      ) : null}
    </li>
  );
}
