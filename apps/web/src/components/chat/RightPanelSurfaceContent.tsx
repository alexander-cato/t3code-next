import { useGT } from "gt-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef, ScopedProjectRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript } from "@t3tools/contracts/project";
import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { Activity, lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { LinkedThreadPane } from "./LinkedThreadPane";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";
import type { ComposerImageAttachment, DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { lazyPanel } from "../../lib/lazyPanel";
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
import { IssueGlyph } from "../issue/issuePresentation";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailGhost, PullRequestListGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { isOfficeDocumentSurface, keptDocumentSurfaceIds } from "./rightPanelKeptDocuments.logic";
import {
  IssueDetailPanel,
  loadPullRequestDetailPanel,
  ThreadPullRequestsPanel,
} from "./rightPanelSurfacePreload";
import { loadProjectPullRequestsPanel } from "./rightPanelTabPreload";
import { OrchestratorPanel } from "../orchestrator/OrchestratorPanel";
import { ThreadNotesPanel } from "./ThreadNotesPanel";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { useThreadOrchestrator } from "../../state/orchestrators";
import { useEnvironmentScope } from "../../state/session";
import SideThreadPane from "./SideThreadPane";

const ProjectTasksPanel = lazy(() => import("../orchestrator/ProjectTasksPanel"));
const PreviewPanel = lazyPanel(async () => ({
  default: (await import("../preview/PreviewPanel")).PreviewPanel,
}));
const DiffPanel = lazyPanel(() => import("../DiffPanel"));
const DesignPanel = lazy(() =>
  import("../design/DesignPanel").then((module) => ({ default: module.DesignPanel })),
);
const DevicePanel = lazyPanel(async () => ({
  default: (await import("../device/DevicePanel")).DevicePanel,
}));
const VirtualMachineTabs = lazy(() =>
  import("../vm/VirtualMachineTabs").then((module) => ({
    default: module.VirtualMachineTabs,
  })),
);
const FilePreviewPanel = lazyPanel(() => import("../files/FilePreviewPanel"));
const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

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
  /** Every open tab of this panel; a kept document leaves when its tab closes. */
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

type FilePanelSurface = Extract<RightPanelSurface, { kind: "files" | "file" }>;

const isAttachmentSurface = (surface: FilePanelSurface): boolean =>
  surface.kind === "file" && surface.attachment !== undefined;

/**
 * The selected tab's content, and behind it the file panels of recently selected Office
 * documents. Their viewer parses and lays out the whole file, so a document that unmounted on
 * every tab switch would start over each time the reader came back to it.
 */
function ActiveSurfaceContent(props: RightPanelSurfaceContentProps) {
  const { surface, files } = props;
  const scope = scopedThreadKey(props.threadRef);
  const [kept, setKept] = useState<{ scope: string; ids: ReadonlyArray<string> }>({
    scope,
    ids: [],
  });
  const keptIds = keptDocumentSurfaceIds(
    kept.scope === scope ? kept.ids : [],
    props.surfaces,
    surface?.id ?? null,
  );
  if (kept.scope !== scope || kept.ids !== keptIds) setKept({ scope, ids: keptIds });
  const keptSurfaces = keptIds.flatMap((id) => {
    const open = props.surfaces.find((candidate) => candidate.id === id);
    return open && isOfficeDocumentSurface(open) ? [open] : [];
  });
  const activeFile = surface?.kind === "files" || surface?.kind === "file" ? surface : null;
  const keptWorkspace = keptSurfaces.filter((candidate) => !isAttachmentSurface(candidate));
  // Workspace file tabs share one panel, which shows the selected one or else the last document.
  const workspaceSurface =
    files.projectName === null || !files.workspaceRoot
      ? null
      : activeFile && !isAttachmentSurface(activeFile)
        ? activeFile
        : (keptWorkspace[0] ?? null);
  const keptAttachments = keptSurfaces.filter(isAttachmentSurface);
  const attachmentSurfaces =
    activeFile && isAttachmentSurface(activeFile) && !keptIds.includes(activeFile.id)
      ? [...keptAttachments, activeFile]
      : keptAttachments;
  // Ordered by key: React moves the nodes of keyed children that change order, and a moved
  // scroller starts over.
  const panels = [...(workspaceSurface ? [workspaceSurface] : []), ...attachmentSurfaces]
    .map((panel) => {
      const attachment = panel.kind === "file" ? panel.attachment : undefined;
      return {
        panel,
        attachment,
        key: `${props.environmentId}:${
          attachment ? `attachment:${attachment.id}` : files.workspaceRoot
        }`,
      };
    })
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return (
    <>
      <SelectedSurface key="selected" {...props} />
      {panels.map(({ panel, attachment, key }) => {
        const shown = panel.id === surface?.id;
        return (
          // The wrapper is there for every file panel, shown or not, so keeping a document
          // never moves the selected tab's subtree.
          <div
            key={key}
            data-right-panel-kept-surface
            inert={!shown}
            className={
              shown
                ? "contents"
                : // Same box as when shown: a viewer that measured zero would lay out again.
                  "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
            }
          >
            <Suspense fallback={null}>
              <FilePanel
                {...props}
                surface={panel}
                shown={shown}
                keptDocumentPaths={
                  attachment
                    ? undefined
                    : keptWorkspace.map((candidate) => candidate.relativePath).toSorted()
                }
              />
            </Suspense>
          </div>
        );
      })}
    </>
  );
}

function FilePanel(
  props: RightPanelSurfaceContentProps & {
    readonly surface: FilePanelSurface;
    readonly shown: boolean;
    readonly keptDocumentPaths: ReadonlyArray<string> | undefined;
  },
) {
  const { surface, files, threadRef, shown } = props;
  const attachment = surface.kind === "file" ? surface.attachment : undefined;
  // A panel nobody sees does not refetch on every workspace change; it catches up when shown.
  const [workspaceMutationId, setWorkspaceMutationId] = useState(props.workspaceMutationId);
  if (shown && workspaceMutationId !== props.workspaceMutationId) {
    setWorkspaceMutationId(props.workspaceMutationId);
  }
  return (
    <FilePreviewPanel
      environmentId={props.environmentId}
      cwd={files.workspaceRoot ?? ""}
      projectName={files.projectName ?? ""}
      projectId={files.projectId}
      threadRef={threadRef}
      composerDraftTarget={props.composerDraftTarget}
      keybindings={props.keybindings}
      availableEditors={files.availableEditors}
      openInShortcutEnabled={props.visible && shown}
      relativePath={surface.kind === "file" ? surface.relativePath : null}
      {...(attachment ? { attachment } : {})}
      keptDocumentPaths={props.keptDocumentPaths}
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
      workspaceMutationId={shown ? props.workspaceMutationId : workspaceMutationId}
    />
  );
}

function SelectedSurface(props: RightPanelSurfaceContentProps) {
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
            icon={<IssueGlyph.issue />}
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
    case "file":
      return null;
  }
}
