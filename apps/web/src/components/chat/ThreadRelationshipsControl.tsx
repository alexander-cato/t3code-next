import { openWork } from "~/components/orchestrator/orchestratorPanelStore";
import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import {
  orchestratorChatStatus,
  orchestratorChatStatusLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { PendingSubagentRequest } from "@t3tools/client-runtime/state/models";
import { deriveProviderSubagentStatus } from "@t3tools/client-runtime/state/thread-execution";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  threadRelationshipRowStatus,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  type ThreadRelationshipEdge,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  partitionProjectionSubagents,
  selectLatestRemoteSubagents,
  type RemoteSubagent,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import { NodeId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  canStopNativeSubagent,
  isProviderNativeSubagentThread,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BotIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  SquareIcon,
  UnplugIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { readLinkedThreadOpen, useLinkedThreadOpener } from "../../state/linkedThreadView";
import {
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShellSelector,
  useThreadOutline,
  useThreadRelationshipShells,
  useReopenedRemoteTasks,
  useRemoteSubagentTitles,
  useSubagentUserRequests,
  useThreadRunRequestedAt,
  useHiddenThreadKeys,
  useAnyEnvironmentHiding,
  useSubagentChildShellsComplete,
  useThreadHasSubagents,
} from "../../state/entities";
import {
  useEnvironmentLabel,
  useEnvironmentProvidersIgnoringCheckedAt,
} from "../../state/environments";
import { useOrchestrator, useOrchestratorShells } from "../../state/orchestrators";
import { serverEnvironment } from "../../state/server";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
} from "../../providerInstances";
import { threadEnvironment } from "../../state/threads";
import { orchestrationEnvironment, threadTitlesRead } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { ThreadLineageWorkflowRow } from "./ThreadLineageWorkflowRow";
import {
  delegatedRowGroup,
  orderSubagentRows,
  reconcileProjectedSubagent,
  workerRowGroup,
} from "./threadSubagentsPanel.logic";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import {
  isWorkSurface,
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  withoutConversationSurfaces,
} from "../../rightPanelStore";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { Spinner } from "../ui/spinner";
import { textDirection } from "~/textDirection";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";

function ThreadLineageRowList(props: { label: string; children: ReactNode }) {
  return (
    <ul
      aria-label={props.label}
      // Scroll anchoring would follow a row to its new place when its status changes.
      className="m-0 max-h-[13.5rem] list-none overflow-y-auto [overflow-anchor:none] p-0 has-data-workflow-expanded:max-h-[min(28rem,55dvh)] [[data-thread-details-panel]:not([data-density=full])_&]:max-h-[7rem]"
    >
      {props.children}
    </ul>
  );
}

const isFinishedAgentStatus = (status: string | null | undefined) =>
  ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(status ?? "");

const subagentRequestLabel = (request: PendingSubagentRequest, m: MessageResolver) =>
  orchestratorChatStatusLabel({ phase: request === "approval" ? "approval" : "question" }, m);

function relationshipHint(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
  sideChat: boolean,
  resolve: MessageResolver,
) {
  if (sideChat) return resolve(msg("Open side chat"));
  if (edge.kind === "transfer") return resolve(msg("Open context transfer in this chat"));
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId
      ? resolve(msg("Open subagent"))
      : resolve(msg("Open parent agent in this chat"));
  }
  return edge.sourceThreadId === currentThreadId
    ? resolve(msg("Open fork in this chat"))
    : resolve(msg("Open parent thread in this chat"));
}

function relationshipThreadTitle(input: {
  readonly title: string;
  readonly isSubagent: boolean;
}): string {
  if (!input.isSubagent) return input.title;
  return formatSubagentDisplayTitle(input.title);
}

/** The full title, since the row truncates it, with what a click does. */
function LineageTooltipContent(props: { readonly title: string; readonly hint: string }) {
  return (
    <>
      <span className="block font-medium" dir={textDirection(props.title)}>
        {props.title}
      </span>
      <span className="block text-muted-foreground">{props.hint}</span>
    </>
  );
}

function LineageSubagentTooltip({
  childRef,
  ...props
}: Omit<ComponentProps<typeof SubagentTooltipContent>, "provider"> & {
  readonly childRef: ScopedThreadRef;
}) {
  // Idle children may be omitted from the shell. Read their family only while the card is open.
  const family = useEnvironmentQuery(
    props.origin === "app_owned" && props.childThread === undefined
      ? orchestrationEnvironment.threadFamily({
          environmentId: childRef.environmentId,
          input: { threadId: childRef.threadId },
        })
      : null,
  );
  const child =
    props.childThread ?? family.data?.threads.find((thread) => thread.id === childRef.threadId);
  const selection = props.origin === "app_owned" ? child?.modelSelection : undefined;
  const providerInstanceId = selection?.instanceId ?? props.providerInstanceId;
  const provider = props.providers?.find((provider) => provider.instanceId === providerInstanceId);
  return (
    <SubagentTooltipContent
      {...props}
      model={selection?.model ?? props.model}
      providerInstanceId={providerInstanceId}
      modelSelection={selection ?? props.modelSelection}
      provider={provider}
      driver={provider?.driver ?? props.driver}
      childThread={child}
    />
  );
}

const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title;

/**
 * A task delegated to a linked environment. It has no thread here, so it opens the thread there:
 * in place when this client is connected to that environment, else read-only through this one.
 */
function RemoteSubagentRow(props: {
  readonly agent: RemoteSubagent;
  readonly title: string | undefined;
  readonly request: PendingSubagentRequest | null;
  /** The thread that delegated the task; its environment holds the link and its panel shows the read. */
  readonly parentRef: ScopedThreadRef;
  readonly provider: ServerProvider | undefined;
  readonly anyInstanceBadge: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { remoteChild } = props.agent;
  const status = props.agent.status;
  const failed = status === "failed";
  const timing = {
    status,
    startedAt: props.agent.startedAt ? DateTime.formatIso(props.agent.startedAt) : null,
    completedAt: props.agent.completedAt ? DateTime.formatIso(props.agent.completedAt) : null,
  };
  const showElapsed = !isFinishedAgentStatus(status) && deriveSubagentElapsedMs(timing, 0) !== null;
  const title = relationshipThreadTitle({
    title: props.title ?? props.agent.title ?? gt`Subagent`,
    isSubagent: true,
  });
  const opener = useLinkedThreadOpener(props.parentRef, remoteChild, title);
  const trigger = useSideThreadTrigger();
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              {...(opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : {})}
            />
          }
        >
          <ThreadRelationshipIcon
            // The task's own driver here is only a "remote" label.
            driver={props.provider?.driver}
            provider={props.provider}
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={BotIcon}
            status={status}
          />
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-left text-sm font-medium leading-4 text-foreground/85"
              dir={textDirection(title)}
            >
              {title}
            </span>
          </span>
          <span
            className={`flex max-w-1/2 shrink-0 gap-1 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"}`}
          >
            <span className="truncate">
              <T>
                on <Var>{remoteChild.label}</Var>
              </T>
            </span>
            <span className="shrink-0 tabular-nums">
              ·{" "}
              {props.request ? (
                subagentRequestLabel(props.request, m)
              ) : showElapsed ? (
                <AgentElapsed
                  environmentId={props.parentRef.environmentId}
                  agent={timing}
                  compact
                />
              ) : (
                threadRelationshipStatusLabel(status, m)
              )}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <LineageTooltipContent
            title={title}
            hint={
              opener?.mode === "linked"
                ? gt`Read the thread on ${{ label: remoteChild.label }}`
                : gt`Open on ${{ label: remoteChild.label }}`
            }
          />
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

/**
 * The thread on a linked environment whose agent delegated this one. It opens
 * there when this client is connected to that environment, else read-only.
 */
function DelegatedFromRow(props: {
  readonly childRef: ScopedThreadRef;
  readonly delegatedFrom: OrchestrationV2DelegatedFrom;
  readonly fallbackLabel: string | undefined;
  readonly anyInstanceBadge: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { delegatedFrom } = props;
  const environmentLabel = useEnvironmentLabel(delegatedFrom.environmentId);
  const parentRef = scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const parentTitle = useQuietThreadShellSelector(parentRef, selectShellTitle);
  const readParent = useAtomCommand(threadTitlesRead);
  const [opening, setOpening] = useState(false);
  const label = environmentLabel ?? props.fallbackLabel;
  const title = parentTitle ?? delegatedFrom.title;
  const opener = useLinkedThreadOpener(props.childRef, { ...parentRef, label: label ?? "" }, title);
  // The parent may have been deleted there since delegation, and the shell can't
  // tell a deleted parent from one this client never loaded, so ask its environment.
  const openParent = async () => {
    if (opening) return;
    setOpening(true);
    const location = router.latestLocation;
    const result = await readParent({
      environmentId: delegatedFrom.environmentId,
      input: { threadIds: [delegatedFrom.threadId] },
    });
    setOpening(false);
    // The read can outlast the user's stay on this thread; a late answer must not pull them back.
    if (router.latestLocation !== location) return;
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not open the parent thread` });
      return;
    }
    // Deleted and unknown threads are absent from the titles.
    if (result.value[delegatedFrom.threadId] === undefined) {
      toastManager.add({ type: "info", title: gt`The parent thread was deleted` });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(parentRef),
    });
  };
  // Being delegated here took no link from here, so without one this client has to connect there.
  const openUnconnected = async () => {
    const location = router.latestLocation;
    const open = await readLinkedThreadOpen(props.childRef.environmentId, parentRef.environmentId);
    if (router.latestLocation !== location) return;
    if (open === "linked") opener?.open("main");
    else {
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(parentRef) });
    }
  };
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              onClick={() => {
                if (opener?.mode === "linked") void openUnconnected();
                else void openParent();
              }}
            />
          }
        >
          <ThreadRelationshipIcon
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={CornerLeftUpIcon}
            status={null}
          />
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-left text-sm font-medium leading-4 text-foreground/85"
              dir={textDirection(title)}
            >
              {title}
            </span>
          </span>
          {label ? (
            <span className="max-w-1/2 shrink-0 truncate text-2xs text-muted-foreground">
              <T>
                on <Var>{label}</Var>
              </T>
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="left">
          <LineageTooltipContent
            title={title}
            hint={
              label
                ? gt`Open parent agent on ${{ label }}`
                : gt`Open parent agent on a linked environment`
            }
          />
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

// Memoized: ancestors re-render on every environment config push, and its props are all primitives.
export const ThreadRelationshipsPanel = memo(function ThreadRelationshipsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showLineage: boolean;
  readonly showSubagents: boolean;
  readonly showSideChats: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useThreadOutline(ref)?.projection ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const relationshipShells = useThreadRelationshipShells(ref);
  const threadHasSubagents = useThreadHasSubagents(ref);
  const childShellsComplete = useSubagentChildShellsComplete(ref);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const allProjects = useProjects();
  const archived = useArchivedThreadSnapshots(
    props.showLineage || props.showSideChats ? [props.environmentId] : [],
  );
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const currentThread =
    projection?.thread ??
    relationshipShells.find((thread) => thread.id === props.threadId) ??
    archivedShells?.find((thread) => thread.id === props.threadId);
  const parentThreadId =
    currentThread?.forkedFrom?.type === "run"
      ? currentThread.forkedFrom.threadId
      : currentThread?.lineage.parentThreadId;
  const parentShell = parentThreadId
    ? (relationshipShells.find((thread) => thread.id === parentThreadId) ??
      archivedShells?.find((thread) => thread.id === parentThreadId))
    : undefined;
  const parentRef =
    parentShell && isProviderNativeSubagentThread(parentShell)
      ? scopeThreadRef(props.environmentId, parentShell.id)
      : null;
  const parentProjection = useQuietThreadProjection(parentRef)?.projection;
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const subagentsOpen = useRightPanelStore((state) => {
    const stored = selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(ref));
    const panel = view !== window ? withoutConversationSurfaces(stored) : stored;
    return panel.isOpen && isWorkSurface(panel.activeSurfaceId ?? undefined);
  });
  const toggleSubagents = () => {
    const panels = useRightPanelStore.getState();
    if (subagentsOpen) {
      panels.setMaximized(rightPanelHostRef(ref), false);
      panels.close(ref);
      // Closing the panel can remount this button in the inline details card.
      requestWorkspaceFocus(
        {
          area: "details",
          selector: '[data-thread-details-panel="inline"] [data-lineage-subagents]',
        },
        view.document,
      );
    } else {
      openWork(ref, "subagents");
    }
  };
  const onToggleSubagents = useStableCallback(toggleSubagents);
  const trigger = useSideThreadTrigger();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const [busyAction, setBusyAction] = useState<"merge" | "detach" | null>(null);
  const mergeErrorToastId = useRef<string | null>(null);
  const detachErrorToastId = useRef<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const orchestrator = useOrchestrator(ref);
  const orchestratorShells = useOrchestratorShells(ref);
  // Derive graphs after hooks to preserve their compiler cache.
  const providers = providersByEnvironment.get(props.environmentId);
  const derivedProviderEntries = deriveProviderInstanceEntries(providers ?? []);
  const providerEntries = settings
    ? applyProviderInstanceSettings(
        derivedProviderEntries,
        settings,
        currentThread?.projectId ?? null,
      )
    : derivedProviderEntries;
  const projects = allProjects.filter((project) => project.environmentId === props.environmentId);
  const parentNativeStatus = parentProjection
    ? deriveProviderSubagentStatus(parentProjection)?.status
    : undefined;
  const projected = projection?.subagents ?? [];
  const runtimeSubagents = projectedSubagentsToRuntime(projected);
  const byId = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
  const subagentsByThreadId = new Map(
    [...selectLatestSubagentsByChildThread(projected).entries()].map(
      ([childThreadId, subagent]) => [
        childThreadId,
        {
          ...byId.get(subagent.id)!,
          id: subagent.id,
          threadId: subagent.threadId,
          runId: subagent.runId,
          nativeTaskRef: subagent.nativeTaskRef,
          nativeStatus: subagent.status,
          parked: subagent.status === "idle" && subagent.parked === true,
          driver: subagent.driver,
          providerInstanceId: subagent.providerInstanceId,
          origin: subagent.origin,
          modelSelection: subagent.modelSelection,
        },
      ],
    ),
  );
  const workflowGroupsById = new Map(
    deriveWorkflowGroups(runtimeSubagents, m).map((group) => [group.workflow.id, group]),
  );
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    ...relationshipShells,
    ...(archivedShells ?? []),
  ];
  const graph = deriveThreadRelationshipGraph({ threads: shells, projection });
  const isHiddenRelation = (threadId: ThreadId) =>
    hiddenKeys.has(threadKey({ environmentId: props.environmentId, threadId }));
  // While hiding, an unloaded parent, fork or transfer may be hidden; unloaded subagent
  // children (idle, left out of the shell) follow this visible thread, so they stay.
  const isHiddenUnloadedRelation = (row: { threadId: ThreadId; edge: ThreadRelationshipEdge }) =>
    hidingAnywhere &&
    graph.nodes.get(row.threadId)?.missing === true &&
    (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, props.threadId));
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const relationshipRows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, props.threadId),
    currentThreadId: props.threadId,
    mergeTargetThreadId,
  })
    // The graph rebuilds missing parents from lineage, so filter the rows it returns.
    .filter(
      (row) =>
        graph.nodes.get(row.threadId)?.thread?.deletedAt == null &&
        !isHiddenRelation(row.threadId) &&
        !isHiddenUnloadedRelation(row),
    )
    .map((row) => {
      const agent =
        row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)
          ? subagentsByThreadId.get(row.threadId)
          : undefined;
      const workflowGroup = agent === undefined ? undefined : workflowGroupsById.get(agent.id);
      return workflowGroup === undefined
        ? row
        : { ...row, edge: { ...row.edge, status: workflowGroup.workflow.status } };
    });
  const canMerge = mergeTargetThreadId !== null && latestMergeBackRun !== null;
  // The parent keeps a record of an agent whose thread is gone; the title lookup below tells a
  // deleted thread from one archived since the archived snapshot was read.
  const isAgentWithoutThread = ({ threadId, edge }: ThreadRelationshipWalkRow) =>
    childShellsComplete &&
    edge.kind === "subagent" &&
    !isParentThreadRelationship(edge, props.threadId) &&
    isFinishedAgentStatus(edge.status) &&
    graph.nodes.get(threadId)?.missing === true;
  const liveShellIds = new Set(relationshipShells.map((thread) => thread.id));
  // A task can still name an app-owned child after deletion. The title lookup refreshes on removal.
  const unlistedThreadIds = new Set<ThreadId>();
  for (const row of relationshipRows) {
    const { threadId, edge } = row;
    if (liveShellIds.has(threadId)) continue;
    const agent = subagentsByThreadId.get(threadId);
    if (
      edge.kind === "subagent" &&
      agent?.title &&
      agent.origin !== "app_owned" &&
      !isAgentWithoutThread(row)
    )
      continue;
    unlistedThreadIds.add(threadId);
  }
  const threadTitles = useEnvironmentQuery(
    unlistedThreadIds.size === 0
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId: props.environmentId,
          input: { threadIds: [...unlistedThreadIds] },
        }),
  );
  const resolvedThreadTitles = threadTitles.data ?? {};
  // Transfers can outlive their endpoints, so wait for the lookup before rendering a transfer-only row.
  const visibleRelationships = relationshipRows.filter((row) => {
    const { threadId, edge } = row;
    return (
      (edge.kind === "subagent" &&
        !isAgentWithoutThread(row) &&
        subagentsByThreadId.get(threadId)?.origin !== "app_owned") ||
      !unlistedThreadIds.has(threadId) ||
      Object.hasOwn(resolvedThreadTitles, threadId) ||
      ((!threadTitles.isSuccess || threadTitles.isPending) &&
        (edge.kind !== "transfer" ||
          graph.nodes.get(threadId)?.missing !== true ||
          threadTitles.error !== null))
    );
  });
  const canDetach = projection ? canDetachThreadProviderSession(projection) : false;

  const {
    related = [],
    active = [],
    previous = [],
    sideChats = [],
  } = Arr.groupBy(visibleRelationships, ({ threadId, edge }) => {
    const isParent = isParentThreadRelationship(edge, props.threadId);
    if (!isParent && graph.nodes.get(threadId)?.thread?.lineage.sideChat === true)
      return "sideChats";
    if (edge.kind !== "subagent" || isParent) return "related";
    return isFinishedAgentStatus(edge.status) ? "previous" : "active";
  });
  const hasOmittedAppOwnedChild = (rows: ReadonlyArray<ThreadRelationshipWalkRow>) =>
    rows.some(({ threadId, edge }) => {
      if (edge.kind !== "subagent" || isParentThreadRelationship(edge, props.threadId)) {
        return false;
      }
      const subagent = subagentsByThreadId.get(threadId);
      return subagent?.origin === "app_owned" && !liveShellIds.has(threadId);
    });
  const family = useEnvironmentQuery(
    props.showSubagents && (hasOmittedAppOwnedChild(active) || hasOmittedAppOwnedChild(previous))
      ? orchestrationEnvironment.threadFamily({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  const familyShellById = new Map(
    (family.data?.threads ?? []).map((thread) => [thread.id, thread]),
  );
  const reopened = useReopenedRemoteTasks(ref);
  const { eligible } = partitionProjectionSubagents(projection);
  const remoteCandidates = [...selectLatestRemoteSubagents(eligible, reopened).values()].filter(
    (agent) => !hiddenKeys.has(threadKey(agent.remoteChild)),
  );
  const remoteTitles = useRemoteSubagentTitles(
    props.showSubagents || props.showLineage
      ? remoteCandidates.map((agent) => threadKey(agent.remoteChild))
      : [],
  );
  const remoteKeys = props.showSubagents
    ? remoteCandidates.map((agent) => threadKey(agent.remoteChild))
    : [];
  const remoteRunRequestedAt = useThreadRunRequestedAt(remoteKeys);
  const remoteRunRequestedAtByKey = new Map(
    remoteKeys.map((key, index) => [key, remoteRunRequestedAt[index] ?? null]),
  );
  const requestKeys = props.showSubagents
    ? [
        ...[...active, ...previous].map(({ threadId }) =>
          threadKey({ environmentId: props.environmentId, threadId }),
        ),
        ...remoteKeys,
      ]
    : [];
  const userRequests = useSubagentUserRequests(requestKeys);
  const requestByKey = new Map(requestKeys.map((key, index) => [key, userRequests[index] ?? null]));
  const { remoteActive = [], remotePrevious = [] } = Arr.groupBy(
    remoteCandidates.filter((agent) => remoteTitles.get(threadKey(agent.remoteChild)) !== null),
    (remote) => (isFinishedAgentStatus(remote.status) ? "remotePrevious" : "remoteActive"),
  );
  const listed = new Set(relationshipRows.map((row) => row.threadId));
  const workerShells = new Map(orchestratorShells?.map((shell) => [shell.id, shell]));
  const workers = (orchestrator?.agents ?? []).flatMap((agent) => {
    const id = agent.threadId;
    if (agent.addedBy !== "orchestrator" || id === props.threadId || listed.has(id)) return [];
    const shell = workerShells.get(id);
    const thread = shell ?? graph.nodes.get(id)?.thread;
    // The roster can outlast the shell's settled window. Without a shell we can't check tags.
    if (
      isHiddenRelation(id) ||
      (!shell && hidingAnywhere) ||
      thread?.deletedAt != null ||
      thread?.archivedAt != null ||
      thread?.lineage.sideChat
    ) {
      return [];
    }
    listed.add(id);
    return [{ agent, shell }];
  });
  const runningCount =
    eligible.filter(
      (agent) =>
        agent.childThreadId === null &&
        agent.remoteChild === undefined &&
        agent.status === "running",
    ).length +
    active.filter(({ edge }) => edge.status === "running").length +
    remoteActive.filter((agent) => agent.status === "running").length;

  // A linked environment's agent may have delegated this thread from there.
  const delegatedFrom = currentThread?.delegatedFrom;
  const hasProjectionSubagents = eligible.some(
    (agent) => agent.childThreadId === null && agent.remoteChild === undefined,
  );

  const hasAgentThreads =
    active.length + previous.length + remoteActive.length + remotePrevious.length > 0;
  const hasSubagentRows = hasAgentThreads || workers.length > 0;
  const subagentsVisible = props.showSubagents && hasSubagentRows;
  const lineageVisible =
    props.showLineage &&
    (related.length > 0 ||
      delegatedFrom !== undefined ||
      (!hasSubagentRows && hasProjectionSubagents) ||
      (canDetach && (sideChats.length > 0 || hasSubagentRows)));
  const sideChatsVisible = props.showSideChats && sideChats.length > 0;
  const runningSideChats = sideChats.filter(({ edge }) => edge.status === "running").length;

  if (!lineageVisible && !sideChatsVisible && !subagentsVisible) {
    return null;
  }

  // Idle children can be omitted from the shell; opening one loads its own detail.
  const openThread = (threadId: ThreadId) => {
    const routeRef = resolveThreadOpenRoute(
      scopeThreadRef(props.environmentId, threadId),
      graph.nodes.get(threadId)?.thread ?? null,
      view !== window,
    );
    if (routeRef.threadId === ref.threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(routeRef),
    });
  };

  // A subagent or side chat of this thread opens beside it or in its place, as the click asks.
  const openSideThreadRow = (threadId: ThreadId, intent: SideThreadOpenIntent) => {
    const target = openSideThread({
      threadRef: scopeThreadRef(props.environmentId, threadId),
      panelRef: ref,
      sideChat: graph.nodes.get(threadId)?.thread?.lineage.sideChat === true,
      intent,
      navigate: (threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    });
    if (target === "panel") requestWorkspaceFocus({ area: "panel" });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    if (mergeErrorToastId.current !== null) {
      toastManager.close(mergeErrorToastId.current);
      mergeErrorToastId.current = null;
    }
    setBusyAction("merge");
    const result = await mergeBack({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: props.threadId,
        targetThreadId: mergeTargetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      mergeErrorToastId.current = toastManager.add({
        type: "error",
        title: gt`Could not merge back`,
      });
      return;
    }
    openThread(mergeTargetThreadId);
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    if (detachErrorToastId.current !== null) {
      toastManager.close(detachErrorToastId.current);
      detachErrorToastId.current = null;
    }
    setBusyAction("detach");
    const result = await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      detachErrorToastId.current = toastManager.add({
        type: "error",
        title: gt`Could not disconnect agent session`,
      });
    }
  };

  const stopSubagent = async (
    childThreadId: ThreadId,
    agent: Pick<OrchestrationV2Subagent, "id" | "threadId">,
  ) => {
    if (stoppingId !== null) return;
    setStoppingId(childThreadId);
    const result = await interruptTurn({
      environmentId: props.environmentId,
      input: { threadId: agent.threadId, subagentId: agent.id },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not stop subagent` });
    }
  };

  const stopWorkflow = async (subagentId: string) => {
    if (stoppingId !== null) return;
    setStoppingId(subagentId);
    const result = await stopWorkflowCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: NodeId.make(subagentId) },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not stop workflow` });
    }
  };

  const parentTitle =
    mergeTargetThreadId === null
      ? null
      : isHiddenRelation(mergeTargetThreadId)
        ? null
        : (graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? null);

  // The family read is fresher than an archived snapshot's copy of an omitted child.
  const relatedThread = (threadId: ThreadId) => {
    const thread = graph.nodes.get(threadId)?.thread ?? null;
    return liveShellIds.has(threadId) ? thread : (familyShellById.get(threadId) ?? thread);
  };

  const requestOf = (threadId: ThreadId) =>
    requestByKey.get(threadKey({ environmentId: props.environmentId, threadId })) ?? null;

  const renderRelationshipRow = ({ threadId, edge }: ThreadRelationshipWalkRow) => {
    const node = graph.nodes.get(threadId);
    const childThread = relatedThread(threadId);
    const isSubagent = edge.kind === "subagent";
    const isMergeTarget = threadId === mergeTargetThreadId;
    const isParent = isParentThreadRelationship(edge, props.threadId);
    const rowStatus =
      (isParent && threadId === parentRef?.threadId
        ? (node?.thread?.activityRunStatus ?? parentNativeStatus)
        : undefined) ?? threadRelationshipRowStatus(graph, { threadId, edge });
    const RelationshipIcon = isParent
      ? CornerLeftUpIcon
      : isSubagent
        ? BotIcon
        : node?.thread?.lineage.sideChat === true
          ? MessagesSquareIcon
          : GitForkIcon;

    const projectedAgent = isSubagent && !isParent ? subagentsByThreadId.get(threadId) : undefined;
    const workflowGroup =
      projectedAgent === undefined ? undefined : workflowGroupsById.get(projectedAgent.id);
    const agent = workflowGroup
      ? projectedAgent
      : (reconcileProjectedSubagent(projectedAgent, childThread) ?? undefined);
    const failed = rowStatus === "failed" || rowStatus === "error";
    // A parked agent is idle but alive; it reads as waiting instead of its finished time.
    const parked = projectedAgent?.parked === true;
    const request = requestOf(threadId);
    const canStop =
      agent &&
      (agent.origin === "app_owned" ||
        (canStopNativeSubagent(agent) &&
          ["pending", "running", "waiting"].includes(agent.nativeStatus))) &&
      agent.startedAt &&
      ["pending", "running", "waiting"].includes(agent.status);
    const threadTitle = relationshipThreadTitle({
      title:
        workflowGroup?.workflow.workflowName ??
        // Fresher than an archived snapshot's copy.
        (Object.hasOwn(resolvedThreadTitles, threadId)
          ? resolvedThreadTitles[threadId]
          : undefined) ??
        childThread?.title ??
        agent?.title ??
        threadId,
      isSubagent,
    });
    const childSelection = agent?.origin === "app_owned" ? childThread?.modelSelection : undefined;
    const providerInstanceId =
      childSelection?.instanceId ?? agent?.providerInstanceId ?? childThread?.providerInstanceId;
    const provider = providers?.find((entry) => entry.instanceId === providerInstanceId);
    const providerDriver = provider?.driver ?? agent?.driver;
    const canStopWorkflow =
      canOperateWorkflow &&
      workflowGroup?.workflow.status === "running" &&
      agent?.origin === "provider_native" &&
      providerDriver === "claudeAgent";
    const trailingVisibilityClass = (workflowGroup ? canStopWorkflow : canStop)
      ? "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
      : "";
    const project = projects.find((project) => project.id === childThread?.projectId);
    const isSideChat = node?.thread?.lineage.sideChat === true && !isParent;
    const hint = relationshipHint(edge, props.threadId, isSideChat, m);
    const openProps =
      isSideChat || (isSubagent && !isParent)
        ? trigger((intent) => openSideThreadRow(threadId, intent))
        : { onClick: () => openThread(threadId) };
    const RelationshipPopup = agent ? ThreadHoverCardPopup : TooltipPopup;
    const relationshipTooltip = agent ? (
      <LineageSubagentTooltip
        childRef={scopeThreadRef(props.environmentId, threadId)}
        title={threadTitle}
        model={agent.model}
        providerInstanceId={agent.providerInstanceId}
        origin={agent.origin}
        modelSelection={agent.modelSelection}
        providers={providers}
        driver={providerDriver}
        elapsed={<AgentElapsed environmentId={props.environmentId} agent={agent} />}
        status={parked ? "waiting" : agent.status}
        result={agent.result}
        progress={agent.progress}
        parentThread={currentThread ?? undefined}
        childThread={childThread ?? undefined}
        parentProject={currentProject}
        childProject={project}
      />
    ) : (
      <LineageTooltipContent title={threadTitle} hint={hint} />
    );
    const relationshipContent = (
      <>
        <ThreadRelationshipIcon
          driver={isSubagent && !isParent ? providerDriver : undefined}
          provider={provider}
          providerEntries={providerEntries}
          fallbackIcon={RelationshipIcon}
          status={rowStatus}
        />
        <span className="min-w-0 flex-1">
          <span
            className="block truncate text-left text-sm font-medium leading-4 text-foreground/85"
            dir={textDirection(threadTitle)}
          >
            {threadTitle}
          </span>
        </span>
        {agent ? null : (
          <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
        )}
        {agent &&
        request === null &&
        !isFinishedAgentStatus(rowStatus) &&
        !parked &&
        (deriveSubagentElapsedMs(agent, 0) !== null || canStopWorkflow) ? (
          <span
            className={`shrink-0 text-2xs font-normal tabular-nums text-muted-foreground ${canStopWorkflow ? "min-w-6 text-end" : ""} ${trailingVisibilityClass}`}
          >
            <AgentElapsed environmentId={props.environmentId} agent={agent} compact />
          </span>
        ) : !isMergeTarget ? (
          <span
            className={
              workflowGroup
                ? "sr-only"
                : `shrink-0 text-2xs ${failed ? "text-destructive" : "text-muted-foreground"} ${trailingVisibilityClass}`
            }
          >
            {request
              ? subagentRequestLabel(request, m)
              : threadRelationshipStatusLabel(parked ? "waiting" : rowStatus, m)}
          </span>
        ) : null}
      </>
    );
    const relationshipLink = (
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part={workflowGroup ? "primary" : "row"}
              {...openProps}
            />
          }
        >
          {relationshipContent}
        </TooltipTrigger>
        <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
      </Tooltip>
    );
    if (workflowGroup && agent) {
      return (
        <ThreadLineageWorkflowRow
          key={threadId}
          environmentId={props.environmentId}
          group={workflowGroup}
          providerInstanceId={agent.providerInstanceId}
          provider={provider}
          providers={providers}
          providerEntries={providerEntries}
          driver={providerDriver}
          onOpenThread={(memberThreadId, intent) =>
            openSideThreadRow(memberThreadId as ThreadId, intent)
          }
          onStop={canStopWorkflow ? () => void stopWorkflow(agent.id) : undefined}
          stopping={stoppingId === agent.id}
          stopDisabled={stoppingId !== null}
          header={relationshipLink}
        />
      );
    }
    return (
      <li key={threadId} className="group relative flex h-8 items-center rounded-lg">
        {isMergeTarget ? (
          <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    part="primary"
                    aria-label={`${threadTitle} ${threadRelationshipStatusLabel(rowStatus, m)}`}
                    onClick={() => openThread(threadId)}
                  />
                }
              >
                {relationshipContent}
              </TooltipTrigger>
              <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
            </Tooltip>
            <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="secondary"
                  aria-label={
                    parentTitle
                      ? gt`Merge back to ${{ parentTitle }}`
                      : gt`Merge back to source conversation`
                  }
                  aria-disabled={!canMerge || busyAction !== null || undefined}
                  onClick={() => void merge()}
                >
                  {busyAction === "merge" ? (
                    <Spinner size="xs" />
                  ) : (
                    <PullRequestGlyph.merged className="size-3" />
                  )}
                </ThreadDetailsControl>
              }
              label={
                latestMergeBackRun === null
                  ? gt`Complete a run in this fork before merging it back`
                  : parentTitle
                    ? gt`Merge this conversation back into ${{ parentTitle }}`
                    : gt`Merge this conversation back into its source`
              }
              side="left"
            />
            <span className="shrink-0 border border-transparent ps-1 pe-2.5 text-2xs font-medium text-muted-foreground">
              {threadRelationshipStatusLabel(rowStatus, m)}
            </span>
          </div>
        ) : (
          relationshipLink
        )}
        {canStop && agent ? (
          <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  tone="destructive"
                  aria-label={gt`Stop subagent ${{ threadTitle }}`}
                  disabled={stoppingId !== null}
                  onClick={() => void stopSubagent(threadId, agent)}
                />
              }
              label={
                <>
                  <T>Stop subagent</T>
                </>
              }
              side="left"
            >
              {stoppingId === threadId ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <SquareIcon aria-hidden className="size-3 fill-current" />
              )}
            </SharedTooltipTrigger>
          </div>
        ) : null}
      </li>
    );
  };

  const delegatedRow = (row: ThreadRelationshipWalkRow) => {
    const child = relatedThread(row.threadId);
    const projected = subagentsByThreadId.get(row.threadId);
    const agent = reconcileProjectedSubagent(projected, child);
    const createdAt = child ? DateTime.formatIso(child.createdAt) : null;
    return {
      group: requestOf(row.threadId)
        ? ("request" as const)
        : delegatedRowGroup(projected?.parked ? "waiting" : row.edge.status),
      at: agent?.completedAt ?? agent?.startedAt ?? createdAt,
      node: renderRelationshipRow(row),
    };
  };

  const workerRow = ({ agent, shell }: (typeof workers)[number]) => {
    const status = shell ? orchestratorChatStatus(shell) : null;
    const finished = status ? status.phase === "settled" : agent.settled;
    const label = finished
      ? gt({ context: "subagent task outcome" })`Finished`
      : status
        ? orchestratorChatStatusLabel(status, m)
        : null;
    const run = shell?.latestRun;
    const title = shell?.title || agent.title || gt`Subagent`;
    return {
      group: status
        ? workerRowGroup(status)
        : agent.settled
          ? ("finished" as const)
          : ("open" as const),
      at:
        (finished ? shell?.settledAt : null) ??
        run?.completedAt ??
        run?.requestedAt ??
        shell?.createdAt,
      node: (
        <li key={agent.threadId} className="group relative flex h-8 items-center rounded-lg">
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            part="row"
            {...trigger((intent) => openSideThreadRow(agent.threadId, intent))}
          >
            <ThreadRelationshipIcon
              status={shell?.source.activityRunStatus ?? shell?.source.status ?? null}
            />
            <span
              className="min-w-0 flex-1 truncate text-left text-sm font-medium leading-4 text-foreground/85"
              dir={textDirection(title)}
            >
              {title}
            </span>
            {label ? (
              <span className="max-w-1/2 truncate text-2xs text-muted-foreground">{label}</span>
            ) : null}
          </ThreadDetailsControl>
        </li>
      ),
    };
  };

  const remoteRow = (remote: RemoteSubagent) => {
    const key = threadKey(remote.remoteChild);
    const endedOrStartedAt = remote.completedAt ?? remote.startedAt;
    const request = requestByKey.get(key) ?? null;
    return {
      group: request ? ("request" as const) : delegatedRowGroup(remote.status),
      // A reopened task drops its old run's times, so its linked thread's new run dates it.
      at: endedOrStartedAt
        ? DateTime.formatIso(endedOrStartedAt)
        : remoteRunRequestedAtByKey.get(key),
      node: (
        <RemoteSubagentRow
          key={remote.id}
          agent={remote}
          title={remoteTitles.get(threadKey(remote.remoteChild)) ?? undefined}
          request={request}
          parentRef={ref}
          provider={providersByEnvironment
            .get(remote.remoteChild.environmentId)
            ?.find((entry) => entry.instanceId === remote.providerInstanceId)}
          anyInstanceBadge={hasInstanceBadge(providerEntries)}
        />
      ),
    };
  };

  const subagentRows = subagentsVisible
    ? [
        ...[...active, ...previous].map(delegatedRow),
        ...workers.map(workerRow),
        ...[...remoteActive, ...remotePrevious].map(remoteRow),
      ]
    : [];

  const panelLabel = subagentsOpen
    ? gt`Close right panel`
    : gt({ context: "current orchestrator tasks" })`Work`;
  // Previous rows include archived children, which the panel leaves out.
  const panelAction =
    subagentsOpen || active.length > 0 || remoteActive.length > 0 || threadHasSubagents ? (
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            data-lineage-subagents
            aria-label={panelLabel}
            aria-expanded={subagentsOpen}
            onClick={onToggleSubagents}
          />
        }
        label={panelLabel}
        side="left"
      >
        <PanelRightIcon className="size-3.5" />
      </SharedTooltipTrigger>
    ) : null;

  return (
    <TooltipProvider>
      {lineageVisible ? (
        <ThreadDetailsSection
          headingId="thread-details-lineage-heading"
          title={
            runningCount > 0
              ? gt`Lineage · ${{ runningCount }} running`
              : gt({ context: "thread details section: parent and child agents" })`Lineage`
          }
          data-thread-relationships-panel
          actions={
            <div className="flex items-center gap-0.5">
              {subagentsVisible ? null : panelAction}
              {canDetach ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <ThreadDetailsControl
                        size="icon-xs"
                        variant="ghost"
                        part="icon"
                        aria-label={gt`More thread actions`}
                        disabled={busyAction !== null}
                      />
                    }
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
                    <MenuItem onClick={() => void detach()}>
                      <UnplugIcon className="size-3.5" />
                      <T>Disconnect agent session</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          }
        >
          {delegatedFrom === undefined ? null : (
            <ThreadLineageRowList label={gt`Related threads`}>
              <DelegatedFromRow
                childRef={ref}
                delegatedFrom={delegatedFrom}
                fallbackLabel={currentThread?.linkOrigin?.label}
                anyInstanceBadge={hasInstanceBadge(providerEntries)}
              />
            </ThreadLineageRowList>
          )}
          {related.length > 0 ? (
            <ThreadLineageRowList label={gt`Related threads`}>
              {related.map(renderRelationshipRow)}
            </ThreadLineageRowList>
          ) : null}
        </ThreadDetailsSection>
      ) : null}
      {subagentsVisible ? (
        <ThreadDetailsSection
          headingId="thread-details-subagents-heading"
          title={gt`Subagents`}
          data-thread-subagents-panel
          actions={panelAction}
        >
          <ThreadLineageRowList label={gt`Subagents`}>
            {orderSubagentRows(subagentRows).map((row) => row.node)}
          </ThreadLineageRowList>
        </ThreadDetailsSection>
      ) : null}
      {sideChatsVisible ? (
        <ThreadDetailsSection
          headingId="thread-details-side-chats-heading"
          title={
            runningSideChats > 0 ? gt`Side chats · ${{ runningSideChats }} running` : gt`Side chats`
          }
          data-thread-side-chats-panel
        >
          <ThreadLineageRowList label={gt`Side chats`}>
            {sideChats.map(renderRelationshipRow)}
          </ThreadLineageRowList>
        </ThreadDetailsSection>
      ) : null}
    </TooltipProvider>
  );
});
