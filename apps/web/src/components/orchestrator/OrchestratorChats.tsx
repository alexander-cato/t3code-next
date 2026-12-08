import type { OrchestratorAgentState } from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, GitBranchIcon, MinusIcon, PanelRightOpenIcon, PlusIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTime } from "../../timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import type { OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  CHAT_ATTENTION_LABELS,
  type ChatPullRequestPill,
  canSettleOrchestratorChat,
  chatActivityTimestamp,
  chatAttentionReason,
  chatPullRequestPill,
} from "./orchestratorWorkspace.logic";

export const CHAT_STATE_LABELS = {
  "needs-you": msg("Needs you", { $context: "agent state" }),
  failed: msg("Failed", { $context: "agent state" }),
  working: msg("Working", { $context: "agent state" }),
  idle: msg("Ready to check", { $context: "agent state" }),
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
        ? gt("{count, plural, one {{count} needs you} other {{count} need you}}", { count })
        : state === "failed"
          ? gt("{count, plural, one {{count} failed} other {{count} failed}}", { count })
          : state === "working"
            ? gt("{count, plural, one {{count} working} other {{count} working}}", { count })
            : gt("{count, plural, one {{count} to check} other {{count} to check}}", { count })}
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
  if (updated) return gt("Updated {time}", { time: time.label });
  return time.suffix === null ? gt("now", { $context: "relative time" }) : time.value;
}

/** Compact pull-request pill that opens the PR inside the orchestrator's right panel. */
function ChatPullRequestChip({
  hostRef,
  chat,
  pr,
  onOpen,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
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
      : gt("Open pull request #{number}", { number: String(pr.number) });

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border/60 bg-background/60 px-1.5 py-0.5 text-2xs leading-none text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-label={gt("Open pull request #{number}", { number: String(pr.number) })}
          onClick={(event) => {
            event.stopPropagation();
            onOpen?.();
            useRightPanelStore.getState().openPullRequest(hostRef, {
              projectId: chat.projectId,
              repository: pr.repository,
              number: pr.number,
              ...(pr.host ? { host: pr.host } : {}),
              url: pr.url,
            });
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
  isAgent,
  onOpen,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly isAgent: boolean;
  readonly onOpen?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const trigger = useSideThreadTrigger();
  const attention = state === "needs-you" ? chatAttentionReason(chat) : null;
  const pr = chatPullRequestPill(chat);
  const activityAt = chatActivityTimestamp(chat);

  const peek = () => {
    onOpen?.();
    useRightPanelStore.getState().openThread(hostRef, chat.id);
  };

  return (
    <div className="group/popover-row flex items-center gap-1 rounded-md pr-1 hover:bg-accent/50">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        {...trigger((intent) => {
          onOpen?.();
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
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm text-foreground">
            {chat.title}
          </span>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            <RelativeTime at={activityAt} />
          </span>
        </span>
        {attention !== null || pr !== null || chat.branch !== null || isAgent ? (
          <span className="flex flex-wrap items-center gap-1.5 pl-3.5 text-2xs text-muted-foreground">
            {attention !== null ? (
              <Badge size="sm" variant="warning">
                {messages(CHAT_ATTENTION_LABELS[attention])}
              </Badge>
            ) : null}
            {isAgent ? (
              <span className="shrink-0">
                {gt("Agent", { $context: "a chat that works for the orchestrator" })}
              </span>
            ) : null}
            {chat.branch !== null ? (
              <span className="inline-flex max-w-28 items-center gap-0.5 truncate font-mono">
                <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
                <span className="truncate">{chat.branch}</span>
              </span>
            ) : null}
            {pr !== null ? <span className="shrink-0 tabular-nums">#{pr.number}</span> : null}
          </span>
        ) : null}
      </button>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Peek {title} in right panel", { title: chat.title })}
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
    </div>
  );
}

/** Mission-control triage card inside OrchestratorPanel's Chats tab. */
export function OrchestratorChatCard({
  hostRef,
  chat,
  state,
  isAgent,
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

  const attention = state === "needs-you" ? chatAttentionReason(chat) : null;
  const pr = chatPullRequestPill(chat);
  const activityAt = chatActivityTimestamp(chat);
  const showSettle = canSettle && onSettle !== undefined && canSettleOrchestratorChat(chat, state);
  const toggleAgentLabel = isAgent ? gt("Remove from orchestrator") : gt("Add to orchestrator");
  const hasMetadata =
    attention !== null ||
    state === "failed" ||
    otherProjectTitle !== undefined ||
    chat.branch !== null ||
    pr !== null;

  return (
    <div
      className={cn(
        "group/chat-card relative rounded-lg border px-2.5 py-2 transition-colors",
        isAgent
          ? "border-border/50 bg-background/40 hover:border-border hover:bg-accent/35"
          : "border-transparent hover:border-border/60 hover:bg-accent/35",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          {...trigger((intent) => {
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
          <span dir="auto" className="min-w-0 flex-1 truncate font-medium text-foreground text-sm">
            {chat.title}
          </span>
        </button>

        <div className="grid shrink-0 items-center justify-items-end">
          <span className="col-start-1 row-start-1 text-muted-foreground text-xs tabular-nums transition-opacity pointer-coarse:hidden group-hover/chat-card:invisible group-hover/chat-card:opacity-0 group-focus-within/chat-card:invisible group-focus-within/chat-card:opacity-0">
            <RelativeTime at={activityAt} />
          </span>
          <div className="col-start-1 row-start-1 flex items-center gap-0.5 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/chat-card:opacity-100 group-focus-within/chat-card:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt("Peek {title} in right panel", { title: chat.title })}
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
            {showSettle ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt("Settle {title}", { title: chat.title })}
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

      {hasMetadata ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-3.5">
          {attention !== null ? (
            <Badge size="sm" variant="warning">
              {messages(CHAT_ATTENTION_LABELS[attention])}
            </Badge>
          ) : null}
          {state === "failed" ? (
            <Badge size="sm" variant="error">
              {messages(CHAT_STATE_LABELS.failed)}
            </Badge>
          ) : null}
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
          {pr !== null ? <ChatPullRequestChip hostRef={hostRef} chat={chat} pr={pr} /> : null}
        </div>
      ) : null}
    </div>
  );
}
