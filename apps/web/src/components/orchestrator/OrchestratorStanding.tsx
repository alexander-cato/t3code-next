import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ProjectStanding,
  isChatRunning,
  orchestratorHubChatCount,
  orchestratorHubChats,
  orchestratorNeedsYouCount,
  orchestratorNeedsYouRequestCount,
  orchestratorProjectActivityHostLabel,
  orchestratorProjectActivityLabel,
  orchestratorProjectActivityOverflowLabel,
  orchestratorProjectActivityPreview,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  AuthSourceControlWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  type OrchestratorBrief,
  type ScopedProjectRef,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  HourglassIcon,
  NetworkIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { cn } from "../../lib/utils";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import ChatMarkdown from "../ChatMarkdown";
import { preloadProjectPullRequestsPanel } from "../chat/rightPanelSurfacePreload";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { OPEN_CHAT_STATES, type OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { Button, type ButtonVariant } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  CHAT_STATE_LABELS,
  ChatStateCount,
  ChatStateDot,
  OrchestratorChatPopoverRow,
  RelativeTime,
} from "./OrchestratorChats";
import { OrchestratorActivity } from "./OrchestratorActivity";
import { OrchestratorListening } from "./OrchestratorListening";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";

const COLLAPSED_KEY = "t3code:orchestrator-summary-collapsed";

const STATUS_PILL_VARIANT: Record<OpenChatState, ButtonVariant> = {
  "needs-you": "warning-outline",
  failed: "destructive-outline",
  working: "ghost-muted",
  idle: "ghost-muted",
};

/** Where the project stands, above its orchestrator's messages. */
export function OrchestratorStanding({
  threadRef,
  projectRef,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
}) {
  const gt = useGT();
  const messages = useMessages();
  const standing = useProjectStandings().get(projectStandingKey(projectRef));
  const listed = useAtomValue(orchestratorEnvironment.isListedOrchestratorAtom(threadRef));
  const shellStatus = useEnvironmentShellStatus(threadRef.environmentId);
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const chats = orchestratorHubChats(
    standing,
    useQuietThreadShell(threadRef),
    canWriteSourceControl,
  );
  const activity =
    listed && shellStatus === "live"
      ? orchestratorProjectActivityLabel(chats.working, messages)
      : null;
  const preview =
    activity === null
      ? null
      : orchestratorProjectActivityPreview(chats.working, threadRef.threadId, 3);
  const hasPreview = preview !== null && preview.entries.length > 0;
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, false, Schema.Boolean);
  const brief = useBrief(projectRef, !collapsed);
  const isHubOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "hub",
  );
  const projectPullRequestsOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "project-pull-requests",
  );
  const totalOpenCount = OPEN_CHAT_STATES.reduce((sum, state) => sum + chats[state].length, 0);
  const toggleLabel = collapsed ? gt`Show summary` : gt`Hide summary`;
  const hubLabel = isHubOpen ? gt`Close orchestrator hub` : gt`Open orchestrator hub`;

  return (
    <section
      aria-label={gt`Where things stand`}
      className="chat-composer-lane shrink-0 border-border/60 border-b bg-workspace"
    >
      <div className="@container mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="flex min-h-9 flex-wrap items-center gap-1 py-1.5">
          <span role="status" className="sr-only">
            {activity}
          </span>
          {standing || totalOpenCount > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <ChatCounts
                threadRef={threadRef}
                chats={chats}
                activity={hasPreview ? null : activity}
              />
              {hasPreview && preview.host !== undefined ? (
                <ChatCount
                  threadRef={threadRef}
                  chats={[preview.host]}
                  state="working"
                  activity={orchestratorProjectActivityHostLabel(preview.host, messages)}
                />
              ) : null}
              {preview !== null && preview.remaining > 0 ? (
                <Button size="xs" variant="ghost-muted" onClick={() => openAllChats(threadRef)}>
                  {orchestratorProjectActivityOverflowLabel(preview.remaining, messages)}
                </Button>
              ) : null}
            </div>
          ) : null}
          <div className="ms-auto flex items-center gap-1">
            <OrchestratorListening threadRef={threadRef} />
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={projectPullRequestsOpen ? "secondary" : "ghost-muted"}
                  aria-pressed={projectPullRequestsOpen}
                  aria-label={gt`Project pull requests`}
                  onPointerEnter={preloadProjectPullRequestsPanel}
                  onFocus={preloadProjectPullRequestsPanel}
                  onClick={() =>
                    useRightPanelStore.getState().toggle(threadRef, "project-pull-requests")
                  }
                />
              }
              label={gt`Project pull requests`}
            >
              <PullRequestGlyph.pullRequest aria-hidden />
              <span>
                <T>Pull requests</T>
              </span>
            </SharedTooltipTrigger>
            {collapsed || brief === null ? null : (
              <span className="px-1 text-muted-foreground text-xs">
                {brief.status === "updating" ? (
                  <T>Updating…</T>
                ) : brief.updatedAt ? (
                  <RelativeTime at={brief.updatedAt} updated />
                ) : null}
              </span>
            )}
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant={isHubOpen ? "secondary" : "ghost-muted"}
                  aria-pressed={isHubOpen}
                  aria-label={hubLabel}
                  onClick={() => useRightPanelStore.getState().toggle(threadRef, "hub")}
                />
              }
              label={hubLabel}
            >
              <NetworkIcon aria-hidden />
              <span>
                {gt({
                  context: "button toggling the orchestrator agents and shared context panel",
                })`Hub`}
              </span>
              {totalOpenCount > 0 ? (
                <span className="text-muted-foreground tabular-nums">{totalOpenCount}</span>
              ) : null}
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-expanded={!collapsed}
                  aria-label={toggleLabel}
                  onClick={() => setCollapsed(!collapsed)}
                />
              }
              label={toggleLabel}
            >
              <ChevronUpIcon
                aria-hidden
                className={cn("transition-transform duration-150", collapsed && "rotate-180")}
              />
            </SharedTooltipTrigger>
          </div>
        </div>
        {hasPreview ? <OrchestratorActivity hostRef={threadRef} entries={preview.entries} /> : null}
        {collapsed ? null : (
          <BriefText threadRef={threadRef} brief={brief} hasChats={totalOpenCount > 0} />
        )}
      </div>
    </section>
  );
}

function openAllChats(threadRef: ScopedThreadRef) {
  useOrchestratorPanelStore.getState().showAllChats(threadRef);
  useRightPanelStore.getState().open(threadRef, "hub");
}

/** Watching has a model write it, so only while the user can see it. Null until the first answer. */
function useBrief(projectRef: ScopedProjectRef, shown: boolean): OrchestratorBrief | null {
  const { environmentId, projectId } = projectRef;
  const permitted = useEnvironmentScope(
    environmentId,
    CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.orchestratorsBrief],
  );
  const visible = useSyncExternalStore(
    subscribeDocumentActivity,
    () => getDocumentActivity().visible,
  );
  const { data } = useEnvironmentQuery(
    permitted && visible && shown
      ? orchestratorEnvironment.brief({ environmentId, input: { projectId } })
      : null,
  );
  // Keeps the old text up while the window comes back and the subscription restarts.
  const key = projectStandingKey(projectRef);
  const [last, setLast] = useState({ key, brief: data });
  if (last.key !== key || (data !== null && data !== last.brief)) setLast({ key, brief: data });
  return data ?? (last.key === key ? last.brief : null);
}

function BriefText({
  threadRef,
  brief,
  hasChats,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly brief: OrchestratorBrief | null;
  readonly hasChats: boolean;
}) {
  if (brief === null) return null;
  if (!hasChats && !brief.text) {
    return (
      <p className="pb-2.5 text-muted-foreground text-sm">
        <T>No chats yet. Tell the orchestrator what you want done.</T>
      </p>
    );
  }
  if (!brief.text) {
    return (
      <p className="pb-2.5 text-muted-foreground text-sm">
        {brief.status === "failed" ? (
          <T>Couldn't write a summary. It tries again in a few minutes.</T>
        ) : (
          <T>Reading the project's chats…</T>
        )}
      </p>
    );
  }
  return (
    <div className="mb-2.5 max-h-[min(10rem,24dvh)] overflow-y-auto text-sm">
      <ChatMarkdown
        text={brief.text}
        cwd={undefined}
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
      />
    </div>
  );
}

function ChatCounts({
  threadRef,
  chats,
  activity,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly chats: ProjectStanding["chats"];
  readonly activity: string | null;
}) {
  if (OPEN_CHAT_STATES.every((state) => chats[state].length === 0)) {
    return (
      <span className="px-1 text-muted-foreground text-xs">
        <T>No open chats</T>
      </span>
    );
  }
  return OPEN_CHAT_STATES.filter((state) =>
    state === "working" ? activity !== null : chats[state].length > 0,
  ).map((state) => (
    <ChatCount
      key={state}
      threadRef={threadRef}
      chats={chats[state]}
      state={state}
      activity={state === "working" ? activity : null}
    />
  ));
}

function ChatCount({
  threadRef,
  chats,
  state,
  activity,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly chats: ProjectStanding["chats"][OpenChatState];
  readonly state: OpenChatState;
  readonly activity: string | null;
}) {
  const messages = useMessages();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { ownedThreadTitleByKey } = useOrchestratorArrangement();
  const needsYou = state === "needs-you";
  const showAll = () => {
    setOpen(false);
    openAllChats(threadRef);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size={state === "working" ? "sm-multiline" : "xs"}
            variant={STATUS_PILL_VARIANT[state]}
            className="max-w-full"
          />
        }
      >
        {needsYou ? (
          <CircleAlertIcon aria-hidden />
        ) : state === "working" ? (
          // Only a chat whose turn runs is at work; the rest wait on CI, a review or a merge.
          chats.some(isChatRunning) ? (
            <ActivityIcon aria-hidden />
          ) : (
            <HourglassIcon aria-hidden />
          )
        ) : (
          <ChatStateDot state={state} />
        )}
        {state === "working" ? (
          <span className="min-w-0 wrap-anywhere tabular-nums">{activity}</span>
        ) : state === "idle" ? (
          <span className="tabular-nums">
            {orchestratorHubChatCount(state, chats.length, messages)}
          </span>
        ) : needsYou ? (
          <span className="tabular-nums">
            {orchestratorNeedsYouCount(
              orchestratorNeedsYouRequestCount(chats),
              messages,
              chats.length,
            )}
          </span>
        ) : (
          <ChatStateCount state={state} count={chats.length} />
        )}
        {needsYou && <ChevronDownIcon aria-hidden />}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        width="md"
        padding="compact"
        aria-label={needsYou ? messages(CHAT_STATE_LABELS[state]) : undefined}
      >
        {needsYou ? null : (
          <div className="flex items-center justify-between gap-2 pb-1.5">
            <span className="flex items-center gap-1.5 font-medium text-xs text-muted-foreground">
              <ChatStateDot state={state} chat={chats.find(isChatRunning) ?? chats[0]} />
              <span>
                {state === "working"
                  ? gt`In progress`
                  : state === "idle"
                    ? gt`Other open chats`
                    : messages(CHAT_STATE_LABELS[state])}
              </span>
              <span className="tabular-nums">{chats.length}</span>
            </span>
            <Button size="xs" variant="ghost" onClick={showAll}>
              <T>All chats</T>
            </Button>
          </div>
        )}
        <ul className={cn("-mx-1 space-y-0.5 overflow-y-auto", needsYou ? "max-h-96" : "max-h-72")}>
          {chats.map((chat) => {
            const key = threadKey(scopeThreadRef(threadRef.environmentId, chat.id));
            return (
              <li key={chat.id}>
                <OrchestratorChatPopoverRow
                  hostRef={threadRef}
                  chat={chat}
                  state={state}
                  ownerTitle={ownedThreadTitleByKey.get(key) ?? null}
                  onOpen={() => setOpen(false)}
                />
              </li>
            );
          })}
        </ul>
        {needsYou && (
          <div className="flex justify-end pt-1.5">
            <Button size="xs" variant="ghost" onClick={showAll}>
              <T>All chats</T>
            </Button>
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
}
