import { useAtomValue } from "@effect/atom-react";
import {
  isChatRunning,
  orchestratorChatStatus,
  orchestratorHubChatCount,
  orchestratorHubChats,
  orchestratorHubHost,
  orchestratorProjectActivityHostLabel,
  orchestratorProjectActivityLabel,
  orchestratorProjectActivityOverflowLabel,
  orchestratorProjectActivityPreview,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  AuthSourceControlWriteScope,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { HourglassIcon, NetworkIcon, RadioIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { orchestratorEnvironment, useProjectStandings } from "../../state/orchestrators";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import {
  ComposerActivity,
  restoreComposerActivityFocusOnRemoval,
  type ComposerActivityItem,
} from "../chat/ComposerActivity";
import { useComposerPullRequests } from "../chat/ComposerPullRequests";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { InlineButton } from "../ui/button";
import { OrchestratorActivity } from "./OrchestratorActivity";
import { OrchestratorSubscriptionList, useOrchestratorListening } from "./OrchestratorListening";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";

export function OrchestratorComposerActivity({
  threadRef,
  projectRef,
  goal,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
  readonly goal: ThreadNowItem | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const standing = useProjectStandings().get(projectStandingKey(projectRef));
  const host = useQuietThreadShell(threadRef);
  const listed = useAtomValue(orchestratorEnvironment.isListedOrchestratorAtom(threadRef));
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const listening = useOrchestratorListening(threadRef);
  const chats = orchestratorHubChats(standing, host, canWriteSourceControl);
  const preview =
    listed && shellStatus === "live"
      ? orchestratorProjectActivityPreview(chats.working, threadRef.threadId, 3)
      : null;
  const hostStatus = preview?.host ? orchestratorChatStatus(preview.host) : null;
  const hostLabel = preview?.host
    ? orchestratorProjectActivityHostLabel(preview.host, messages)
    : undefined;
  const hostHasPullRequestGate = hostStatus !== null && "pr" in hostStatus;
  const linked = [
    ...(orchestratorHubHost(host)?.pullRequests ?? []),
    ...Object.values(chats).flatMap((rows) =>
      rows.flatMap((chat) => (chat.id === threadRef.threadId ? [] : (chat.pullRequests ?? []))),
    ),
  ];
  const prs = useComposerPullRequests(
    threadRef,
    linked,
    hostHasPullRequestGate ? hostLabel : undefined,
  );
  const entries: ComposerActivityItem[] = [];
  if (preview && (preview.entries.length > 0 || hostStatus?.phase === "agent-wait")) {
    const count = preview.entries.length + preview.remaining;
    entries.push({
      id: "agents",
      label: gt`Agents`,
      count: count > 0 ? count : undefined,
      icon: chats.working.some(isChatRunning) ? <NetworkIcon /> : <HourglassIcon />,
      title: count > 0 ? orchestratorHubChatCount("working", count, messages) : hostLabel,
      summary: count > 0 && !hostHasPullRequestGate ? hostLabel : undefined,
      actions:
        preview.remaining > 0 ? (
          <InlineButton
            ref={restoreComposerActivityFocusOnRemoval}
            onClick={() => {
              useOrchestratorPanelStore.getState().showAllChats(threadRef);
              useRightPanelStore.getState().open(threadRef, "hub");
            }}
          >
            {orchestratorProjectActivityOverflowLabel(preview.remaining, messages)}
          </InlineButton>
        ) : null,
      details:
        count > 0 ? <OrchestratorActivity hostRef={threadRef} entries={preview.entries} /> : null,
    });
  }
  if (prs) entries.push(prs);
  if (listening.subscriptions.length > 0) {
    entries.push({
      id: "triggers",
      label: gt({ context: "events that wake an orchestrator" })`Triggers`,
      count: listening.subscriptions.length,
      icon: <RadioIcon />,
      title: <T>Wakes this orchestrator</T>,
      details: <OrchestratorSubscriptionList threadRef={threadRef} listening={listening} />,
    });
  }
  return (
    <ComposerActivity
      items={entries}
      goal={goal}
      announcement={preview ? orchestratorProjectActivityLabel(chats.working, messages) : null}
    />
  );
}
