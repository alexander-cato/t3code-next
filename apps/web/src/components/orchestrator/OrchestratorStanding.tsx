import {
  type ProjectStanding,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  CLIENT_GUARDED_RPC_SCOPES,
  type OrchestratorBrief,
  type ScopedProjectRef,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronUpIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { orchestratorEnvironment, useProjectStandings } from "../../state/orchestrators";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import ChatMarkdown from "../ChatMarkdown";
import { OPEN_CHAT_STATES, type OpenChatState } from "../sidebar/SidebarOrchestrators.logic";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  ChatStateCount,
  ChatStateDot,
  OrchestratorChatLink,
  RelativeTime,
} from "./OrchestratorChats";
import { OrchestratorListening } from "./OrchestratorListening";

const COLLAPSED_KEY = "t3code:orchestrator-summary-collapsed";

/** Where the project stands, above its orchestrator's messages. */
export function OrchestratorStanding({
  threadRef,
  projectRef,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly projectRef: ScopedProjectRef;
}) {
  const gt = useGT();
  const standing = useProjectStandings().get(projectStandingKey(projectRef));
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, false, Schema.Boolean);
  const brief = useBrief(projectRef, !collapsed);
  const toggleLabel = collapsed ? gt("Show summary") : gt("Hide summary");
  return (
    <section
      aria-label={gt("Where things stand")}
      className="chat-composer-lane shrink-0 border-border/60 border-b bg-workspace"
    >
      <div className="@container mx-auto w-full max-w-(--chat-content-max-width)">
        <div className="-mx-2 flex min-h-9 flex-wrap items-center py-1">
          {standing ? <ChatCounts threadRef={threadRef} standing={standing} /> : null}
          <div className="ms-auto flex items-center gap-1">
            <OrchestratorListening threadRef={threadRef} />
            {collapsed || brief === null ? null : (
              <span className="px-1 text-muted-foreground text-xs">
                {brief.status === "updating" ? (
                  <T>Updating…</T>
                ) : brief.updatedAt ? (
                  <RelativeTime at={brief.updatedAt} updated />
                ) : null}
              </span>
            )}
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-expanded={!collapsed}
              aria-label={toggleLabel}
              title={toggleLabel}
              onClick={() => setCollapsed(!collapsed)}
            >
              <ChevronUpIcon aria-hidden className={cn(collapsed && "rotate-180")} />
            </Button>
          </div>
        </div>
        {collapsed ? null : (
          <BriefText threadRef={threadRef} brief={brief} hasChats={standing !== undefined} />
        )}
      </div>
    </section>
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

function BriefText({
  threadRef,
  brief,
  hasChats,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly brief: OrchestratorBrief | null;
  readonly hasChats: boolean;
}) {
  if (!hasChats && !brief?.text) {
    return brief === null ? null : (
      <p className="pb-3 text-muted-foreground text-sm">
        <T>No chats yet. Tell the orchestrator what you want done.</T>
      </p>
    );
  }
  return (
    // One height whatever the brief says, so a new one never moves the messages.
    <div className="mb-3 h-[min(11rem,30dvh)] overflow-y-auto text-sm">
      {brief === null ? null : brief.text ? (
        <ChatMarkdown
          text={brief.text}
          cwd={undefined}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
        />
      ) : (
        <p className="text-muted-foreground">
          {brief.status === "failed" ? (
            <T>Couldn't write a summary. It tries again in a few minutes.</T>
          ) : (
            <T>Reading the project's chats…</T>
          )}
        </p>
      )}
    </div>
  );
}

function ChatCounts({
  threadRef,
  standing,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly standing: ProjectStanding;
}) {
  const states = OPEN_CHAT_STATES.filter((state) => standing.chats[state].length > 0);
  return states.length === 0 ? (
    <span className="px-2 text-muted-foreground text-xs">
      <T>No open chats</T>
    </span>
  ) : (
    states.map((state) => (
      <ChatCount key={state} threadRef={threadRef} standing={standing} state={state} />
    ))
  );
}

function ChatCount({
  threadRef,
  standing,
  state,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly standing: ProjectStanding;
  readonly state: OpenChatState;
}) {
  const [open, setOpen] = useState(false);
  const chats = standing.chats[state];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
        <ChatStateDot state={state} />
        <ChatStateCount state={state} count={chats.length} />
      </PopoverTrigger>
      <PopoverPopup align="start" width="md" padding="compact">
        <ul className="-mx-1 max-h-72 overflow-y-auto">
          {chats.map((chat) => (
            <li key={chat.id} className="flex">
              <OrchestratorChatLink
                hostRef={threadRef}
                chat={chat}
                state={state}
                onOpen={() => setOpen(false)}
              />
            </li>
          ))}
        </ul>
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            setOpen(false);
            useRightPanelStore.getState().open(threadRef, "hub");
          }}
        >
          <T>All chats</T>
        </Button>
      </PopoverPopup>
    </Popover>
  );
}
