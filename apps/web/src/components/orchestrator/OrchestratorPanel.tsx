import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectStandingKey } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useThreadActions } from "../../hooks/useThreadActions";
import { setOrchestratorAgents } from "../../orchestratorActions";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useOrchestratorShells,
  useProjectStandings,
} from "../../state/orchestrators";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { OPEN_CHAT_STATES } from "../sidebar/SidebarOrchestrators.logic";
import { canBeOrchestratorAgent } from "../threadOrchestratorMenu.logic";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { CHAT_STATE_LABELS, ChatStateDot, OrchestratorChatCard } from "./OrchestratorChats";
import { OrchestratorContext } from "./OrchestratorContext";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { partitionOrchestratorChats } from "./orchestratorWorkspace.logic";

/** The right panel of an orchestrator's chat: its project's chats and the files agents share. */
export function OrchestratorPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const view = useOrchestratorPanelStore((state) => state.viewByThreadKey[key] ?? "chats");
  const listed = useOrchestratorShells(threadRef) !== null;
  const shell = useQuietThreadShell(threadRef);
  const archived = shell?.archivedAt != null;
  const standings = useProjectStandings();
  const standing = shell?.projectId
    ? standings.get(
        projectStandingKey({ environmentId: threadRef.environmentId, projectId: shell.projectId }),
      )
    : undefined;
  const totalOpenCount = standing
    ? OPEN_CHAT_STATES.reduce((sum, state) => sum + standing.chats[state].length, 0)
    : 0;
  const needsYouCount = standing?.chats["needs-you"].length ?? 0;

  if (!listed) {
    return (
      <p className="p-6 text-center text-muted-foreground text-sm">
        {archived
          ? gt`This orchestrator is archived. Open the project's current one from the sidebar.`
          : gt`Chats show here once this environment is connected.`}
      </p>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-border/60 border-b p-2">
        <ToggleGroup
          aria-label={gt`Orchestrator section`}
          className="w-full *:flex-1"
          value={[view]}
          onValueChange={([next]) => {
            if (next === "chats" || next === "context") {
              useOrchestratorPanelStore.getState().setView(threadRef, next);
            }
          }}
        >
          <Toggle value="chats">
            <span className="inline-flex items-center gap-1.5">
              <span>
                <T>Chats</T>
              </span>
              {totalOpenCount > 0 ? (
                <span className="text-muted-foreground tabular-nums">{totalOpenCount}</span>
              ) : null}
              {needsYouCount > 0 ? (
                <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
              ) : null}
            </span>
          </Toggle>
          <Toggle value="context">
            {gt({ context: "folder of files an orchestrator shares with its agents" })`Context`}
          </Toggle>
        </ToggleGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {view === "chats" ? (
          <ProjectChats threadRef={threadRef} />
        ) : (
          <OrchestratorContext key={key} threadRef={threadRef} />
        )}
      </div>
    </div>
  );
}

function ProjectChats({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = threadRef;
  const projectId = useQuietThreadShell(threadRef)?.projectId;
  const standings = useProjectStandings();
  const { ownerByThreadKey, ownedThreadTitleByKey } = useOrchestratorArrangement();
  const projects = useProjects();
  const { settleThread } = useThreadActions();
  const canSetAgent = useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId));
  const canSettle = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const key = threadKey(threadRef);
  const filter = useOrchestratorPanelStore((state) => state.filterByThreadKey[key] ?? "all");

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

  const chats = projectId && standings.get(projectStandingKey({ environmentId, projectId }))?.chats;
  if (!chats || OPEN_CHAT_STATES.every((state) => chats[state].length === 0)) {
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

  const { agentGroups, otherChats, counts } = partitionOrchestratorChats(chats, isAgent, filter);
  const showFilterBar = counts.agents > 0 || counts.needsYou > 0;
  const showNeedsYouFilter = counts.needsYou > 0 || filter === "needs-you";

  const projectTitleFor = (chatProjectId: typeof projectId) =>
    chatProjectId === projectId
      ? undefined
      : projects.find(
          (project) => project.environmentId === environmentId && project.id === chatProjectId,
        )?.title;

  return (
    <div className="grid grid-cols-1 gap-3 p-2.5">
      {showFilterBar ? (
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
          <Toggle variant="pill" size="xs" value="agents">
            <span>
              {gt({ context: "filter showing chats managed by the orchestrator" })`Agents`}
            </span>
            <span className="text-muted-foreground text-xs tabular-nums">{counts.agents}</span>
          </Toggle>
          {showNeedsYouFilter ? (
            <Toggle variant="pill" size="xs" value="needs-you">
              <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
              <span>{messages(CHAT_STATE_LABELS["needs-you"])}</span>
              <span className="text-muted-foreground text-xs tabular-nums">{counts.needsYou}</span>
            </Toggle>
          ) : null}
        </ToggleGroup>
      ) : null}

      {agentGroups.length === 0 && otherChats.length === 0 ? (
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

      {agentGroups.length > 0 ? (
        <div className="grid gap-3">
          {otherChats.length > 0 ? (
            <div className="flex items-center justify-between px-1">
              <span className="font-medium text-2xs uppercase tracking-wider text-muted-foreground">
                <T>Orchestrator agents</T>
              </span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {agentGroups.reduce((sum, group) => sum + group.entries.length, 0)}
              </span>
            </div>
          ) : null}
          {agentGroups.map(({ state, entries }) => (
            <section key={state} className="grid gap-1">
              <h3 className="flex h-6 items-center gap-1.5 px-1 font-medium text-muted-foreground text-xs">
                <ChatStateDot state={state} />
                <span>{messages(CHAT_STATE_LABELS[state])}</span>
                <span className="font-normal tabular-nums">{entries.length}</span>
              </h3>
              <ul className="grid gap-1">
                {entries.map(({ chat }) => {
                  const ref = scopeThreadRef(environmentId, chat.id);
                  return (
                    <li key={chat.id}>
                      <OrchestratorChatCard
                        hostRef={threadRef}
                        chat={chat}
                        state={state}
                        isAgent
                        ownerTitle={ownedThreadTitleByKey.get(threadKey(ref)) ?? null}
                        otherProjectTitle={projectTitleFor(chat.projectId)}
                        canSettle={canSettle}
                        canToggleAgent={canSetAgent}
                        onSettle={() => void handleSettle(ref)}
                        onToggleAgent={() =>
                          void setOrchestratorAgents([{ ref, orchestratorThreadId: null }])
                        }
                      />
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : null}

      {otherChats.length > 0 ? (
        <section
          className={
            agentGroups.length > 0 ? "grid gap-1.5 border-border/50 border-t pt-3" : "grid gap-1.5"
          }
        >
          <div className="flex items-center justify-between px-1">
            <h3 className="font-medium text-2xs uppercase tracking-wider text-muted-foreground">
              <T>Other project chats</T>
            </h3>
            <span className="text-muted-foreground text-xs tabular-nums">{otherChats.length}</span>
          </div>
          <ul className="grid gap-1">
            {otherChats.map(({ chat, state }) => {
              const ref = scopeThreadRef(environmentId, chat.id);
              const eligible = canSetAgent && canBeOrchestratorAgent(chat);
              return (
                <li key={chat.id}>
                  <OrchestratorChatCard
                    hostRef={threadRef}
                    chat={chat}
                    state={state}
                    isAgent={false}
                    ownerTitle={ownedThreadTitleByKey.get(threadKey(ref)) ?? null}
                    canSettle={canSettle}
                    canToggleAgent={eligible}
                    onSettle={() => void handleSettle(ref)}
                    onToggleAgent={
                      eligible
                        ? () =>
                            void setOrchestratorAgents([
                              { ref, orchestratorThreadId: threadRef.threadId },
                            ])
                        : undefined
                    }
                  />
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
