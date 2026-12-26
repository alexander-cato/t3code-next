import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { projectStandingKey } from "@t3tools/client-runtime/orchestrator-presentation";
import {
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
} from "@t3tools/contracts/orchestrators";
import { isListedThreadLineage, linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import { type ScopedProjectRef, type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";

import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  globalOrchestratorHostsAtom,
  orchestratorEnvironment,
  useCanReadProjectTasks,
  useCanSetOrchestratorAgent,
  useOrchestratorOwner,
  useOrchestratorsSupported,
} from "../../state/orchestrators";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { ORCHESTRATOR_SYMBOL } from "./projectStatus";
import { useSetOrchestratorExpanded } from "./useOrchestratorList";

/** Prevent two taps opening a chat twice before the list updates. */
const opening = new Set<string>();

/** The orchestrator chat, created the first time. Null when busy or after an alert. */
function useEnsureOrchestrator() {
  const gt = useGT();
  const m = useMessages();
  const open = useAtomCommand(orchestratorEnvironment.open, { reportFailure: false });
  return async (project: ScopedProjectRef, global = false): Promise<ThreadId | null> => {
    const { environmentId, projectId } = project;
    const arrangement = appAtomRegistry.get(orchestratorEnvironment.arrangementAtom);
    const existing = global
      ? arrangement.globalByEnvironmentId.get(environmentId)
      : arrangement.orchestrators.find(
          (orchestrator) =>
            orchestrator.environmentId === environmentId && orchestrator.projectId === projectId,
        );
    if (existing) return existing.threadId;
    if (global && existing === undefined) return null;
    if (!appAtomRegistry.get(orchestratorEnvironment.open.permissionAtom(environmentId)))
      return null;
    const key = global ? `global:${environmentId}` : projectStandingKey(project);
    if (opening.has(key)) return null;
    opening.add(key);
    const opened = await open({
      environmentId,
      input: { projectId, ...(global ? { global: true } : {}) },
    });
    opening.delete(key);
    if (opened._tag === "Success") return opened.value.threadId;
    if (!isAtomCommandInterrupted(opened)) {
      Dialog.alert(
        gt`Could not open the orchestrator`,
        errorDisplayMessage(squashAtomCommandFailure(opened), m) ?? gt`Try again.`,
      );
    }
    return null;
  };
}

export function useOpenOrchestrator() {
  const ensure = useEnsureOrchestrator();
  const selectDetail = useSelectWorkspaceDetail();
  return async (project: ScopedProjectRef, known: ThreadId | null = null, global = false) => {
    // Not awaited when the chat is known, so a tap navigates in the same frame.
    const threadId = known ?? (await ensure(project, global));
    if (threadId === null) return;
    selectDetail({ name: "Thread", params: { environmentId: project.environmentId, threadId } });
  };
}

/** Hands a chat to its project's orchestrator, or takes it back from whichever one has it. */
export function useSetOrchestratorAgent() {
  const gt = useGT();
  const m = useMessages();
  const ensure = useEnsureOrchestrator();
  const setAgent = useAtomCommand(orchestratorEnvironment.setAgent, { reportFailure: false });
  const setExpanded = useSetOrchestratorExpanded();
  const apply = async (
    thread: ScopedThreadRef,
    orchestratorThreadId: ThreadId | null,
    queuedOnly?: true,
  ) => {
    const { environmentId, threadId } = thread;
    const result = await setAgent({
      environmentId,
      input: { threadId, orchestratorThreadId, ...(queuedOnly ? { queuedOnly } : {}) },
    });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        orchestratorThreadId === null ? gt`Could not remove the chat` : gt`Could not add the chat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
    return false;
  };
  return {
    add: async (thread: ScopedThreadRef, projectId: ScopedProjectRef["projectId"]) => {
      const project = { environmentId: thread.environmentId, projectId };
      const orchestratorThreadId = await ensure(project);
      // The chat leaves the thread list, so show where it went.
      if (orchestratorThreadId !== null && (await apply(thread, orchestratorThreadId)))
        setExpanded(project, true);
    },
    remove: (thread: ScopedThreadRef) => apply(thread, null),
    cancelLaunch: (thread: ScopedThreadRef) => apply(thread, null, true),
  };
}

/** Subagents, side chats, workflow steps, orchestrators and a limited link's chats cannot be agents. */
export function canBeAgent(
  thread: Pick<
    EnvironmentThreadShell,
    "id" | "lineage" | "delegatedFrom" | "linkOrigin" | "archivedAt"
  >,
) {
  return (
    thread.archivedAt === null &&
    thread.delegatedFrom == null &&
    (thread.linkOrigin == null || !linkOriginIsFenced(thread.linkOrigin)) &&
    isListedThreadLineage(thread.lineage) &&
    !isOrchestratorThreadId(thread.id)
  );
}

const hasOrchestrator = (project: EnvironmentProject | null) =>
  project !== null && !project.isScratch && project.archivedAt == null;

/** "Add to orchestrator" or "Remove from orchestrator", or null where a chat has neither. */
function useOrchestratorAgentToggle(
  thread: EnvironmentThreadShell | null,
  project: EnvironmentProject | null,
) {
  const gt = useGT();
  const ref = thread && { environmentId: thread.environmentId, threadId: thread.id };
  const owned = useOrchestratorOwner(ref) !== null;
  const canSet = useCanSetOrchestratorAgent(thread?.environmentId ?? null);
  const setAgent = useSetOrchestratorAgent();
  if (thread === null || ref === null || !canSet) return null;
  if (owned) {
    return { title: gt`Remove from orchestrator`, run: () => void setAgent.remove(ref) };
  }
  if (!canBeAgent(thread) || !hasOrchestrator(project)) return null;
  return {
    title: gt`Add to orchestrator`,
    run: () => void setAgent.add(ref, thread.projectId),
  };
}

/** The thread row menu's orchestrator item and its handler. */
export function useOrchestratorThreadMenu(
  thread: EnvironmentThreadShell,
  project: EnvironmentProject | null,
) {
  const toggle = useOrchestratorAgentToggle(thread, project);
  const items: MenuAction[] =
    toggle === null
      ? []
      : [{ id: "orchestrator-agent", title: toggle.title, image: ORCHESTRATOR_SYMBOL }];
  const onAction = (event: string) => {
    if (event === "orchestrator-agent") toggle?.run();
  };
  return { items, onAction };
}

export interface OrchestratorHeaderControls {
  /** The project first: a phone has room for one short title, and it says where you are. */
  readonly title?: string;
  readonly subtitle?: string;
  readonly action?: AppBarAction;
  readonly tasksAction?: AppBarAction;
  readonly tasksProject?: ScopedProjectRef;
  readonly pullRequestsAction?: AppBarAction;
  readonly menu?: AppBarMenu;
}

/** The thread bar of a project's orchestrator opens its chats; other chats get a way to it. */
export function useOrchestratorHeaderControls(
  thread: EnvironmentThreadShell | null,
  project: EnvironmentProject | null,
): OrchestratorHeaderControls {
  const gt = useGT();
  const navigation = useNavigation();
  const supported = useOrchestratorsSupported(thread?.environmentId ?? null);
  const canReadTasks = useCanReadProjectTasks(thread?.environmentId ?? null);
  const owner = useOrchestratorOwner(
    thread && { environmentId: thread.environmentId, threadId: thread.id },
  );
  const toggle = useOrchestratorAgentToggle(thread, project);
  const openOrchestrator = useOpenOrchestrator();
  const globalHost = useAtomValue(
    globalOrchestratorHostsAtom,
    (hosts) => thread && hosts.get(thread.environmentId),
  );
  if (thread === null || !supported) return {};
  const { environmentId, id: threadId } = thread;
  const shared = { icon: ORCHESTRATOR_SYMBOL, separateBackground: false };
  const tasksProject = { environmentId, projectId: owner?.projectId ?? thread.projectId };
  const tasks =
    canReadTasks && !isGlobalOrchestratorThreadId(threadId)
      ? {
          tasksProject,
          tasksAction: {
            icon: "checklist" as const,
            separateBackground: false,
            accessibilityLabel: gt`Work`,
            onPress: () => navigation.navigate("ProjectTasks", tasksProject),
          },
        }
      : {};
  if (isOrchestratorThreadId(threadId)) {
    const global = isGlobalOrchestratorThreadId(threadId);
    return {
      title: global ? gt`Global orchestrator` : (project?.title ?? thread.title),
      subtitle: global ? gt`All projects` : gt`Orchestrator`,
      ...(canReadTasks && !global ? { tasksProject } : {}),
      ...(!global
        ? {
            pullRequestsAction: {
              icon: PullRequestGlyph.pullRequest,
              separateBackground: false,
              accessibilityLabel: gt`Project pull requests`,
              onPress: () =>
                navigation.navigate("ProjectPullRequests", { environmentId, threadId }),
            },
          }
        : {}),
      ...(thread.archivedAt === null
        ? {
            action: {
              ...shared,
              accessibilityLabel: gt`Work`,
              onPress: () => navigation.navigate("ThreadOrchestrator", { environmentId, threadId }),
            },
          }
        : {}),
    };
  }
  const showProject = owner !== null || hasOrchestrator(project);
  if (!showProject && !globalHost) return tasks;
  return {
    ...tasks,
    menu: {
      ...shared,
      title: gt`Orchestrator`,
      items: [
        ...(showProject
          ? [
              {
                id: "orchestrator-open",
                title: gt`Open orchestrator`,
                icon: "bubble.left",
                onPress: () =>
                  void openOrchestrator(
                    { environmentId, projectId: owner?.projectId ?? thread.projectId },
                    owner?.threadId,
                  ),
              },
            ]
          : []),
        ...(globalHost
          ? [
              {
                id: "global-orchestrator-open",
                title: gt`Global orchestrator`,
                icon: "globe",
                onPress: () =>
                  void openOrchestrator({ environmentId, projectId: globalHost.id }, null, true),
              },
            ]
          : []),
        ...(toggle === null
          ? []
          : [
              {
                id: "orchestrator-agent",
                title: toggle.title,
                icon: owner === null ? "plus" : "xmark",
                onPress: toggle.run,
              },
            ]),
      ],
    },
  };
}
