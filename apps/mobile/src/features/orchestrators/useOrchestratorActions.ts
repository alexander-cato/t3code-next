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
  isListedThreadLineage,
  isOrchestratorThreadId,
  linkOriginIsFenced,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  orchestratorEnvironment,
  useCanSetOrchestratorAgent,
  useOrchestratorOwner,
  useOrchestratorsSupported,
} from "../../state/orchestrators";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { ORCHESTRATOR_SYMBOL } from "./projectStatus";
import { useSetOrchestratorExpanded } from "./useOrchestratorList";

/** Projects whose first chat is being created, so a second tap does not open it twice. */
const opening = new Set<string>();

/** A project's orchestrator chat, created the first time. Null when busy or after an alert. */
function useEnsureOrchestrator() {
  const gt = useGT();
  const m = useMessages();
  const open = useAtomCommand(orchestratorEnvironment.open, { reportFailure: false });
  return async (project: ScopedProjectRef): Promise<ThreadId | null> => {
    const { environmentId, projectId } = project;
    const existing = appAtomRegistry
      .get(orchestratorEnvironment.arrangementAtom)
      .orchestrators.find(
        (orchestrator) =>
          orchestrator.environmentId === environmentId && orchestrator.projectId === projectId,
      );
    if (existing) return existing.threadId;
    const key = projectStandingKey(project);
    if (opening.has(key)) return null;
    opening.add(key);
    const opened = await open({ environmentId, input: { projectId } });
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
  return async (project: ScopedProjectRef, known: ThreadId | null = null) => {
    // Not awaited when the chat is known, so a tap navigates in the same frame.
    const threadId = known ?? (await ensure(project));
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
  const apply = async (thread: ScopedThreadRef, orchestratorThreadId: ThreadId | null) => {
    const { environmentId, threadId } = thread;
    const result = await setAgent({ environmentId, input: { threadId, orchestratorThreadId } });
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
  const owner = useOrchestratorOwner(
    thread && { environmentId: thread.environmentId, threadId: thread.id },
  );
  const toggle = useOrchestratorAgentToggle(thread, project);
  const openOrchestrator = useOpenOrchestrator();
  if (thread === null || !supported) return {};
  const { environmentId, id: threadId } = thread;
  const shared = { icon: ORCHESTRATOR_SYMBOL, separateBackground: false };
  if (isOrchestratorThreadId(threadId)) {
    return {
      title: project?.title ?? thread.title,
      subtitle: gt`Orchestrator`,
      pullRequestsAction: {
        icon: PullRequestGlyph.pullRequest,
        separateBackground: false,
        accessibilityLabel: gt`Project pull requests`,
        onPress: () => navigation.navigate("ProjectPullRequests", { environmentId, threadId }),
      },
      ...(thread.archivedAt === null
        ? {
            action: {
              ...shared,
              accessibilityLabel: gt`Chats and context`,
              onPress: () => navigation.navigate("ThreadOrchestrator", { environmentId, threadId }),
            },
          }
        : {}),
    };
  }
  if (owner === null && !hasOrchestrator(project)) return {};
  return {
    menu: {
      ...shared,
      title: gt`Orchestrator`,
      items: [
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
