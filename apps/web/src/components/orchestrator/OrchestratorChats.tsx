import { useAtomValue } from "@effect/atom-react";
import {
  orchestratorChatStatus,
  orchestratorChatStatusDetail,
  orchestratorChatStatusLabel,
  type OrchestratorAgentState,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, GitBranchIcon, MinusIcon, PanelRightOpenIcon, PlusIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { orchestratorRequestReasonAtom } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTime } from "../../timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import type { OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { OrchestratorOwnershipMark, useOrchestratorOwnership } from "./OrchestratorOwnershipMark";
import {
  type ChatPullRequestPill,
  chatActivityTimestamp,
  chatPullRequestPill,
} from "./orchestratorWorkspace.logic";

export const CHAT_STATE_LABELS = {
  "needs-you": msg({ context: "agent state" })`Needs you`,
  failed: msg({ context: "agent state" })`Failed`,
  working: msg({ context: "agent state" })`Working`,
  idle: msg({ context: "agent state" })`Ready to check`,
} as const satisfies Record<OpenChatState, unknown>;

const DOT_CLASS_NAME: Record<OpenChatState, string> = {
  "needs-you": "bg-warning",
  failed: "bg-error",
  working: "bg-info ring-2 ring-info/25",
  idle: "bg-success",
};

const COUNT_CLASS_NAME: Record<OpenChatState, string> = {
  "needs-you": "font-medium text-warning-foreground",
  failed: "font-medium text-error-foreground",
  working: "",
  idle: "",
};

/** A colored dot. Name the state beside it, or pass `label` for screen readers. */
export function ChatStateDot({
  state,
  label = false,
}: {
  readonly state: OrchestratorAgentState;
  readonly label?: boolean;
}) {
  const messages = useMessages();
  if (state === "settled") return null;
  return (
    <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS_NAME[state])}>
      {label ? <span className="sr-only">{messages(CHAT_STATE_LABELS[state])}</span> : null}
    </span>
  );
}

/** "2 need you", in the state's color. */
export function ChatStateCount({
  state,
  count,
}: {
  readonly state: OpenChatState;
  readonly count: number;
}) {
  const gt = useGT();
  return (
    <span className={cn("whitespace-nowrap tabular-nums", COUNT_CLASS_NAME[state])}>
      {state === "needs-you"
        ? gt`${plural({ count }, { one: part`${{ count }} needs you`, other: part`${{ count }} need you` })}`
        : state === "failed"
          ? gt`${plural({ count }, { one: part`${{ count }} failed`, other: part`${{ count }} failed` })}`
          : state === "working"
            ? gt`${plural({ count }, { one: part`${{ count }} working`, other: part`${{ count }} working` })}`
            : gt`${plural({ count }, { one: part`${{ count }} to check`, other: part`${{ count }} to check` })}`}
    </span>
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
  const time = formatRelativeTime(at, Date.parse(`${nowMinute}:00.000Z`), messages);
  if (time === null) return null;
  if (updated) return gt`Updated ${{ time: time.label }}`;
  return time.suffix === null ? gt({ context: "relative time" })`now` : time.value;
}

/** Compact pull-request pill that opens the PR inside the orchestrator's right panel. */
function ChatPullRequestChip({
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
  const router = useRouter();
  const trigger = useSideThreadTrigger();
  const status = orchestratorChatStatus(chat);
  const pr = chatPullRequestPill(chat, "pr" in status ? (status.pr ?? undefined) : undefined);
  const activityAt = chatActivityTimestamp(chat);
  const ownership = useOrchestratorOwnership(ownerTitle);

  const peek = () => {
    onOpen?.();
    useRightPanelStore.getState().openThread(hostRef, chat.id);
  };
  const ownChat = chat.id === hostRef.threadId;

  return (
    <div className="group/popover-row flex items-center gap-1 rounded-md pr-1 hover:bg-accent/50">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        {...trigger((intent) => {
          onOpen?.();
          if (ownChat) {
            useRightPanelStore.getState().close(hostRef);
            return;
          }
          if (intent === "alternate" || intent === "panel") {
            useRightPanelStore.getState().openThread(hostRef, chat.id);
            return;
          }
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(hostRef.environmentId, chat.id)),
          });
        })}
      >
        <span className="flex min-w-0 items-center gap-2">
          <ChatStateDot state={state} label />
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-foreground">
            {chat.title}
          </span>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            <RelativeTime at={activityAt} />
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5 pl-3.5 text-2xs text-muted-foreground">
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

/** Mission-control triage card inside OrchestratorPanel's Chats tab. */
export function OrchestratorChatCard({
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
  readonly canSettle: boolean;
  readonly canToggleAgent: boolean;
  readonly onSettle?: (() => void) | undefined;
  readonly onToggleAgent?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const trigger = useSideThreadTrigger();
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
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          {...trigger((intent) => {
            if (ownChat) {
              useRightPanelStore.getState().close(hostRef);
              return;
            }
            if (intent === "alternate" || intent === "panel") {
              useRightPanelStore.getState().openThread(hostRef, chat.id);
              return;
            }
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(hostRef.environmentId, chat.id)),
            });
          })}
        >
          <ChatStateDot state={state} label />
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <span dir="auto" className="min-w-0 flex-1 truncate font-medium text-foreground text-sm">
            {chat.title}
          </span>
        </button>

        <div className="grid shrink-0 items-center justify-items-end">
          <span className="col-start-1 row-start-1 text-muted-foreground text-xs tabular-nums transition-opacity pointer-coarse:hidden group-hover/chat-card:invisible group-hover/chat-card:opacity-0 group-focus-within/chat-card:invisible group-focus-within/chat-card:opacity-0">
            <RelativeTime at={activityAt} />
          </span>
          <div className="col-start-1 row-start-1 flex items-center gap-0.5 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/chat-card:opacity-100 group-focus-within/chat-card:opacity-100">
            {ownChat ? null : (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Peek ${{ title: chat.title }} in right panel`}
                    onClick={() => useRightPanelStore.getState().openThread(hostRef, chat.id)}
                  />
                }
                label={
                  <>
                    <T>Peek beside</T>
                  </>
                }
              >
                <PanelRightOpenIcon aria-hidden />
              </SharedTooltipTrigger>
            )}
            {showSettle ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Settle ${{ title: chat.title }}`}
                    onClick={onSettle}
                  />
                }
                label={
                  <>
                    <T>Settle</T>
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

      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 ps-3.5">
        <Badge
          size="sm"
          variant={state === "needs-you" ? "warning" : state === "failed" ? "error" : "secondary"}
        >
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
      {status.phase === "approval" || status.phase === "question" ? (
        <PendingChatReason chat={chat} />
      ) : (
        <ChatReason detail={orchestratorChatStatusDetail(status)} />
      )}
    </div>
  );
}

function PendingChatReason({ chat }: { readonly chat: EnvironmentThreadShell }) {
  return <ChatReason detail={useAtomValue(orchestratorRequestReasonAtom(chat))} />;
}

function ChatReason({ detail }: { readonly detail: string | undefined }) {
  return detail ? (
    <p dir="auto" className="mt-1 wrap-anywhere ps-3.5 text-muted-foreground text-xs">
      {detail}
    </p>
  ) : null;
}
