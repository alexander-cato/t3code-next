import type { ReactNode } from "react";
import ProjectTasksPanel from "./ProjectTasksPanel";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { environmentThreadDetails } from "../../state/threads";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  orchestratorHubChats,
  projectStandingKey,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  isGlobalOrchestratorThreadId,
  ORCHESTRATOR_MAX_AGENT_LIMIT,
  type OrchestratorAgent,
} from "@t3tools/contracts/orchestrators";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ChevronLeftIcon,
  EllipsisIcon,
  FolderIcon,
  HistoryIcon,
  MinusIcon,
  PlusIcon,
} from "lucide-react";

import { setOrchestratorAgentLimit } from "../../orchestratorActions";

import { useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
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
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { GlobalWork } from "./GlobalWork";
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
  const projectRef = { environmentId: threadRef.environmentId, projectId: orchestrator.projectId };
  const back = () => useOrchestratorPanelStore.getState().setView(threadRef, "work");
  const menu = <WorkMenu threadRef={threadRef} history={hasWork} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {view === "context" ? (
        <>
          <BackHeader
            title={gt({ context: "files an orchestrator shares with its agents" })`Shared files`}
            onBack={back}
          />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <OrchestratorContext key={key} threadRef={threadRef} />
          </div>
        </>
      ) : view === "history" && hasWork ? (
        <>
          <BackHeader title={gt`Finished work and history`} onBack={back} />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <OrchestratorWork key={key} threadRef={threadRef} />
          </div>
        </>
      ) : hasWork && global ? (
        <GlobalWork threadRef={threadRef} menu={menu}>
          {children}
        </GlobalWork>
      ) : hasWork ? (
        <ProjectTasksPanel threadRef={threadRef} projectRef={projectRef} menu={menu}>
          {children}
        </ProjectTasksPanel>
      ) : (
        <>
          <div className="flex items-center justify-end border-border/60 border-b p-2">{menu}</div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {children}
            <OrchestratorQueue threadRef={threadRef} />
            <LegacyChats threadRef={threadRef} />
          </div>
        </>
      )}
    </div>
  );
}

/** History and the shared files are one step away from Work, and one step back. */
function BackHeader({ title, onBack }: { readonly title: string; readonly onBack: () => void }) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-1 border-border/60 border-b p-2">
      <Button
        size="xs"
        variant="ghost-muted"
        aria-label={gt`Back to Work`}
        onClick={onBack}
        // The header replaces the one that held the menu, so focus continues from here.
        autoFocus
      >
        <ChevronLeftIcon aria-hidden className="rtl:rotate-180" />
        {gt({ context: "current orchestrator tasks" })`Work`}
      </Button>
      <h3 dir="auto" className="min-w-0 flex-1 truncate font-medium text-sm">
        {title}
      </h3>
    </div>
  );
}

/** What used to be tabs and a footer: the other two views, and how the orchestrator runs. */
function WorkMenu({
  threadRef,
  history,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly history: boolean;
}) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const [show, setShow] = useAtom(environmentThreadDetails.showOrchestratorActivityAtom(threadRef));
  const limit = useOrchestrator(threadRef)?.agentLimit;
  const live = useEnvironmentShellStatus(environmentId) === "live";
  const canSetLimit =
    useAtomValue(orchestratorEnvironment.setAgentLimit.permissionAtom(environmentId)) && live;
  const setView = (view: "history" | "context") =>
    useOrchestratorPanelStore.getState().setView(threadRef, view);
  return (
    <Menu>
      <MenuTrigger
        aria-label={gt`Work options`}
        render={<Button size="icon-xs" variant="ghost-muted" />}
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" className="min-w-60">
        {history ? (
          <MenuItem onClick={() => setView("history")}>
            <HistoryIcon aria-hidden />
            {gt`Finished work and history`}
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => setView("context")}>
          <FolderIcon aria-hidden />
          {gt({ context: "files an orchestrator shares with its agents" })`Shared files`}
          <MenuItemDetail>
            {gt({ context: "folder of files an orchestrator shares with its agents" })`Context`}
          </MenuItemDetail>
        </MenuItem>
        <MenuSeparator />
        {limit === undefined || isGlobalOrchestratorThreadId(threadRef.threadId) ? null : (
          <div
            role="group"
            aria-label={gt`Agents at once`}
            className="flex items-center gap-1 ps-2"
          >
            <span className="min-w-0 flex-1 text-sm">{gt`Agents at once`}</span>
            <MenuItem
              aria-label={gt`Fewer agents at once`}
              disabled={!canSetLimit || limit <= 1}
              closeOnClick={false}
              onClick={() => void setOrchestratorAgentLimit(threadRef, limit - 1)}
            >
              <MinusIcon aria-hidden />
            </MenuItem>
            <span aria-live="polite" className="min-w-5 text-center text-sm tabular-nums">
              {limit}
            </span>
            <MenuItem
              aria-label={gt`More agents at once`}
              disabled={!canSetLimit || limit >= ORCHESTRATOR_MAX_AGENT_LIMIT}
              closeOnClick={false}
              onClick={() => void setOrchestratorAgentLimit(threadRef, limit + 1)}
            >
              <PlusIcon aria-hidden />
            </MenuItem>
          </div>
        )}
        <MenuCheckboxItem
          variant="switch"
          checked={show}
          closeOnClick={false}
          onCheckedChange={(next) => setShow(next)}
        >
          {gt`Show background activity`}
        </MenuCheckboxItem>
      </MenuPopup>
    </Menu>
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
