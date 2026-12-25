import { useAtomValue } from "@effect/atom-react";
import { isWorkSurface } from "../../rightPanelStore";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATOR_WORK_LABELS,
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
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import {
  isGlobalOrchestratorThreadId,
  type OrchestratorBrief,
} from "@t3tools/contracts/orchestrators";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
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
  useStandingHost,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import ChatMarkdown from "../ChatMarkdown";
import { preloadProjectPullRequestsPanel } from "../chat/rightPanelTabPreload";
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
import { openWork, useOrchestratorPanelStore } from "./orchestratorPanelStore";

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
  const read = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope);
  const hasWork = useOrchestratorArrangement().globalByEnvironmentId.has(threadRef.environmentId);
  const standings = useProjectStandings();
  const standing = global ? undefined : standings.get(projectStandingKey(projectRef));
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const host = useQuietThreadShell(threadRef);
  const { standingHost, displayed } = useStandingHost(threadRef, host);
  const chats = orchestratorHubChats(standing, standingHost, canWriteSourceControl);
  const [expanded, setExpanded] = useLocalStorage(
    `t3code:orchestrator-summary-expanded:${projectStandingKey(projectRef)}`,
    false,
    Schema.Boolean,
  );
  const brief = useBrief(projectRef, !global && expanded);
  const isHubOpen = useRightPanelStore((state) =>
    isWorkSurface(selectActiveRightPanel(state.byThreadKey, threadRef) ?? undefined),
  );
  const projectPullRequestsOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "project-pull-requests",
  );
  if (!read) return null;
  const totalOpenCount = OPEN_CHAT_STATES.reduce((sum, state) => sum + chats[state].length, 0);
  const toggleLabel = expanded ? gt`Hide summary` : gt`Show summary`;
  const hubLabel = isHubOpen ? gt`Close Work` : gt`Open Work`;

  return (
    <section
      aria-label={gt`Where things stand`}
      className="chat-composer-lane shrink-0 bg-workspace"
    >
      <div className="@container mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="flex min-h-9 flex-wrap items-center gap-1 py-1">
          {hasWork ? (
            <WorkSummary threadRef={threadRef} hasDecision={displayed > 0} />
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
                  onClick={() =>
                    isHubOpen
                      ? useRightPanelStore.getState().close(threadRef)
                      : openWork(threadRef, "hub")
                  }
                />
              }
              label={hubLabel}
            >
              <NetworkIcon aria-hidden />
              <span>{gt({ context: "current orchestrator tasks" })`Work`}</span>
              {!hasWork && totalOpenCount > 0 ? (
                <span className="text-muted-foreground tabular-nums">{totalOpenCount}</span>
              ) : null}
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
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hasDecision: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { items, queue } = useOrchestratorWork(threadRef);
  const { inbox, ready, progress } = orchestratorWorkGroups(items, queue);
  const openHistory = () => {
    useOrchestratorPanelStore.getState().setView(threadRef, "history");
    useRightPanelStore.getState().open(threadRef, "hub");
  };
  const counts = [
    {
      state: "blocked",
      count: progress.blocked,
      label: gt({
        context: "how many of an orchestrator's tasks are blocked",
      })`${{ count: progress.blocked }} blocked`,
    },
    {
      state: "working",
      count: progress.working,
      label: gt`${plural({ count: progress.working }, { one: part`${{ count: progress.working }} chat working`, other: part`${{ count: progress.working }} chats working` })}`,
    },
    {
      state: "waiting",
      count: progress.waiting,
      label: gt({
        context: "how many of a project's chats wait on CI, a pull request or another agent",
      })`${plural({ count: progress.waiting }, { one: part`${{ count: progress.waiting }} waiting`, other: part`${{ count: progress.waiting }} waiting` })}`,
    },
    { state: "queued", count: progress.queued, label: gt`${{ count: progress.queued }} queued` },
    {
      state: "ready",
      count: ready.length,
      label: gt({
        context: "how many finished tasks wait for review, release or installation",
      })`${{ count: ready.length }} ready`,
    },
  ] as const;
  return (
    <>
      {inbox.length > 0 ? (
        <ChatCount
          threadRef={threadRef}
          chats={inbox.map(({ chat }) => chat)}
          hasDecision={hasDecision}
          state="needs-you"
        />
      ) : null}
      {counts.map(({ state, count, label }) =>
        count > 0 ? (
          <Button
            key={state}
            size="xs"
            variant="ghost-muted"
            onClick={() => openWork(threadRef, "hub", state)}
          >
            <span
              className={cn("tabular-nums", state === "blocked" && "text-destructive-foreground")}
            >
              {label}
            </span>
          </Button>
        ) : null,
      )}
      {counts.every((item) => !item.count) && !inbox.length ? (
        <Button size="xs" variant="ghost-muted" onClick={() => openWork(threadRef, "hub")}>
          <T>No open work</T>
        </Button>
      ) : null}
      <span className="hidden @md:contents">
        <Button size="xs" variant="ghost-muted" onClick={openHistory}>
          {m(ORCHESTRATOR_WORK_LABELS.history)}
        </Button>
      </span>
    </>
  );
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
    openWork(threadRef, "hub", needsYou ? "needs-you" : "all");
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
