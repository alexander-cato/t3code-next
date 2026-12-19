import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATOR_WORK_LABELS,
  isChatRunning,
  orchestratorChatStatus,
  orchestratorChatStatusLabel,
  orchestratorHubChats,
  orchestratorNeedsYouCount,
  orchestratorHubHost,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  isGlobalOrchestratorThreadId,
  type OrchestratorAgent,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { useThreadActions } from "../../hooks/useThreadActions";
import { setOrchestratorAgents } from "../../orchestratorActions";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestrator,
  useOrchestratorArrangement,
  useOrchestratorWork,
  useProjectStandings,
} from "../../state/orchestrators";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { OPEN_CHAT_STATES } from "../sidebar/SidebarOrchestrators.logic";
import { canBeOrchestratorAgent } from "../threadOrchestratorMenu.logic";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  CHAT_STATE_LABELS,
  ChatStateDot,
  openOrchestratorChatLink,
  OrchestratorChatCard,
} from "./OrchestratorChats";
import { OrchestratorContext } from "./OrchestratorContext";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import {
  partitionOrchestratorChats,
  type OrchestratorChatEntry,
} from "./orchestratorWorkspace.logic";
import { OrchestratorQueue } from "./OrchestratorQueue";
import { OrchestratorWork } from "./OrchestratorWork";

/** The right panel of an orchestrator's chat: its project's chats and the files agents share. */
export function OrchestratorPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const global = isGlobalOrchestratorThreadId(threadRef.threadId);
  const hasWork = useOrchestratorArrangement().globalByEnvironmentId.has(threadRef.environmentId);
  const selected = useOrchestratorPanelStore((state) => state.viewByThreadKey[key]);
  const view =
    selected === "context"
      ? "context"
      : !hasWork || (selected === "chats" && !global)
        ? "chats"
        : selected === "history"
          ? "history"
          : "work";
  const messages = useMessages();
  const orchestrator = useOrchestrator(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const archived = shell?.archivedAt != null;
  const standings = useProjectStandings();
  const standing =
    !global && shell?.projectId
      ? standings.get(
          projectStandingKey({
            environmentId: threadRef.environmentId,
            projectId: shell.projectId,
          }),
        )
      : undefined;
  const canWriteSourceControl = useEnvironmentScope(
    threadRef.environmentId,
    AuthSourceControlWriteScope,
  );
  const chats = orchestratorHubChats(standing, shell, canWriteSourceControl);
  const totalOpenCount = OPEN_CHAT_STATES.reduce((sum, state) => sum + chats[state].length, 0);
  const { items: work } = useOrchestratorWork(threadRef);
  const needsYouCount = hasWork
    ? work.filter(({ section }) => section === "inbox").length
    : chats["needs-you"].length;
  const attention =
    needsYouCount > 0 ? (
      <>
        <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
        <span className="sr-only">{orchestratorNeedsYouCount(needsYouCount, messages)}</span>
      </>
    ) : null;

  if (orchestrator === null) {
    return (
      <p className="p-6 text-center text-muted-foreground text-sm">
        {archived
          ? global
            ? gt`Archived`
            : gt`This orchestrator is archived. Open the project's current one from the sidebar.`
          : gt`Chats show here once this environment is connected.`}
      </p>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-border/60 border-b p-2">
        <ToggleGroup
          aria-label={gt`Orchestrator section`}
          className="w-full flex-wrap *:flex-auto"
          value={[view]}
          onValueChange={([next]) => {
            if (next === "work" || next === "history" || next === "chats" || next === "context") {
              useOrchestratorPanelStore.getState().setView(threadRef, next);
            }
          }}
        >
          {hasWork ? (
            <>
              <Toggle value="work">
                <span className="inline-flex items-center gap-1.5">
                  <span>{gt({ context: "current orchestrator tasks" })`Work`}</span>
                  {attention}
                </span>
              </Toggle>
              <Toggle value="history">{messages(ORCHESTRATOR_WORK_LABELS.history)}</Toggle>
            </>
          ) : null}
          {!global ? (
            <Toggle value="chats">
              <span className="inline-flex items-center gap-1.5">
                <span>
                  <T>Chats</T>
                </span>
                {totalOpenCount > 0 ? (
                  <span className="text-muted-foreground tabular-nums">{totalOpenCount}</span>
                ) : null}
                {hasWork ? null : attention}
              </span>
            </Toggle>
          ) : null}
          <Toggle value="context">
            {gt({ context: "folder of files an orchestrator shares with its agents" })`Context`}
          </Toggle>
        </ToggleGroup>
      </div>
      <div key={view} className="min-h-0 flex-1 overflow-y-auto">
        {view === "work" || view === "history" ? (
          <OrchestratorWork key={key} threadRef={threadRef} history={view === "history"} />
        ) : view === "chats" ? (
          <>
            <OrchestratorQueue threadRef={threadRef} />
            <ProjectChats threadRef={threadRef} chats={chats} />
          </>
        ) : (
          <OrchestratorContext key={key} threadRef={threadRef} />
        )}
      </div>
    </div>
  );
}

function ProjectChats({
  threadRef,
  chats,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly chats: ReturnType<typeof orchestratorHubChats>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = threadRef;
  const shell = useQuietThreadShell(threadRef);
  const host = orchestratorHubHost(shell);
  const projectId = shell?.projectId;
  const orchestrator = useOrchestrator(threadRef);
  const settled = orchestrator?.agents.filter((agent) => agent.settled) ?? [];
  const olderAgentCount = orchestrator?.olderAgentCount ?? 0;
  const hasAgents = (orchestrator?.agents.length ?? 0) > 0 || olderAgentCount > 0;
  const { ownerByThreadKey, ownedThreadTitleByKey } = useOrchestratorArrangement();
  const projects = useProjects();
  const { settleThread } = useThreadActions();
  const canSetAgent = useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId));
  const canSettle = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const key = threadKey(threadRef);
  const selectedFilter = useOrchestratorPanelStore(
    (state) => state.filterByThreadKey[key] ?? "all",
  );

  const handleSettle = async (ref: ScopedThreadRef) => {
    const result = await settleThread(ref);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to settle thread`,
          description: formatEnvironmentQueryError(result.cause, messages),
        }),
      );
    }
  };

  if (
    selectedFilter !== "needs-you" &&
    !hasAgents &&
    OPEN_CHAT_STATES.every((state) => chats[state].length === 0) &&
    !host?.latestRun
  ) {
    return (
      <div className="grid gap-1 px-4 py-8 text-center text-sm">
        <p className="font-medium">
          <T>No open chats</T>
        </p>
        <p className="text-muted-foreground">
          <T>Tell the orchestrator what you want done. It starts agents to do it.</T>
        </p>
      </div>
    );
  }

  const isAgent = (chat: { readonly id: ScopedThreadRef["threadId"] }) =>
    ownerByThreadKey.get(threadKey(scopeThreadRef(environmentId, chat.id)))?.threadId ===
    threadRef.threadId;

  const { agentGroups, otherChats, counts } = partitionOrchestratorChats(
    chats,
    isAgent,
    selectedFilter,
  );
  const filter =
    selectedFilter === "agents" && counts.agents === counts.all ? "all" : selectedFilter;
  const showAgentsFilter = counts.agents < counts.all && (counts.agents > 0 || filter === "agents");
  const showNeedsYouFilter = counts.needsYou > 0 || filter === "needs-you";
  const attention = [
    ...otherChats.filter(
      ({ chat, state }) => state === "needs-you" && chat.id === threadRef.threadId,
    ),
    ...(agentGroups.find(({ state }) => state === "needs-you")?.entries ?? []),
    ...otherChats.filter(
      ({ chat, state }) => state === "needs-you" && chat.id !== threadRef.threadId,
    ),
  ];
  const agentWork = agentGroups.filter(({ state }) => state !== "needs-you");
  const otherWork = otherChats.filter(({ state }) => state !== "needs-you");

  const projectTitleFor = (chatProjectId: typeof projectId) =>
    chatProjectId === projectId
      ? undefined
      : projects.find(
          (project) => project.environmentId === environmentId && project.id === chatProjectId,
        )?.title;

  const renderChat = ({ chat, state, isAgent }: OrchestratorChatEntry) => {
    const ref = scopeThreadRef(environmentId, chat.id);
    const ownChat = chat.id === threadRef.threadId;
    const eligible = !ownChat && canSetAgent && (isAgent || canBeOrchestratorAgent(chat));
    return (
      <li key={chat.id} className="min-w-0">
        <OrchestratorChatCard
          hostRef={threadRef}
          chat={chat}
          state={state}
          isAgent={isAgent}
          ownerTitle={ownedThreadTitleByKey.get(threadKey(ref)) ?? null}
          otherProjectTitle={isAgent ? projectTitleFor(chat.projectId) : undefined}
          canSettle={canSettle && !ownChat}
          canToggleAgent={eligible}
          onSettle={() => void handleSettle(ref)}
          onToggleAgent={() =>
            void setOrchestratorAgents([
              { ref, orchestratorThreadId: isAgent ? null : threadRef.threadId },
            ])
          }
        />
      </li>
    );
  };

  const hostStatus = host === null ? null : orchestratorChatStatus(host);
  const showHostStatus =
    hostStatus !== null &&
    filter === "all" &&
    host?.latestRun != null &&
    !chats["needs-you"].includes(host) &&
    !chats.working.includes(host) &&
    !chats.failed.includes(host);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-2.5">
      {showAgentsFilter || showNeedsYouFilter ? (
        <ToggleGroup
          aria-label={gt`Filter chats`}
          variant="default"
          size="xs"
          value={[filter]}
          onValueChange={([next]) => {
            if (next === "all" || next === "agents" || next === "needs-you") {
              useOrchestratorPanelStore.getState().setFilter(threadRef, next);
            }
          }}
        >
          <Toggle variant="pill" size="xs" value="all">
            <span>{gt({ context: "filter showing all orchestrator and project chats" })`All`}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{counts.all}</span>
          </Toggle>
          {showAgentsFilter ? (
            <Toggle variant="pill" size="xs" value="agents">
              <span>
                {gt({ context: "filter showing chats managed by the orchestrator" })`Agents`}
              </span>
              <span className="text-muted-foreground text-xs tabular-nums">{counts.agents}</span>
            </Toggle>
          ) : null}
          {showNeedsYouFilter ? (
            <Toggle variant="pill" size="xs" value="needs-you">
              <span className="tabular-nums">
                {orchestratorNeedsYouCount(counts.needsYou, messages, chats["needs-you"].length)}
              </span>
            </Toggle>
          ) : null}
        </ToggleGroup>
      ) : null}

      {attention.length > 0 ? (
        <section className="grid gap-1" aria-label={messages(CHAT_STATE_LABELS["needs-you"])}>
          {filter === "needs-you" ? null : (
            <h3 className="px-1 font-medium text-warning-foreground text-xs">
              {messages(CHAT_STATE_LABELS["needs-you"])}
            </h3>
          )}
          <ul className="grid gap-1">{attention.map(renderChat)}</ul>
        </section>
      ) : null}
      {showHostStatus ? (
        <p className="flex flex-wrap items-baseline justify-between gap-x-2 px-1 text-xs">
          <span className="font-medium">
            <T>Orchestrator</T>
          </span>
          <span className="text-muted-foreground">
            {orchestratorChatStatusLabel(hostStatus, messages)}
          </span>
        </p>
      ) : null}

      {agentGroups.length === 0 &&
      otherChats.length === 0 &&
      ((settled.length === 0 && olderAgentCount === 0) || filter === "needs-you") &&
      !showHostStatus ? (
        <div className="grid justify-items-center gap-2 px-4 py-8 text-center text-sm">
          <p className="text-muted-foreground">
            {filter === "needs-you"
              ? gt`Nothing needs you right now.`
              : gt`No orchestrator agents yet.`}
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => useOrchestratorPanelStore.getState().setFilter(threadRef, "all")}
          >
            <T>Show all chats</T>
          </Button>
        </div>
      ) : null}

      {agentWork.length > 0 ? (
        <div className="grid gap-3">
          {otherWork.length > 0 ? (
            <div className="flex items-center justify-between px-1">
              <span className="font-medium text-2xs uppercase tracking-wider text-muted-foreground">
                <T>Orchestrator agents</T>
              </span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {agentWork.reduce((sum, group) => sum + group.entries.length, 0)}
              </span>
            </div>
          ) : null}
          {agentWork.map(({ state, entries }) => (
            <section key={state} className="grid gap-1">
              <h3 className="flex h-6 items-center gap-1.5 px-1 font-medium text-muted-foreground text-xs">
                <ChatStateDot
                  state={state}
                  chat={entries.find(({ chat }) => isChatRunning(chat))?.chat ?? entries[0]?.chat}
                />
                <span>
                  {state === "working"
                    ? gt`In progress`
                    : state === "idle"
                      ? gt`Other open chats`
                      : messages(CHAT_STATE_LABELS[state])}
                </span>
                <span className="font-normal tabular-nums">{entries.length}</span>
              </h3>
              <ul className="grid gap-1">{entries.map(renderChat)}</ul>
            </section>
          ))}
        </div>
      ) : null}

      {otherWork.length > 0 ? (
        <section
          className={
            agentWork.length > 0 ? "grid gap-1.5 border-border/50 border-t pt-3" : "grid gap-1.5"
          }
        >
          <div className="flex items-center justify-between px-1">
            <h3 className="font-medium text-2xs uppercase tracking-wider text-muted-foreground">
              <T>Other project chats</T>
            </h3>
            <span className="text-muted-foreground text-xs tabular-nums">{otherWork.length}</span>
          </div>
          <ul className="grid gap-1">{otherWork.map(renderChat)}</ul>
        </section>
      ) : null}
      {filter !== "needs-you" && (settled.length > 0 || olderAgentCount > 0) ? (
        <SettledAgents threadRef={threadRef} agents={settled} olderAgentCount={olderAgentCount} />
      ) : null}
    </div>
  );
}

function SettledAgents({
  threadRef,
  agents,
  olderAgentCount,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly agents: readonly OrchestratorAgent[];
  readonly olderAgentCount: number;
}) {
  const gt = useGT();
  return (
    <details className="border-border/50 border-t px-1 pt-2 text-xs">
      <summary className="cursor-pointer text-muted-foreground">
        <T>Finished agents</T>{" "}
        <span className="tabular-nums">
          {olderAgentCount > 0
            ? gt`${{ listed: agents.length }} of ${{ total: agents.length + olderAgentCount }}`
            : agents.length}
        </span>
      </summary>
      {agents.length > 0 ? (
        <ul className="mt-1 grid gap-0.5">
          {agents.map((agent) => (
            <li key={agent.threadId}>
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(
                  scopeThreadRef(threadRef.environmentId, agent.threadId),
                )}
                onClick={(event) =>
                  openOrchestratorChatLink(
                    event,
                    threadRef,
                    scopeThreadRef(threadRef.environmentId, agent.threadId),
                  )
                }
                className="block truncate rounded-sm px-1 py-1.5 text-sm hover:bg-accent/50"
                dir="auto"
              >
                {agent.title}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-2 text-muted-foreground">
        <T>
          Chats can finish automatically after inactivity or when a pull request closes or merges.
          You can reopen a chat from its conversation.
        </T>
      </p>
      {olderAgentCount > 0 ? (
        <p className="mt-2 text-muted-foreground">
          <T>Look for older chats in the sidebar. Sidebar filters apply there.</T>
        </p>
      ) : null}
    </details>
  );
}
