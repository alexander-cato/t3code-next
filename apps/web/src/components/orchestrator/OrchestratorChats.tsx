import type { OrchestratorAgentState } from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages, plural, part } from "gt-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTime } from "../../timestampFormat";
import type { OpenChatState } from "../sidebar/SidebarOrchestrators.logic";

export const CHAT_STATE_LABELS = {
  "needs-you": msg({ context: "agent state" })`Needs you`,
  failed: msg({ context: "agent state" })`Failed`,
  working: msg({ context: "agent state" })`Working`,
  idle: msg({ context: "agent state" })`Ready to check`,
} as const satisfies Record<OpenChatState, unknown>;

const DOT_CLASS_NAME: Record<OpenChatState, string> = {
  "needs-you": "bg-warning",
  failed: "bg-error",
  working: "bg-info",
  idle: "bg-success",
};

const COUNT_CLASS_NAME: Record<OpenChatState, string> = {
  "needs-you": "font-medium text-warning-foreground",
  failed: "text-error-foreground",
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

/** A chat's row. Click opens the chat, the modifier opens it beside this one. */
export function OrchestratorChatLink({
  hostRef,
  chat,
  state,
  detail,
  onOpen,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly chat: EnvironmentThreadShell;
  readonly state: OpenChatState;
  readonly detail?: ReactNode;
  readonly onOpen?: () => void;
}) {
  const router = useRouter();
  const trigger = useSideThreadTrigger();
  return (
    <button
      type="button"
      className="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-start text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
      <ChatStateDot state={state} label />
      <span dir="auto" className="min-w-0 flex-1 truncate">
        {chat.title}
      </span>
      {detail ? (
        <span className="max-w-2/5 shrink-0 truncate text-muted-foreground text-xs">{detail}</span>
      ) : null}
    </button>
  );
}
