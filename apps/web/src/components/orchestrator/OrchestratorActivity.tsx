import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  orchestratorChatStatusLabel,
  type orchestratorProjectActivityPreview,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useRightPanelStore } from "../../rightPanelStore";
import { useOrchestratorArrangement } from "../../state/orchestrators";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AgentElapsed } from "../chat/AgentElapsed";
import { restoreComposerActivityFocusOnRemoval } from "../chat/ComposerActivity";
import { OrchestratorOwnershipMark, useOrchestratorOwnership } from "./OrchestratorOwnershipMark";
import { ChatTaskStage } from "./TaskStage";

type Activity = ReturnType<typeof orchestratorProjectActivityPreview>["entries"];

export function OrchestratorActivity({
  hostRef,
  entries,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly entries: Activity;
}) {
  const gt = useGT();
  const { ownedThreadTitleByKey, ownerByThreadKey } = useOrchestratorArrangement();
  return (
    <ul
      aria-label={gt`Project activity`}
      className="max-h-[min(8rem,24dvh)] group-has-data-[orchestrator-decision]/composer-stack:max-h-[min(6rem,12dvh)] overflow-y-auto overscroll-y-contain border-border/50 border-t pb-1 pt-0.5"
    >
      {entries.map(({ chat, status }) => {
        const ref = scopeThreadRef(hostRef.environmentId, chat.id);
        return (
          <li key={chat.id} ref={restoreComposerActivityFocusOnRemoval}>
            <ActivityRow
              hostRef={hostRef}
              threadRef={ref}
              chat={chat}
              status={status}
              ownerTitle={ownedThreadTitleByKey.get(threadKey(ref)) ?? null}
              isAgent={ownerByThreadKey.has(threadKey(ref))}
            />
          </li>
        );
      })}
    </ul>
  );
}

function ActivityRow({
  hostRef,
  threadRef,
  chat,
  status,
  ownerTitle,
  isAgent,
}: {
  readonly hostRef: ScopedThreadRef;
  readonly threadRef: ScopedThreadRef;
  readonly chat: Activity[number]["chat"];
  readonly status: Activity[number]["status"];
  readonly ownerTitle: string | null;
  readonly isAgent: boolean;
}) {
  const messages = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const ownership = useOrchestratorOwnership(ownerTitle);
  return (
    <button
      type="button"
      className="flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-start text-xs outline-none hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      {...trigger((intent) => {
        if (intent === "alternate" || intent === "panel") {
          useRightPanelStore.getState().openThread(hostRef, threadRef.threadId);
          return;
        }
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      })}
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
        <span className="flex min-w-0 flex-1 basis-40 items-center gap-2">
          {ownership === null ? null : <OrchestratorOwnershipMark ownership={ownership} />}
          <span dir="auto" className="min-w-0 flex-1 truncate text-foreground">
            {chat.title}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          {isAgent ? <ChatTaskStage chat={chat} compact /> : null}
          <span className="min-w-0 wrap-anywhere text-muted-foreground">
            {orchestratorChatStatusLabel(status, messages)}
          </span>
          {status.phase === "working" &&
          chat.latestRun?.status === "running" &&
          chat.latestRun.startedAt ? (
            <AgentElapsed
              agent={{ status: "running", startedAt: chat.latestRun.startedAt, completedAt: null }}
              compact
            />
          ) : null}
        </span>
      </span>
      <ChevronRightIcon
        aria-hidden
        className="size-3 shrink-0 text-muted-foreground rtl:rotate-180"
      />
    </button>
  );
}
