import { useAtomValue } from "@effect/atom-react";
import {
  isChatRunning,
  orchestratorChatStatus,
  orchestratorHubChatCount,
  orchestratorHubChats,
  orchestratorHubHost,
  orchestratorProjectActivityHostLabel,
  orchestratorProjectActivityLabel,
  orchestratorProjectActivityPreview,
  orchestratorWorkGroups,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { isGlobalOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { HourglassIcon, NetworkIcon, RadioIcon } from "lucide-react";

import { useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorWork,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { ComposerActivity, type ComposerActivityItem } from "../chat/ComposerActivity";
import { useComposerPullRequests } from "../chat/ComposerPullRequests";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { OrchestratorSubscriptionList, useOrchestratorListening } from "./OrchestratorListening";
import { openWork } from "./orchestratorPanelStore";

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
  const read = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope);
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const listening = useOrchestratorListening(threadRef);
  const global = isGlobalOrchestratorThreadId(threadRef.threadId);
  const chats = orchestratorHubChats(global ? undefined : standing, host, canWriteSourceControl);
  const groups = orchestratorWorkGroups(useOrchestratorWork(threadRef).items);
  const working = global
    ? [
        ...new Set([
          ...chats.working,
          ...[...groups.working, ...groups.waiting].map(({ chat }) => chat),
        ]),
      ]
    : chats.working;
  const preview =
    listed && shellStatus === "live"
      ? orchestratorProjectActivityPreview(working, threadRef.threadId, working.length)
      : null;
  const hostStatus = preview?.host ? orchestratorChatStatus(preview.host) : null;
  const hostLabel = preview?.host
    ? orchestratorProjectActivityHostLabel(preview.host, messages)
    : undefined;
  // Agents run in their own chats, so their list says what the orchestrator itself is doing.
  const ownHost = orchestratorHubHost(host);
  const ownLabel =
    ownHost?.latestRun == null
      ? undefined
      : orchestratorProjectActivityHostLabel(ownHost, messages);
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
  if (!read) return null;
  const entries: ComposerActivityItem[] = [];
  if (preview && (preview.entries.length > 0 || hostStatus?.phase === "agent-wait")) {
    const count = preview.entries.length;
    entries.push({
      id: "agents",
      label: gt({ context: "current orchestrator tasks" })`Work`,
      count: count > 0 ? count : undefined,
      icon: working.some(isChatRunning) ? <NetworkIcon /> : <HourglassIcon />,
      title: count > 0 ? orchestratorHubChatCount("working", count, messages) : hostLabel,
      summary: count > 0 && !hostHasPullRequestGate ? ownLabel : undefined,
      onOpen: () => openWork(threadRef, "hub"),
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
      compact
      items={entries}
      goal={goal}
      // Every project's progress would talk over the conversation; the global Hub holds it.
      announcement={preview && !global ? orchestratorProjectActivityLabel(working, messages) : null}
    />
  );
}
