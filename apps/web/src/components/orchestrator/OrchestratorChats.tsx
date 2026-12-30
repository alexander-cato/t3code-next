import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useThreadActions } from "../../hooks/useThreadActions";
import { setOrchestratorAgents } from "../../orchestratorActions";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { canBeOrchestratorAgent } from "../threadOrchestratorMenu.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useAtomValue } from "@effect/atom-react";
import {
  isChatRunning,
  orchestratorChatStatus,
  orchestratorHubChatCount,
  orchestratorChatStatusDetail,
  orchestratorChatStatusLabel,
  orchestratorRequestRowCopy,
  type OrchestratorAgentState,
  type OrchestratorRequestRow,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useRouter } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, GitBranchIcon, MinusIcon, PanelRightOpenIcon, PlusIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread, openSideThreadLink } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import {
  orchestratorEnvironment,
  readOrchestratorArrangement,
  useOrchestratorArrangement,
} from "../../state/orchestrators";
import { orchestratorRequestRowsAtom } from "../../state/threads";
import { revealThreadPopout } from "../../threadPopoutStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  formatCompactRelativeTime,
  formatRelativeTimeLabel,
} from "@t3tools/client-runtime/relative-time";
import { jumpToRequestItem } from "../chat/requestTimelineJump";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import type { OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { TaskStatusBadge } from "../TaskStatusBadge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { OrchestratorOwnershipMark, useOrchestratorOwnership } from "./OrchestratorOwnershipMark";
import { InboxAccessRequest } from "../chat/ChildThreadApprovals";
import { QuestionAnswer } from "./NextActions";
import { ChatTaskStage } from "./TaskStage";
import {
  type ChatPullRequestPill,
  chatActivityTimestamp,
  chatPullRequestPill,
} from "./orchestratorWorkspace.logic";

export const CHAT_STATE_LABELS = {
  "needs-you": msg({ context: "agent state" })`Needs you`,
  failed: msg({ context: "agent state" })`Failed`,
  working: msg({ context: "agent state" })`Working`,
  idle: msg("Idle"),
} as const satisfies Record<OpenChatState, unknown>;

const WAITING_LABEL = msg({ context: "agent state: on CI, a merge or another agent" })`Waiting`;

const DOT_CLASS_NAME: Record<OpenChatState, string> = {
  "needs-you": "bg-warning",
  failed: "bg-error",
  working: "bg-info ring-2 ring-info/25",
  idle: "bg-success",
};

const COUNT_COLOR = {
  "needs-you": "needs-input",
  failed: "failed",
  working: "working",
  idle: "idle",
} as const;

/**
 * A colored dot. Name the state beside it, or pass `label` for screen readers. With `chat`, a chat
 * in progress that only waits on CI, a merge or another agent shows as waiting, not working.
 */
export function ChatStateDot({
  state,
  chat,
  label = false,
}: {
  readonly state: OrchestratorAgentState;
  readonly chat?: EnvironmentThreadShell | undefined;
  readonly label?: boolean;
}) {
  const messages = useMessages();
  if (state === "settled") return null;
  const waiting = state === "working" && chat !== undefined && !isChatRunning(chat);
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        waiting ? "bg-muted-foreground/60" : DOT_CLASS_NAME[state],
      )}
    >
      {label ? (
        <span className="sr-only">
          {messages(waiting ? WAITING_LABEL : CHAT_STATE_LABELS[state])}
        </span>
      ) : null}
    </span>
  );
}

/** "2 need you", in the state's color. */
export function ChatStateCount({
  motion,
  state,
  count,
}: {
  readonly motion?: "sidebar" | undefined;
  readonly state: OpenChatState;
  readonly count: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const label =
    state === "needs-you"
      ? gt`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`
      : state === "failed"
        ? gt`${plural({ count }, { one: part`${{ count }} failed`, other: part`${{ count }} failed` })}`
        : state === "working"
          ? gt`${plural({ count }, { one: part`${{ count }} working`, other: part`${{ count }} working` })}`
          : orchestratorHubChatCount("idle", count, m);
  return (
    <TaskStatusBadge
      motion={motion}
      status={{
        label,
        color: COUNT_COLOR[state],
        running: motion === "sidebar" && state === "working",
      }}
    />
  );
}

/** Re-renders alone each minute: "5m", or "Updated 5m ago". */
export function RelativeTime({
  at,
  updated = false,
}: {
  readonly at: string;
  readonly updated?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  if (!updated) return formatCompactRelativeTime(at, messages, nowMs) || null;
  const time = formatRelativeTimeLabel(at, messages, nowMs);
  return time === "" ? null : gt`Updated ${{ time }}`;
}

/** Compact pull-request pill that opens the PR inside the orchestrator's right panel. */
export function ChatPullRequestChip({
  hostRef,
  pr,
  onOpen,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly pr: ChatPullRequestPill;
  readonly onOpen?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const presentation =
    pr.state !== null
      ? resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft }, messages)
      : null;
  const Icon = presentation?.Icon ?? PullRequestGlyph.pullRequest;
  const toneClassName = presentation?.toneClassName ?? "text-muted-foreground";
  const tooltip = pr.title
    ? presentation
      ? `${pr.title} · ${presentation.label}`
      : pr.title
    : presentation
      ? `#${pr.number} · ${presentation.label}`
      : gt`Open pull request #${{ number: String(pr.number) }}`;

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border/60 bg-background/60 px-1.5 py-0.5 text-2xs leading-none text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={gt`Open pull request #${{ number: String(pr.number) }}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpen?.();
            useRightPanelStore.getState().openPullRequest(hostRef, pr.target);
          }}
        />
      }
      label={tooltip}
    >
      <Icon aria-hidden className={cn("size-3 shrink-0", toneClassName)} />
      <span className="tabular-nums">#{pr.number}</span>
      {presentation && (pr.isDraft || pr.state === "merged" || pr.state === "closed") ? (
        <span className="text-muted-foreground">{presentation.label}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

export function useOrchestratorChatTrigger(
  hostRef: ScopedThreadRef,
  threadRef: ScopedThreadRef,
  onOpen?: () => void,
) {
  const router = useRouter();
  const trigger = useSideThreadTrigger();
  const ownChat = threadRef.threadId === hostRef.threadId;
  return trigger(
    (intent) => {
      onOpen?.();
      if (ownChat) {
        useRightPanelStore.getState().close(hostRef);
        return;
      }
      openSideThread({
        panelRef: hostRef,
        threadRef,
        intent: orchestratorChatIntent(threadRef, intent),
        navigate: (ref) =>
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(ref),
          }),
      });
    },
    { panel: !ownChat },
  );
}

function isLaunchedWorker(ref: ScopedThreadRef, launched = false) {
  const { ownerByThreadKey, ownedThreadTitleByKey } = readOrchestratorArrangement();
  const key = threadKey(ref);
  return ownerByThreadKey.has(key) ? ownedThreadTitleByKey.has(key) : launched;
}

export function openOrchestratorChatLink(
  event: MouseEvent,
  hostRef: ScopedThreadRef,
  threadRef: ScopedThreadRef,
  launched = false,
) {
  if (isLaunchedWorker(threadRef, launched)) openSideThreadLink(event, hostRef, threadRef);
}

function orchestratorChatIntent(ref: ScopedThreadRef, intent: SideThreadOpenIntent) {
  if (isLaunchedWorker(ref)) return intent;
  if (intent === "primary") return "main";
  if (intent === "alternate") return "panel";
  return intent;
}

/** Popover row inside the standing header: quick open + explicit Peek beside button. */
export function OrchestratorChatPopoverRow({
  hostRef,
  chat,
  state,
  ownerTitle,
  onOpen,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly ownerTitle: string | null;
  readonly onOpen?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const threadRef = scopeThreadRef(hostRef.environmentId, chat.id);
  const status = orchestratorChatStatus(chat);
  const pr = chatPullRequestPill(chat, "pr" in status ? (status.pr ?? undefined) : undefined);
  const activityAt = chatActivityTimestamp(chat);
  const ownership = useOrchestratorOwnership(ownerTitle);
  const isAgent = useOrchestratorArrangement().ownerByThreadKey.has(threadKey(threadRef));

  const peek = () => {
    onOpen?.();
    useRightPanelStore.getState().openThread(hostRef, chat.id);
  };
  const chatTrigger = useOrchestratorChatTrigger(hostRef, threadRef, onOpen);
  const ownChat = chat.id === hostRef.threadId;

  if (state === "needs-you") {
    return (
      <div className="relative mx-1 grid min-w-0 gap-2 rounded-lg border border-border/60 bg-background/40 p-2.5">
        <div className={cn("flex min-w-0 items-center gap-1.5", !ownChat && "pe-7")}>
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <RequestChatTitle title={chat.title} />
        </div>
        {isAgent || chat.stage ? <ChatTaskStage chat={chat} compact className="text-xs" /> : null}
        <OrchestratorRequestDetails hostRef={hostRef} chat={chat} onOpen={onOpen} />
        {ownChat ? null : (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                className="absolute end-1.5 top-1.5"
                onClick={peek}
                aria-label={gt`Peek ${{ title: chat.title }} in right panel`}
              />
            }
            label={<T>Peek in right panel</T>}
          >
            <PanelRightOpenIcon aria-hidden />
          </SharedTooltipTrigger>
        )}
      </div>
    );
  }

  return (
    <div className="group/popover-row flex items-center gap-1 rounded-md pr-1 hover:bg-accent/50">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        {...chatTrigger}
      >
        <span className="flex min-w-0 items-center gap-2">
          <ChatStateDot state={state} chat={chat} label />
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-foreground">
            {chat.title}
          </span>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            <RelativeTime at={activityAt} />
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5 pl-3.5 text-2xs text-muted-foreground">
          {isAgent || chat.stage ? <ChatTaskStage chat={chat} compact /> : null}
          <span>{orchestratorChatStatusLabel(status, messages)}</span>
          {chat.branch !== null ? (
            <span className="inline-flex max-w-28 items-center gap-0.5 truncate font-mono">
              <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
              <span className="truncate">{chat.branch}</span>
            </span>
          ) : null}
          {pr !== null ? <span className="shrink-0 tabular-nums">#{pr.number}</span> : null}
        </span>
      </button>
      {ownChat ? null : (
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Peek ${{ title: chat.title }} in right panel`}
              onClick={peek}
            />
          }
          label={
            <>
              <T>Peek in right panel</T>
            </>
          }
        >
          <PanelRightOpenIcon aria-hidden />
        </SharedTooltipTrigger>
      )}
    </div>
  );
}

/** A chat's title row. It opens the chat, or the right panel with the side-thread shortcut. */
function OpenChatButton({
  hostRef,
  chatId,
  children,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chatId: ScopedThreadRef["threadId"];
  readonly children: ReactNode;
}) {
  const threadRef = scopeThreadRef(hostRef.environmentId, chatId);
  const chatTrigger = useOrchestratorChatTrigger(hostRef, threadRef);
  return (
    <button
      type="button"
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      {...chatTrigger}
    >
      {children}
    </button>
  );
}

function PeekChatButton({
  hostRef,
  chat,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: Pick<EnvironmentThreadShell, "id" | "title">;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Peek ${{ title: chat.title }} in right panel`}
          onClick={() => useRightPanelStore.getState().openThread(hostRef, chat.id)}
        />
      }
      label={<T>Peek beside</T>}
    >
      <PanelRightOpenIcon aria-hidden />
    </SharedTooltipTrigger>
  );
}

export function useManagedChatActions(
  environmentId: ScopedThreadRef["environmentId"],
  live: boolean,
) {
  const gt = useGT();
  const messages = useMessages();

  const { ownerByThreadKey, ownedThreadTitleByKey } = useOrchestratorArrangement();
  const { settleThread, unsettleThread, unsnoozeThread } = useThreadActions();
  const canSetAgent = useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId));
  const canSettle = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const handleSettle = async (
    ref: ScopedThreadRef,
    action: "finish" | "reopen" | "wake" = "finish",
  ) => {
    const result =
      action === "wake"
        ? await unsnoozeThread(ref)
        : action === "reopen"
          ? await unsettleThread(ref)
          : await settleThread(ref);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            action === "wake"
              ? gt`Failed to wake thread`
              : action === "reopen"
                ? gt`Failed to reopen thread`
                : gt`Failed to finish thread`,
          description: formatEnvironmentQueryError(result.cause, messages),
        }),
      );
    }
  };

  return {
    ownerByThreadKey,
    ownedThreadTitleByKey,
    canSetAgent: live && canSetAgent,
    canSettle: live && canSettle,
    handleSettle,
  };
}

function managedChatControl(
  actions: ReturnType<typeof useManagedChatActions>,
  threadRef: ScopedThreadRef | undefined,
  leadRef: ScopedThreadRef | undefined,
  chat: EnvironmentThreadShell,
) {
  const { ownerByThreadKey, ownedThreadTitleByKey, canSetAgent, canSettle, handleSettle } = actions;
  const ref = scopeThreadRef(chat.environmentId, chat.id);
  const ownChat = chat.id === threadRef?.threadId || chat.id === leadRef?.threadId;
  const owner = ownerByThreadKey.get(threadKey(ref));
  const isAgent = owner !== undefined && owner.threadId === leadRef?.threadId;
  return {
    isAgent,
    ownChat,
    ownerTitle: ownedThreadTitleByKey.get(threadKey(ref)) ?? null,
    canSettle: canSettle && !ownChat,
    canToggleAgent:
      !!leadRef &&
      chat.id !== leadRef.threadId &&
      canSetAgent &&
      (isAgent || (!owner && canBeOrchestratorAgent(chat))),
    settle: () => void handleSettle(ref),
    toggleAgent: () =>
      void setOrchestratorAgents([
        { ref, orchestratorThreadId: isAgent ? null : leadRef!.threadId },
      ]),
  };
}

/** The managed chat card's actions as labelled buttons, for an opened Work row. */
export function ManagedChatControls({
  actions,
  threadRef,
  leadRef,
  chat,
  canFinish,
}: {
  readonly actions: ReturnType<typeof useManagedChatActions>;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly leadRef: ScopedThreadRef | undefined;
  readonly chat: EnvironmentThreadShell;
  readonly canFinish: boolean;
}) {
  const gt = useGT();
  const control = managedChatControl(actions, threadRef, leadRef, chat);
  const settleable = control.canSettle && canFinish;
  return (
    <>
      {!threadRef || control.ownChat ? null : (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Peek ${{ title: chat.title }} in right panel`}
          onClick={() => useRightPanelStore.getState().openThread(threadRef, chat.id)}
        >
          <PanelRightOpenIcon aria-hidden />
          {gt`Peek beside`}
        </Button>
      )}
      {settleable ? (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Finish ${{ title: chat.title }}`}
          onClick={control.settle}
        >
          <CheckIcon aria-hidden />
          {gt`Finish`}
        </Button>
      ) : null}
      {control.canToggleAgent ? (
        <Button size="xs" variant="ghost-muted" onClick={control.toggleAgent}>
          {control.isAgent ? <MinusIcon aria-hidden /> : <PlusIcon aria-hidden />}
          {control.isAgent ? gt`Remove from orchestrator` : gt`Add to orchestrator`}
        </Button>
      ) : null}
    </>
  );
}

export function ManagedChat({
  actions,
  threadRef,
  leadRef,
  chat,
  state,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly actions: ReturnType<typeof useManagedChatActions>;
  readonly leadRef: ScopedThreadRef | undefined;
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly children?: ReactNode;
}) {
  const control = managedChatControl(actions, threadRef, leadRef, chat);
  return (
    <OrchestratorChatCard
      hostRef={threadRef}
      chat={chat}
      state={state}
      isAgent={control.isAgent}
      ownerTitle={control.ownerTitle}
      canSettle={control.canSettle}
      canToggleAgent={control.canToggleAgent}
      onSettle={control.settle}
      onToggleAgent={control.toggleAgent}
    >
      {children}
    </OrchestratorChatCard>
  );
}

function OrchestratorChatCard({
  children,
  hostRef,
  chat,
  state,
  isAgent,
  ownerTitle,
  otherProjectTitle,
  canSettle,
  canToggleAgent,
  onSettle,
  onToggleAgent,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly isAgent: boolean;
  readonly ownerTitle: string | null;
  readonly otherProjectTitle?: string | undefined;
  readonly children?: ReactNode;
  readonly canSettle: boolean;
  readonly canToggleAgent: boolean;
  readonly onSettle?: (() => void) | undefined;
  readonly onToggleAgent?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const ownership = useOrchestratorOwnership(ownerTitle);

  const status = orchestratorChatStatus(chat);
  const pr = chatPullRequestPill(chat, "pr" in status ? (status.pr ?? undefined) : undefined);
  const activityAt = chatActivityTimestamp(chat);
  const ownChat = chat.id === hostRef.threadId;
  const showSettle =
    canSettle && onSettle !== undefined && state !== "needs-you" && !isThreadWorking(chat);
  const toggleAgentLabel = isAgent ? gt`Remove from orchestrator` : gt`Add to orchestrator`;

  return (
    <div
      className={cn(
        "group/chat-card relative rounded-lg border px-2.5 py-2 transition-colors",
        ownership !== null
          ? "border-border/50 bg-background/40 hover:border-border hover:bg-accent/35"
          : "border-transparent hover:border-border/60 hover:bg-accent/35",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <OpenChatButton hostRef={hostRef} chatId={chat.id}>
          {children || state === "needs-you" ? null : (
            <ChatStateDot state={state} chat={chat} label />
          )}
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <span
            dir="auto"
            className={cn(
              "min-w-0 flex-1 font-medium text-foreground text-sm",
              state === "needs-you" ? "wrap-anywhere" : "truncate",
            )}
          >
            {chat.title}
          </span>
        </OpenChatButton>

        <div className="grid shrink-0 items-center justify-items-end">
          <span className="col-start-1 row-start-1 text-muted-foreground text-xs tabular-nums pointer-coarse:hidden group-hover/chat-card:invisible group-hover/chat-card:opacity-0 group-focus-within/chat-card:invisible group-focus-within/chat-card:opacity-0">
            <RelativeTime at={activityAt} />
          </span>
          <div className="col-start-1 row-start-1 flex items-center gap-0.5 opacity-0 pointer-coarse:opacity-100 group-hover/chat-card:opacity-100 group-focus-within/chat-card:opacity-100">
            {ownChat ? null : <PeekChatButton hostRef={hostRef} chat={chat} />}
            {showSettle ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Finish ${{ title: chat.title }}`}
                    onClick={onSettle}
                  />
                }
                label={
                  <>
                    <T>Finish</T>
                  </>
                }
              >
                <CheckIcon aria-hidden />
              </SharedTooltipTrigger>
            ) : null}
            {canToggleAgent && isAgent && onToggleAgent ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={`${toggleAgentLabel}: ${chat.title}`}
                    onClick={onToggleAgent}
                  />
                }
                label={toggleAgentLabel}
              >
                <MinusIcon aria-hidden />
              </SharedTooltipTrigger>
            ) : null}
          </div>
        </div>

        {canToggleAgent && !isAgent && onToggleAgent ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={`${toggleAgentLabel}: ${chat.title}`}
                onClick={onToggleAgent}
              />
            }
            label={toggleAgentLabel}
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        ) : null}
      </div>

      {children ? (
        <>
          {children}
          {state === "needs-you" ? (
            <OrchestratorRequestDetails hostRef={hostRef} chat={chat} primary />
          ) : null}
        </>
      ) : state === "needs-you" ? (
        <div className="mt-2 grid min-w-0 gap-1.5">
          {isAgent || chat.stage ? <ChatTaskStage chat={chat} className="text-xs" /> : null}
          {otherProjectTitle && (
            <p className="wrap-anywhere text-muted-foreground text-xs">{otherProjectTitle}</p>
          )}
          <OrchestratorRequestDetails hostRef={hostRef} chat={chat} />
        </div>
      ) : (
        <>
          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 ps-3.5">
            {isAgent || chat.stage ? <ChatTaskStage chat={chat} className="text-xs" /> : null}
            <Badge size="sm" variant={state === "failed" ? "error" : "secondary"}>
              {orchestratorChatStatusLabel(status, messages)}
            </Badge>
            {otherProjectTitle !== undefined ? (
              <Badge size="sm" variant="secondary">
                <span className="max-w-28 truncate">{otherProjectTitle}</span>
              </Badge>
            ) : null}
            {chat.branch !== null ? (
              <SharedTooltipTrigger
                render={
                  <span className="inline-flex max-w-52 items-center gap-1 rounded-sm border border-border/50 px-1.5 py-0.5 font-mono text-2xs leading-none text-muted-foreground" />
                }
                label={chat.branch}
              >
                <GitBranchIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{chat.branch}</span>
              </SharedTooltipTrigger>
            ) : null}
            {pr !== null ? <ChatPullRequestChip hostRef={hostRef} pr={pr} /> : null}
          </div>
          <ChatReason detail={orchestratorChatStatusDetail(status)} />
        </>
      )}
    </div>
  );
}

function RequestChatTitle({ title }: { readonly title: string }) {
  return (
    <span dir="auto" className="min-w-0 flex-1 wrap-anywhere font-medium text-foreground text-sm">
      {title}
    </span>
  );
}

function OrchestratorRequestDetails({
  hostRef,
  chat,
  onOpen,
  primary = false,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly onOpen?: (() => void) | undefined;
  /** Where answering is the point of the list: the first request takes the main action style. */
  readonly primary?: boolean;
}) {
  const messages = useMessages();
  const requests = useAtomValue(orchestratorRequestRowsAtom(chat));

  if (requests.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>Request unavailable</T>
      </p>
    );
  }

  return (
    <ul className="grid min-w-0 divide-y divide-border/60">
      {requests.map((request, index) => {
        const { source, status, detail } = request;
        const ref = scopeThreadRef(source.environmentId, source.id);
        const sourceIsChild = source.environmentId !== chat.environmentId || source.id !== chat.id;
        const { kind, count } = orchestratorRequestRowCopy(request, messages);
        return (
          <li key={threadKey(ref)} className="grid min-w-0 gap-1.5 py-2 first:pt-0 last:pb-0">
            {sourceIsChild && (
              <p dir="auto" className="wrap-anywhere font-medium text-xs">
                {source.title}
              </p>
            )}
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
              <span className="font-medium text-warning-foreground">{kind}</span>
              {count && <span className="text-muted-foreground">{count}</span>}
            </div>
            {request.approvals.map(
              (approval) =>
                approval.accessRequest && (
                  <InboxAccessRequest
                    key={approval.requestId}
                    entry={{ thread: ref, title: source.title, approval }}
                  />
                ),
            )}
            {request.questions.map((prompt) => (
              <QuestionAnswer key={prompt.requestId} threadRef={ref} request={prompt} />
            ))}
            {detail &&
              (status.phase !== "question" || request.userOnly || !request.questions.length) && (
                <p dir="auto" className="wrap-anywhere text-muted-foreground text-xs">
                  {detail}
                </p>
              )}
            <OrchestratorRequestAction
              hostRef={hostRef}
              chat={chat}
              request={request}
              onOpen={onOpen}
              primary={
                primary &&
                index === 0 &&
                !request.questions.length &&
                !request.approvals.some((item) => item.accessRequest)
              }
            />
          </li>
        );
      })}
    </ul>
  );
}

/** Opens a request where it can be answered: its chat at the request, or its pull request. */
export function OrchestratorRequestAction({
  hostRef,
  chat,
  request,
  onOpen,
  primary = false,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly request: OrchestratorRequestRow;
  readonly onOpen?: (() => void) | undefined;
  readonly primary?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const trigger = useSideThreadTrigger();
  const { source, status, timelineItemId } = request;
  const ref = scopeThreadRef(source.environmentId, source.id);
  const inEnvironment = hostRef.environmentId === ref.environmentId;
  const ownChat = inEnvironment && hostRef.threadId === ref.threadId;
  const sourceIsChild = source.environmentId !== chat.environmentId || source.id !== chat.id;
  const { action } = orchestratorRequestRowCopy(request, messages);
  const pullRequest =
    status.phase === "ci-approval" ? chatPullRequestPill(source, status.pr) : null;
  const openPullRequest = () => {
    if (pullRequest === null) return;
    onOpen?.();
    useRightPanelStore.getState().openPullRequest(hostRef, pullRequest.target);
  };
  return (
    <Button
      size="sm-multiline"
      variant={primary ? "default" : "outline"}
      className="max-w-full justify-self-start"
      aria-label={gt`${{ action }} in ${{ chat: source.title }}`}
      {...(pullRequest !== null
        ? { onClick: openPullRequest }
        : trigger(
            (intent) => {
              onOpen?.();
              let requestDestination: ScopedThreadRef | "popout" | null = null;
              const navigate = (target: ScopedThreadRef) => {
                if (revealThreadPopout(target)) {
                  requestDestination = "popout";
                  return;
                }
                void router.navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(target),
                });
              };
              if (ownChat) {
                useRightPanelStore.getState().close(hostRef);
                if (revealThreadPopout(ref)) requestDestination = "popout";
              } else if (
                openSideThread({
                  threadRef: ref,
                  panelRef: hostRef,
                  intent: sourceIsChild ? intent : orchestratorChatIntent(ref, intent),
                  navigate,
                }) === "panel"
              ) {
                requestDestination = rightPanelHostRef(hostRef);
              }
              if (timelineItemId !== null) {
                jumpToRequestItem(ref, timelineItemId, requestDestination);
              }
            },
            { panel: inEnvironment && !ownChat },
          ))}
    >
      <span className="min-w-0 wrap-anywhere">{action}</span>
    </Button>
  );
}

function ChatReason({ detail }: { readonly detail: string | undefined }) {
  return detail ? (
    <p dir="auto" className="mt-1 wrap-anywhere ps-3.5 text-muted-foreground text-xs">
      {detail}
    </p>
  ) : null;
}
