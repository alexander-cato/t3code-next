import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectStandingKey } from "@t3tools/client-runtime/orchestrator-presentation";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { MinusIcon, PlusIcon } from "lucide-react";
import { Activity, useState } from "react";

import { setOrchestratorAgents } from "../../orchestratorActions";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import {
  orchestratorEnvironment,
  useOrchestratorArrangement,
  useOrchestratorShells,
  useProjectStandings,
} from "../../state/orchestrators";
import { OPEN_CHAT_STATES } from "../sidebar/SidebarOrchestrators.logic";
import { canBeOrchestratorAgent } from "../threadOrchestratorMenu.logic";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { CHAT_STATE_LABELS, OrchestratorChatLink } from "./OrchestratorChats";
import { OrchestratorContext } from "./OrchestratorContext";

/** The right panel of an orchestrator's chat: its project's chats and the files agents share. */
export function OrchestratorPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const [view, setView] = useState<"chats" | "context">("chats");
  const listed = useOrchestratorShells(threadRef) !== null;
  const archived = useQuietThreadShell(threadRef)?.archivedAt != null;
  if (!listed) {
    return (
      <p className="p-6 text-center text-muted-foreground text-sm">
        {archived
          ? gt("This orchestrator is archived. Open the project's current one from the sidebar.")
          : gt("Chats show here once this environment is connected.")}
      </p>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-border/60 border-b p-2">
        <ToggleGroup
          aria-label={gt("Orchestrator section")}
          className="w-full *:flex-1"
          value={[view]}
          onValueChange={([next]) => {
            if (next === "chats" || next === "context") setView(next);
          }}
        >
          <Toggle value="chats">
            <T>Chats</T>
          </Toggle>
          <Toggle value="context">
            {gt("Context", { $context: "folder of files an orchestrator shares with its agents" })}
          </Toggle>
        </ToggleGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {view === "chats" ? <ProjectChats threadRef={threadRef} /> : null}
        {/* Hidden, not unmounted, so a file keeps its unsaved edits. */}
        <Activity mode={view === "context" ? "visible" : "hidden"}>
          <OrchestratorContext key={threadKey(threadRef)} threadRef={threadRef} />
        </Activity>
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
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const projects = useProjects();
  const canSetAgent = useAtomValue(orchestratorEnvironment.setAgent.permissionAtom(environmentId));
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
  return (
    <div className="grid grid-cols-1 gap-4 p-2">
      {OPEN_CHAT_STATES.map((state) =>
        chats[state].length === 0 ? null : (
          <section key={state}>
            <h3 className="flex h-7 items-center gap-1.5 px-2 font-medium text-muted-foreground text-xs">
              {messages(CHAT_STATE_LABELS[state])}
              <span className="font-normal tabular-nums">{chats[state].length}</span>
            </h3>
            <ul>
              {chats[state].map((chat) => {
                const ref = scopeThreadRef(environmentId, chat.id);
                const isAgent =
                  ownerByThreadKey.get(threadKey(ref))?.threadId === threadRef.threadId;
                const otherProject =
                  chat.projectId === projectId
                    ? undefined
                    : projects.find(
                        (project) =>
                          project.environmentId === environmentId && project.id === chat.projectId,
                      )?.title;
                const actionLabel = isAgent
                  ? gt("Remove from orchestrator")
                  : gt("Add to orchestrator");
                return (
                  <li key={chat.id} className="flex items-center gap-0.5">
                    <OrchestratorChatLink
                      hostRef={threadRef}
                      chat={chat}
                      state={state}
                      detail={
                        isAgent
                          ? otherProject
                            ? gt("Agent in {project}", { project: otherProject })
                            : gt("Agent", { $context: "a chat that works for the orchestrator" })
                          : null
                      }
                    />
                    {canSetAgent && (isAgent || canBeOrchestratorAgent(chat)) ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        title={actionLabel}
                        aria-label={`${actionLabel}: ${chat.title}`}
                        onClick={() =>
                          void setOrchestratorAgents([
                            { ref, orchestratorThreadId: isAgent ? null : threadRef.threadId },
                          ])
                        }
                      >
                        {isAgent ? <MinusIcon /> : <PlusIcon />}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}
