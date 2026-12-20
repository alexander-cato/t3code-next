import { useGT } from "gt-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useThreadOrchestrator } from "../../state/orchestrators";
import { useEnvironmentScope } from "../../state/session";
import type {
  EditorId,
  EnvironmentId,
  IssueTrackerKind,
  PreviewAnnotationPayload,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Activity, lazy, Suspense, useLayoutEffect, useRef } from "react";
import { LinkedThreadPane } from "./LinkedThreadPane";
import SideThreadPane from "./SideThreadPane";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import {
  isWorkSurface,
  type FileTabMode,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  PersistentThreadTerminalPanel,
  type PersistentThreadTerminalPanelProps,
} from "../PersistentThreadTerminals";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost, PullRequestListGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import {
  loadIssueDetailPanel,
  loadPullRequestDetailPanel,
  loadThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";
import { loadProjectPullRequestsPanel } from "./rightPanelTabPreload";
import { OrchestratorPanel } from "../orchestrator/OrchestratorPanel";
import { ThreadNotesPanel } from "./ThreadNotesPanel";

const ProjectTasksPanel = lazy(() => import("../orchestrator/ProjectTasksPanel"));
const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const DiffPanel = lazy(() => import("../DiffPanel"));
const DesignPanel = lazy(() =>
  import("../design/DesignPanel").then((module) => ({ default: module.DesignPanel })),
);
const DevicePanel = lazy(() =>
  import("../device/DevicePanel").then((module) => ({ default: module.DevicePanel })),
);
const VirtualMachineTabs = lazy(() =>
  import("../vm/VirtualMachineTabs").then((module) => ({
    default: module.VirtualMachineTabs,
  })),
);
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));
const IssueDetailPanel = lazy(() => trackRequiredChunkLoad(loadIssueDetailPanel));
const ThreadPullRequestsPanel = lazy(() => trackRequiredChunkLoad(loadThreadPullRequestsPanel));

const ProjectPullRequestsPanel = lazy(() => trackRequiredChunkLoad(loadProjectPullRequestsPanel));

type RightPanelTerminalProps = Omit<
  PersistentThreadTerminalPanelProps,
  "visible" | "threadRef" | "surface"
>;

interface RightPanelPullRequestProps {
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  readonly projectId: ProjectId | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly linkedPullRequest: ThreadLinkedPullRequest | null;
  readonly branchPullRequest: ThreadLinkedPullRequest | null | undefined;
  readonly onBack: (() => void) | undefined;
}

interface RightPanelFileProps {
  readonly onAttachFile?: ((readFile: () => Promise<File>) => Promise<void>) | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly projectName: string | null;
  readonly workspaceRoot: string | undefined;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}

export interface RightPanelSurfaceContentProps {
  readonly surface: RightPanelSurface | null;
  readonly surfaces: ReadonlyArray<RightPanelSurface>;
  readonly activeSurfaceId: string | null;
  readonly threadRef: ScopedThreadRef;
  /** Null for a new thread that has no server thread yet. */
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly previewScripts: ReadonlyArray<ProjectScript> | undefined;
  readonly workspaceMutationId: string | null;
  /** What the diff is read under, as the Changes totals are; see `useWorkspaceRevision`. */
  readonly workspaceRevision: string | null;
  readonly getShortcutContext: () => ShortcutMatchContext;
  readonly onSendAnnotation: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
  readonly onCloseSurface: (surface: RightPanelSurface) => void;
  readonly terminal: RightPanelTerminalProps;
  readonly pullRequest: RightPanelPullRequestProps;
  readonly orchestratorProject: ScopedProjectRef | null;
  readonly hasLead?: boolean;
  readonly hasChatAgents?: boolean;
  readonly tasksProject?: ScopedProjectRef | null;
  readonly issuesSupported: boolean;
  readonly files: RightPanelFileProps;
  readonly sideChatParentPanel: SideChatParentPanel;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?:
    | ((surface: Extract<RightPanelSurface, { kind: "thread" | "linked-thread" }>) => void)
    | undefined;
}

export function RightPanelSurfaceContent(props: RightPanelSurfaceContentProps) {
  const workVisible = props.visible && isWorkSurface(props.surface?.kind);
  const lastControl = useRef<HTMLElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore keyboard focus to the activating row after inspecting its chat.
  useLayoutEffect(() => {
    if (workVisible && lastControl.current?.isConnected)
      lastControl.current.focus({ preventScroll: true });
  }, [workVisible]);
  const hasVirtualMachineTabs = props.surfaces.some(
    (surface) => surface.kind === "device" && surface.virtualMachine !== undefined,
  );
  return (
    <>
      {hasVirtualMachineTabs && (
        <Suspense fallback={null}>
          <VirtualMachineTabs
            threadRef={props.threadRef}
            surfaces={props.surfaces}
            activeSurfaceId={props.surface?.id ?? null}
            visible={props.visible}
          />
        </Suspense>
      )}
      {props.visible &&
      props.orchestratorProject &&
      props.surfaces.some((surface) => surface.kind === "project-pull-requests") ? (
        <div
          className="flex min-h-0 flex-1 flex-col"
          hidden={props.surface?.kind !== "project-pull-requests"}
        >
          <Suspense fallback={<PullRequestListGhost rows={5} />}>
            <ProjectPullRequestsPanel
              key={scopedThreadKey(props.threadRef)}
              threadRef={props.threadRef}
              projectRef={props.orchestratorProject}
              composerDraftTarget={props.composerDraftTarget}
            />
          </Suspense>
        </div>
      ) : null}
      {props.visible && props.surfaces.some((surface) => isWorkSurface(surface.kind)) && (
        <Activity mode={workVisible ? "visible" : "hidden"}>
          <div
            className="flex min-h-0 flex-1 flex-col"
            onFocusCapture={(event) => {
              lastControl.current = event.target;
            }}
          >
            <WorkContent key={scopedThreadKey(props.threadRef)} {...props} />
          </div>
        </Activity>
      )}
      <ActiveSurfaceContent {...props} />
    </>
  );
}

function WorkContent(props: RightPanelSurfaceContentProps) {
  const { threadRef } = props;
  const gt = useGT();
  const owner = useThreadOrchestrator(threadRef);
  const read = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationReadScope);
  if (!read)
    return (
      <p
        role="status"
        className="p-4 text-sm text-muted-foreground"
      >{gt`Project tasks are unavailable.`}</p>
    );
  const family =
    props.hasChatAgents || (!props.tasksProject && !props.hasLead) ? (
      <ThreadSubagentsPanel
        key={scopedThreadKey(threadRef)}
        threadRef={threadRef}
        embedded={!!props.tasksProject || !!props.hasLead}
      />
    ) : null;
  if (props.hasLead)
    return (
      <OrchestratorPanel key={scopedThreadKey(threadRef)} threadRef={threadRef}>
        {family}
      </OrchestratorPanel>
    );
  if (!props.tasksProject) return family;
  return (
    <Suspense fallback={null}>
      <ProjectTasksPanel
        key={scopedThreadKey(threadRef)}
        threadRef={threadRef}
        projectRef={owner ?? props.tasksProject}
      >
        {family}
      </ProjectTasksPanel>
    </Suspense>
  );
}

function ActiveSurfaceContent(props: RightPanelSurfaceContentProps) {
  const { surface, threadRef, visible, onCloseSurface } = props;
  const gt = useGT();
  if (surface === null) return null;
  switch (surface.kind) {
    case "preview":
      return (
        <Suspense fallback={null}>
          <PreviewPanel
            mode="embedded"
            threadRef={threadRef}
            tabId={surface.resourceId}
            configuredUrls={getConfiguredPreviewUrls(props.previewScripts)}
            visible={visible}
            onSendAnnotation={props.onSendAnnotation}
          />
        </Suspense>
      );
    case "terminal":
      return (
        <PersistentThreadTerminalPanel
          {...props.terminal}
          visible={visible}
          threadRef={threadRef}
          surface={surface}
        />
      );
    case "diff":
      return (
        <Suspense fallback={null}>
          <DiffPanel
            key={scopedThreadKey(threadRef)}
            mode="embedded"
            threadRef={props.serverThreadRef}
            composerDraftTarget={props.composerDraftTarget}
            workspaceMutationId={props.workspaceRevision}
            visible={visible}
          />
        </Suspense>
      );
    case "pull-request": {
      const pullRequest = props.pullRequest;
      if (!pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
      if (!pullRequest.supported) {
        return (
          <PullRequestsUnavailableState
            title={gt`Pull requests unavailable`}
            error={gt`Update this environment's CCode server to browse pull requests.`}
          />
        );
      }
      const canReturnToProjectList =
        surface.returnToProjectList &&
        props.surfaces.some((candidate) => candidate.kind === "project-pull-requests");
      return (
        <Suspense fallback={null}>
          <PullRequestDetailPanel
            getShortcutContext={props.getShortcutContext}
            shortcutsEnabled={visible && props.activeSurfaceId === surface.id}
            key={`${scopedThreadKey(threadRef)}:${surface.id}`}
            environmentId={
              (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId
            }
            onSelectPullRequest={(reference) => {
              useRightPanelStore.getState().openPullRequest(threadRef, {
                ...(surface.environmentId === undefined
                  ? {}
                  : { environmentId: surface.environmentId }),
                projectId: reference.projectId,
                ...(canReturnToProjectList ? { returnToProjectList: true } : {}),
                repository: reference.repository,
                number: reference.number,
                ...(reference.host ? { host: reference.host } : {}),
              });
            }}
            threadRef={threadRef}
            reference={{
              projectId: surface.projectId as ProjectId,
              ...(surface.host ? { host: surface.host } : {}),
              repository: surface.repository,
              number: surface.number,
            }}
            initialTab={surface.detailTab ?? "summary"}
            revealUrl={surface.revealUrl}
            onRevealSettled={(revealUrl) => {
              useRightPanelStore
                .getState()
                .settlePullRequestReveal(threadRef, surface.id, revealUrl);
            }}
            onTabChange={(tab) => {
              useRightPanelStore.getState().setPullRequestDetailTab(threadRef, surface.id, tab);
            }}
            context={pullRequestPanelContext(
              {
                projectId: pullRequest.projectId,
                pullRequests: pullRequest.pullRequests,
                linkedPullRequest: pullRequest.linkedPullRequest,
                branchPullRequest: pullRequest.branchPullRequest,
              },
              surface,
            )}
            composerDraftTarget={props.composerDraftTarget}
            onBack={
              canReturnToProjectList
                ? () => useRightPanelStore.getState().open(threadRef, "project-pull-requests")
                : pullRequest.onBack
            }
          />
        </Suspense>
      );
    }
    case "issue":
      if (!props.pullRequest.capabilityKnown) return <PullRequestDetailGhost />;
      if (!props.issuesSupported) {
        return (
          <PullRequestsUnavailableState
            title={gt`Issues unavailable`}
            error={gt`Update this environment's CCode server to browse issues.`}
          />
        );
      }
      return (
        <Suspense fallback={null}>
          <IssueDetailPanel
            key={`${surface.environmentId ?? props.environmentId}:${surface.id}`}
            environmentId={
              (surface.environmentId as EnvironmentId | undefined) ?? props.environmentId
            }
            reference={{
              projectId: surface.projectId as ProjectId,
              tracker: surface.tracker as IssueTrackerKind,
              ...(surface.host ? { host: surface.host } : {}),
              scope: surface.scope,
              key: surface.key,
            }}
            url={surface.url}
            threadRef={threadRef}
            onSelectPullRequest={(reference) => {
              useRightPanelStore.getState().openPullRequest(threadRef, {
                ...(surface.environmentId === undefined
                  ? {}
                  : { environmentId: surface.environmentId }),
                projectId: reference.projectId,
                repository: reference.repository,
                number: reference.number,
                ...(reference.host ? { host: reference.host } : {}),
              });
            }}
            onSelectIssue={({ host, ...reference }) => {
              useRightPanelStore.getState().openIssue(threadRef, {
                ...(surface.environmentId === undefined
                  ? {}
                  : { environmentId: surface.environmentId }),
                ...reference,
                ...(host ? { host } : {}),
              });
            }}
          />
        </Suspense>
      );
    case "pull-requests":
      return (
        <Suspense fallback={null}>
          <ThreadPullRequestsPanel threadRef={threadRef} />
        </Suspense>
      );
    case "project-pull-requests":
      return null;
    case "project-tasks":
    case "hub":
    case "subagents": {
      return null;
    }
    case "notes":
      return <ThreadNotesPanel threadRef={threadRef} />;
    case "design":
      return (
        <Suspense fallback={null}>
          <DesignPanel threadRef={threadRef} />
        </Suspense>
      );

    case "thread":
      // Not lazy: revealing a suspended tiptap editor tears down its view and crashes the composer.
      return (
        <SideThreadPane
          key={surface.id}
          parentRef={threadRef}
          surface={surface}
          parentPanel={props.sideChatParentPanel}
          onClose={() => onCloseSurface(surface)}
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={
            props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
          }
        />
      );
    case "linked-thread":
      return (
        <LinkedThreadPane
          key={surface.id}
          panelRef={threadRef}
          surface={surface}
          visible={visible && props.activeSurfaceId === surface.id}
          onBackToSubagents={props.onBackToSubagents}
          onOpenInMainView={
            props.onOpenInMainView ? () => props.onOpenInMainView?.(surface) : undefined
          }
          onClose={() => onCloseSurface(surface)}
        />
      );
    case "device":
      // VirtualMachineTabs renders VM tabs.
      if (surface.virtualMachine !== undefined) return null;
      return (
        <Suspense fallback={null}>
          <DevicePanel
            mode="embedded"
            threadRef={threadRef}
            key={surface.id}
            surface={surface}
            visible={visible}
            onDismissSetup={() => {
              props.onCloseSurface(surface);
              useRightPanelStore.getState().show(threadRef);
            }}
          />
        </Suspense>
      );
    case "files":
    case "file": {
      const files = props.files;
      const attachment = surface.kind === "file" ? surface.attachment : undefined;
      if (!attachment && (files.projectName === null || !files.workspaceRoot)) return null;
      return (
        <Suspense fallback={null}>
          <FilePreviewPanel
            key={`${props.environmentId}:${
              attachment ? `attachment:${attachment.id}` : files.workspaceRoot
            }`}
            environmentId={props.environmentId}
            cwd={files.workspaceRoot ?? ""}
            projectName={files.projectName ?? ""}
            projectId={files.projectId}
            threadRef={threadRef}
            composerDraftTarget={props.composerDraftTarget}
            keybindings={props.keybindings}
            availableEditors={files.availableEditors}
            openInShortcutEnabled={visible}
            relativePath={surface.kind === "file" ? surface.relativePath : null}
            {...(attachment ? { attachment } : {})}
            revealLine={surface.kind === "file" ? (surface.revealLine ?? null) : null}
            revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
            onOpenFile={files.onOpenFile}
            onAttachFile={files.onAttachFile}
            onNavigateFolder={(relativePath, folderTrail, keepSource) =>
              useRightPanelStore
                .getState()
                .navigateFolder(threadRef, surface.id, relativePath, folderTrail, keepSource)
            }
            folderTrail={surface.folderTrail}
            onPendingChange={files.onPendingChange}
            selectedFilePending={surface.kind === "file" && files.pendingSurfaceIds.has(surface.id)}
            workspaceMutationId={props.workspaceMutationId}
          />
        </Suspense>
      );
    }
  }
}
