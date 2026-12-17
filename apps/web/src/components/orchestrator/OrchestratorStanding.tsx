import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATOR_WORK_LABELS,
  type OrchestratorRequestChat,
  type ProjectStanding,
  orchestratorCatchUpLabel,
  orchestratorHubChatCount,
  orchestratorHubChats,
  orchestratorNeedsYouCount,
  orchestratorNeedsYouRequestCount,
  orchestratorWorkGroups,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  AuthSourceControlWriteScope,
  CLIENT_GUARDED_RPC_SCOPES,
  isGlobalOrchestratorThreadId,
  type OrchestratorBrief,
  type ScopedProjectRef,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, CircleAlertIcon, NetworkIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { cn } from "../../lib/utils";
import { selectActiveRightPanel, useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useOrchestratorWork,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import ChatMarkdown from "../ChatMarkdown";
import { preloadProjectPullRequestsPanel } from "../chat/rightPanelSurfacePreload";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { OPEN_CHAT_STATES, type OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  CHAT_STATE_LABELS,
  ChatStateCount,
  ChatStateDot,
  OrchestratorChatPopoverRow,
  RelativeTime,
} from "./OrchestratorChats";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";

type StandingChatState = Exclude<OpenChatState, "working">;

/** Where the project stands, above its orchestrator's messages. */
export function OrchestratorStanding({
  threadRef,
  projectRef,
  previousVisit,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
  readonly previousVisit?: string | null | undefined;
}) {
  const gt = useGT();
  const global = isGlobalOrchestratorThreadId(threadRef.threadId);
  const hasWork = useOrchestratorArrangement().globalByEnvironmentId.has(threadRef.environmentId);
  const standings = useProjectStandings();
  const standing = global ? undefined : standings.get(projectStandingKey(projectRef));
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const host = useQuietThreadShell(threadRef);
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const inlineDecisionIds = new Set(
    pending?.userInputs
      .filter((request) => request.decisionCard && request.questions.length)
      .map((request) => request.requestId),
  );
  const displayed = inlineDecisionIds.size;
  const remaining = Math.max(0, (host?.pendingDecisionCount ?? 0) - displayed);
  // Decisions above the composer have their own navigation. Keep other requests on the host reachable.
  const standingHost: OrchestratorRequestChat | null =
    host && displayed > 0
      ? {
          ...host,
          inlineDecisionIds,
          pendingDecisionCount: remaining,
          hasPendingUserInput:
            remaining > 0 ||
            (pending?.userInputs.length ?? 0) > displayed ||
            (host.source.pendingRuntimeRequest?.kind === "user_input" &&
              !host.source.pendingRuntimeRequest.orchestratorDecision),
        }
      : host;
  const chats = orchestratorHubChats(standing, standingHost, canWriteSourceControl);
  const [expanded, setExpanded] = useLocalStorage(
    `t3code:orchestrator-summary-expanded:${projectStandingKey(projectRef)}`,
    false,
    Schema.Boolean,
  );
  const brief = useBrief(projectRef, !global && expanded);
  const isHubOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "hub",
  );
  const projectPullRequestsOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "project-pull-requests",
  );
  const totalOpenCount = OPEN_CHAT_STATES.reduce((sum, state) => sum + chats[state].length, 0);
  const toggleLabel = expanded ? gt`Hide summary` : gt`Show summary`;
  const hubLabel = isHubOpen ? gt`Close orchestrator hub` : gt`Open orchestrator hub`;

  return (
    <section
      aria-label={gt`Where things stand`}
      className="chat-composer-lane shrink-0 bg-workspace"
    >
      <div className="@container mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="flex min-h-9 flex-wrap items-center gap-1 py-1">
          {hasWork ? (
            <WorkSummary
              threadRef={threadRef}
              hasDecision={displayed > 0}
              hostRequest={chats["needs-you"].find((chat) => chat.id === threadRef.threadId)}
            />
          ) : (
            OPEN_CHAT_STATES.map((state) =>
              state !== "working" && chats[state].length > 0 ? (
                <ChatCount
                  key={state}
                  threadRef={threadRef}
                  chats={chats[state]}
                  state={state}
                  hasDecision={displayed > 0}
                />
              ) : null,
            )
          )}
          <div className="ms-auto flex items-center gap-1">
            {global ? null : (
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
                <span className="hidden @lg:inline">
                  <T>Pull requests</T>
                </span>
              </SharedTooltipTrigger>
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
            </SharedTooltipTrigger>
            {global ? null : (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    aria-expanded={expanded}
                    aria-label={toggleLabel}
                    onClick={() => setExpanded(!expanded)}
                  />
                }
                label={toggleLabel}
              >
                <span className="hidden @md:inline">{gt`Summary`}</span>
                <ChevronUpIcon
                  aria-hidden
                  className={cn("transition-transform duration-150", !expanded && "rotate-180")}
                />
              </SharedTooltipTrigger>
            )}
          </div>
        </div>
        {global || !expanded ? null : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-x-2 pb-1 text-xs text-muted-foreground">
              {previousVisit ? (
                <CatchUp threadRef={threadRef} previousVisit={previousVisit} />
              ) : null}
              {brief === null ? null : (
                <span className="ms-auto">
                  {brief.status === "updating" ? (
                    <T>Updating…</T>
                  ) : brief.updatedAt ? (
                    <RelativeTime at={brief.updatedAt} updated />
                  ) : null}
                </span>
              )}
            </div>
            <BriefText threadRef={threadRef} brief={brief} hasChats={totalOpenCount > 0} />
          </>
        )}
      </div>
    </section>
  );
}

/** The work the orchestrator runs. Its own turn shows in the conversation. */
function WorkSummary({
  threadRef,
  hasDecision,
  hostRequest,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hasDecision: boolean;
  readonly hostRequest: OrchestratorRequestChat | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { items, queue } = useOrchestratorWork(threadRef);
  const { inbox, blocked, working, waiting, ready } = orchestratorWorkGroups(items);
  const requests = inbox.flatMap(({ chat }) =>
    hasDecision && chat.id === threadRef.threadId ? (hostRequest ? [hostRequest] : []) : [chat],
  );
  const open = (view: "work" | "history") => {
    useOrchestratorPanelStore.getState().setView(threadRef, view);
    useRightPanelStore.getState().open(threadRef, "hub");
  };
  const counts = [
    working.length > 0
      ? gt`${plural({ count: working.length }, { one: part`${{ count: working.length }} chat working`, other: part`${{ count: working.length }} chats working` })}`
      : null,
    waiting.length > 0
      ? gt({
          context: "how many of a project's chats wait on CI, a pull request or another agent",
        })`${plural({ count: waiting.length }, { one: part`${{ count: waiting.length }} waiting`, other: part`${{ count: waiting.length }} waiting` })}`
      : null,
    queue.length > 0 ? gt`${{ count: queue.length }} queued` : null,
    ready.length > 0
      ? gt({
          context: "how many finished tasks wait for review, release or installation",
        })`${{ count: ready.length }} ready`
      : null,
  ].filter((count) => count !== null);
  return (
    <>
      {requests.length > 0 ? (
        <ChatCount
          threadRef={threadRef}
          chats={requests}
          hasDecision={hasDecision}
          state="needs-you"
        />
      ) : null}
      <Button
        size="xs-multiline"
        variant="ghost-muted"
        className="max-w-full"
        onClick={() => open("work")}
      >
        <span className="text-start tabular-nums">
          {blocked.length > 0 ? (
            <span className="text-destructive-foreground">
              {gt({
                context: "how many of an orchestrator's tasks are blocked",
              })`${{ count: blocked.length }} blocked`}
              {counts.length > 0 ? " · " : null}
            </span>
          ) : null}
          {blocked.length + counts.length === 0 ? <T>No open work</T> : counts.join(" · ")}
        </span>
      </Button>
      <span className="hidden @md:contents">
        <Button size="xs" variant="ghost-muted" onClick={() => open("history")}>
          {m(ORCHESTRATOR_WORK_LABELS.history)}
        </Button>
      </span>
    </>
  );
}

function openAllChats(threadRef: ScopedThreadRef, work: boolean) {
  if (work) {
    useOrchestratorPanelStore.getState().setView(threadRef, "work");
  } else useOrchestratorPanelStore.getState().showAllChats(threadRef);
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

function CatchUp({
  threadRef,
  previousVisit,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly previousVisit: string;
}) {
  const host = useQuietThreadShell(threadRef);
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const messages = useMessages();
  const label =
    host && orchestratorCatchUpLabel(host, threads, ownerByThreadKey, previousVisit, messages);
  return label ? <p>{label}</p> : null;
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

function ChatCount({
  hasDecision,
  threadRef,
  chats,
  state,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly chats: ProjectStanding["chats"][StandingChatState];
  readonly hasDecision: boolean;
  readonly state: StandingChatState;
}) {
  const messages = useMessages();
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { globalByEnvironmentId, ownedThreadTitleByKey } = useOrchestratorArrangement();
  const hasWork = globalByEnvironmentId.has(threadRef.environmentId);
  const needsYou = state === "needs-you";
  const showAll = () => {
    setOpen(false);
    openAllChats(threadRef, hasWork);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant={needsYou && !hasDecision ? "warning-outline" : "ghost-muted"}
            className="max-w-full"
          />
        }
      >
        {needsYou ? <CircleAlertIcon aria-hidden /> : <ChatStateDot state={state} />}
        {state === "idle" ? (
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
              <ChatStateDot state={state} chat={chats[0]} />
              <span>
                {state === "idle" ? gt`Other open chats` : messages(CHAT_STATE_LABELS[state])}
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
              {hasWork ? messages(ORCHESTRATOR_WORK_LABELS.inbox) : <T>All chats</T>}
            </Button>
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
}
