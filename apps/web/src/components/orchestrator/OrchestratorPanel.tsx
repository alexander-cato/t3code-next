import type { ReactNode } from "react";
import ProjectTasksPanel from "./ProjectTasksPanel";
import { useAtom } from "@effect/atom-react";
import { environmentThreadDetails } from "../../state/threads";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATOR_WORK_LABELS,
  orchestratorHubChats,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  isGlobalOrchestratorThreadId,
  type OrchestratorAgent,
} from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { useQuietThreadShell } from "../../state/entities";
import {
  useOrchestrator,
  useOrchestratorArrangement,
  useStandingHost,
  useProjectStandings,
} from "../../state/orchestrators";
import { useEnvironmentShellStatus } from "../../state/shell";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { OPEN_CHAT_STATES } from "../sidebar/SidebarOrchestrators.logic";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ManagedChat, openOrchestratorChatLink, useManagedChatActions } from "./OrchestratorChats";
import { OrchestratorContext } from "./OrchestratorContext";
import { useOrchestratorPanelStore } from "./orchestratorPanelStore";
import { OrchestratorQueue } from "./OrchestratorQueue";
import { OrchestratorWork, WorkDependencies } from "./OrchestratorWork";

/** The right panel of an orchestrator's chat: its project's chats and the files agents share. */
export function OrchestratorPanel({
  threadRef,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const key = threadKey(threadRef);
  const global = isGlobalOrchestratorThreadId(threadRef.threadId);
  const hasWork = useOrchestratorArrangement().globalByEnvironmentId.has(threadRef.environmentId);
  const selected = useOrchestratorPanelStore((state) => state.viewByThreadKey[key]);
  const view = selected ?? "work";
  const messages = useMessages();
  const orchestrator = useOrchestrator(threadRef);
  const shell = useQuietThreadShell(threadRef);
  const archived = shell?.archivedAt != null;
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
            if (next === "work" || next === "history" || next === "context")
              useOrchestratorPanelStore.getState().setView(threadRef, next);
          }}
        >
          <Toggle value="work">{gt({ context: "current orchestrator tasks" })`Work`}</Toggle>
          {hasWork ? (
            <Toggle value="history">{messages(ORCHESTRATOR_WORK_LABELS.history)}</Toggle>
          ) : null}
          <Toggle value="context">
            {gt({ context: "folder of files an orchestrator shares with its agents" })`Context`}
          </Toggle>
        </ToggleGroup>
      </div>
      {view === "context" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <OrchestratorContext key={key} threadRef={threadRef} />
        </div>
      ) : view === "history" || global ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {view === "work" ? children : null}
          <OrchestratorWork key={key} threadRef={threadRef} history={view === "history"} />
        </div>
      ) : hasWork ? (
        <ProjectTasksPanel
          threadRef={threadRef}
          projectRef={{ environmentId: threadRef.environmentId, projectId: orchestrator.projectId }}
          footer={<WorkSettings threadRef={threadRef} />}
        >
          {children}
        </ProjectTasksPanel>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {children}
          <OrchestratorQueue threadRef={threadRef} />
          <LegacyChats threadRef={threadRef} />
        </div>
      )}
    </div>
  );
}

function WorkSettings({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const [show, setShow] = useAtom(environmentThreadDetails.showOrchestratorActivityAtom(threadRef));
  return (
    <>
      <OrchestratorQueue threadRef={threadRef} limitOnly />
      <Button variant="ghost-muted" size="sm" onClick={() => setShow(!show)}>
        {show ? gt`Hide background activity` : gt`Show background activity`}
      </Button>
    </>
  );
}

function LegacyChats({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const live = useEnvironmentShellStatus(threadRef.environmentId) === "live";
  const actions = useManagedChatActions(threadRef.environmentId, live);
  const shell = useQuietThreadShell(threadRef);
  const standings = useProjectStandings();
  const standing = shell
    ? standings.get(
        projectStandingKey({ environmentId: threadRef.environmentId, projectId: shell.projectId }),
      )
    : undefined;
  const orchestrator = useOrchestrator(threadRef);
  const assignments = new Map(
    orchestrator?.agents.map(({ threadId, task }) => [threadId, task] as const),
  );
  const { standingHost } = useStandingHost(threadRef, shell);
  const chats = orchestratorHubChats(
    standing,
    standingHost,
    useEnvironmentScope(threadRef.environmentId, AuthSourceControlWriteScope),
  );
  return (
    <>
      {OPEN_CHAT_STATES.flatMap((state) =>
        chats[state].map((chat) => {
          const task = assignments.get(chat.id);
          return (
            <ManagedChat
              key={chat.id}
              actions={actions}
              threadRef={threadRef}
              chat={chat}
              state={state}
              leadRef={threadRef}
            >
              {task ? (
                <WorkDependencies
                  hostRef={threadRef}
                  environmentId={threadRef.environmentId}
                  threadId={chat.id}
                  task={task}
                />
              ) : null}
            </ManagedChat>
          );
        }),
      )}
      {orchestrator && (
        <SettledAgents
          threadRef={threadRef}
          agents={orchestrator.agents.filter((agent) => agent.settled)}
          olderAgentCount={orchestrator.olderAgentCount ?? 0}
        />
      )}
    </>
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
