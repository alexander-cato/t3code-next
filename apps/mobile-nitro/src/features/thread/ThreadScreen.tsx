import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import {
  threadCanStartHandoff,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveProjectDisplayTitle } from "@t3tools/client-runtime/state/project-grouping";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentProject,
  SYNCING_SHOW_DELAY_MS,
} from "@t3tools/client-runtime/state/shell";
import {
  deriveProviderSubagentStatus,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  formatModelSelectionEffort,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  historyGapSeamsByRow,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  createMessageReadReporter,
  createThreadVisitTracker,
  isExplicitThreadUnread,
  isUnreadHistoryMissing,
  isUnreadMessage,
  messageReadTarget,
  orchestratorReadThrough,
  readPositionSince,
  unreadGapBefore,
  type MessageReadTarget,
} from "@t3tools/client-runtime/state/thread-visits";
import {
  buildThreadFeed,
  createThreadFeedCache,
  createWorkRowCopyCoordinator,
  deriveThreadFeedPresentation,
  failedFeedRunIds,
  feedEntryHistoryEndOrdinal,
  isContextCompactionActivityGroup,
  messageFoldRunId,
  type ThreadFeedEntry,
  type WorkRowCopyCoordinator,
  threadFeedRunIsUnsettled,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  AuthOrchestrationOperateScope,
  isGlobalOrchestratorThreadId,
  isOrchestratorThreadId,
  isProviderNativeSubagentThread,
  type RunId,
  type ScopedThreadRef,
  type ThreadGuestMessage,
  type TurnItemId,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  type ScrollEvent,
  Text,
  useRootContext,
  View,
} from "nitro-ui-renderer";
import type { View as NativeView } from "nitro-ui-renderer/hybrids";
import { Button } from "../../ui/Button.tsx";

import { m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseInspectorSheet,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeviceSupportEnabled, useThreadDevicePreviewCount } from "../../state/device.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { usePromptSuggestion } from "./usePromptSuggestion.ts";
import { useCanMoveThreads } from "../../state/peerLinks.ts";
import { useServerBrowserEnabled, useThreadServerBrowserTabCount } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { shellEnvironment } from "../../state/shell.ts";
import { useTasksProjectId } from "../../state/orchestrators.ts";
import { resumeThreadRun, stopThread, useThreadRunControls } from "../../state/threadRun.ts";
import {
  composerSettingsAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  environmentThreads,
  projectAtomOrNone,
  threadEnvironment,
  unconfirmedEnvironmentAtom,
} from "../../state/threads.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { notifyClipboardWriteStart, subscribeClipboardWriteStart } from "../../platform/native.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  confirm,
  copyText,
  isListScrolling,
  showAlert,
  waitForScrollIdle,
} from "../../ui/uikit.ts";
import { BrowserPreviewScreen, useOpenBrowserPreview } from "../browser/BrowserPreviewScreen.tsx";
import { LocalPreviewScreen } from "../browser/LocalPreviewScreen.tsx";
import { ThreadBrowserFloat } from "../browser/ThreadBrowserFloat.tsx";
import { DevicePreviewScreen } from "../devices/DevicePreviewScreen.tsx";
import { ThreadFilesInspectorPane } from "../files/FilesScreen.tsx";
import { useThreadWorkspace } from "../files/threadWorkspace.ts";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands.ts";
import { prewarmMarkdown } from "../markdown/Markdown.tsx";
import { PendingReviewComments } from "../review/PendingReviewComments.tsx";
import { ThreadReviewScreen } from "../review/ThreadReviewScreen.tsx";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { ThreadTerminalScreen } from "../terminal/ThreadTerminalScreen.tsx";
import { useThreadTerminalMenu } from "../terminal/useThreadTerminalMenu.ts";
import { ChildThreadApprovals } from "./ChildThreadApprovals.tsx";
import { Composer, insertComposerCitation } from "./Composer.tsx";
import { useThreadContentInsets, useTimelineEmbedWidth } from "./embedWidth.ts";
import { GitOverviewScreen } from "./git/GitOverviewScreen.tsx";
import { useThreadGitMenu } from "./git/useThreadGitMenu.ts";
import { LinkedThreadScreen } from "./LinkedThreadScreen.tsx";
import { ProviderSubagentBar } from "./ProviderSubagentBar.tsx";
import { PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";
import { NextActions } from "./NextActions.tsx";
import {
  ThreadAgentsScreen,
  ThreadInlineWorkflowCards,
  ThreadStatusPills,
  useThreadHasSubagents,
} from "./ThreadAgentsScreen.tsx";
import {
  ThreadInspectorPreviewContext,
  type ThreadInspectorPreviewTarget,
} from "./threadInspectorContext.ts";
import { BackgroundWorkLine } from "./ThreadBackgroundWorkScreen.tsx";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar.tsx";
import { useCanShareWithGuest } from "./ThreadGuestShareScreen.tsx";
import { ThreadHandoffCard } from "./ThreadHandoffCard.tsx";
import {
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon.tsx";
import { ThreadSideChatsRow } from "./ThreadSideChatsRow.tsx";
import { MissingWorkspaceCard } from "./ThreadWorkspaceSheet.tsx";
import { useCanMoveThreadWorkspace, useMissingWorkspace } from "./useThreadWorkspace.ts";
import {
  createRunFoldExpansionController,
  INITIAL_RUN_FOLD_EXPANSION_STATE,
  isRunFoldLoadFailed,
} from "./runFoldExpansion.ts";
import { threadStreamHaptics } from "./threadStreamHaptics.ts";
import {
  LoadEarlier,
  PendingGuestMessageRow,
  type TimelineActions,
  TimelineContext,
  TimelineEntry,
  type TimelineRow,
} from "./Timeline.tsx";
import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard.tsx";
import {
  syncWorktreeSetupDetails,
  useWorktreeSetup,
  WorktreePreparingHeader,
  WorktreeSetupCard,
  type WorktreeSetupCardProps,
  worktreeSetupHandedOff,
} from "./WorktreeSetupCard.tsx";
import { resolveWorktreeSetupAnchorIndex } from "./worktreeSetupState.ts";

// UIKit reuses a cell only for items of its type. One type per entry kind hands a scrolled-in
// message a cell that already holds a message tree, so React updates it instead of rebuilding
// every native view (markdown text views included) on the main thread.
const ENTRY_CELL_TYPES = [
  "user-message",
  "assistant-message",
  "run-fold",
  "thinking",
  "work-toggle",
  "activity-group",
  "sent-message",
  "embed",
  "entry",
] as const;
type EntryCellType = (typeof ENTRY_CELL_TYPES)[number];

function entryCellType(entry: TimelineRow["entry"]): EntryCellType {
  switch (entry.type) {
    case "message":
      return entry.message.role === "user" ? "user-message" : "assistant-message";
    case "run-fold":
    case "thinking":
    case "work-toggle":
    case "activity-group":
    case "sent-message":
      return entry.type;
    case "viewed-images":
    case "html-render":
    case "mcp-app":
      return "embed";
    default:
      return "entry";
  }
}

type Rows = { [Type in EntryCellType]: TimelineRow } & {
  history: {
    readonly loading: boolean;
    readonly error: string | null;
    readonly hasMore: boolean;
    readonly seamItemId?: string;
  };
  worktreeSetup: { readonly setup: WorktreeSetupCardProps | null; readonly chipCarried: boolean };
  pendingGuest: { readonly guestName: string; readonly message: ThreadGuestMessage };
};

const threadVisitTracker = createThreadVisitTracker({
  threadShellAtom: environmentThreadShells.threadShellAtom,
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
  openOnly: true,
});

function ThreadReadReceipt({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  useAtomMount(threadVisitTracker(threadRef));
  return null;
}

const renderEntry = ({ item }: { readonly item: { readonly data: TimelineRow } }) => (
  <TimelineEntry row={item.data} />
);

const sameEntryRow = (
  left: { readonly data: TimelineRow },
  right: { readonly data: TimelineRow },
) =>
  left.data.entry === right.data.entry &&
  left.data.startsUnread === right.data.startsUnread &&
  left.data.unread === right.data.unread &&
  left.data.showAssistantMeta === right.data.showAssistantMeta &&
  left.data.compactionActive === right.data.compactionActive &&
  left.data.foldLoadFailed === right.data.foldLoadFailed &&
  left.data.worktreeSetupFold?.snapshot === right.data.worktreeSetupFold?.snapshot &&
  left.data.worktreeSetupFold?.turnStarted === right.data.worktreeSetupFold?.turnStarted &&
  left.data.dimmed === right.data.dimmed &&
  sameIds(left.data.expandedRowIds, right.data.expandedRowIds);

const sameHistoryRow = (
  left: { readonly data: Rows["history"] },
  right: { readonly data: Rows["history"] },
) =>
  left.data.loading === right.data.loading &&
  left.data.error === right.data.error &&
  left.data.hasMore === right.data.hasMore &&
  left.data.seamItemId === right.data.seamItemId;

const sameWorktreeSetupRow = (
  left: { readonly data: Rows["worktreeSetup"] },
  right: { readonly data: Rows["worktreeSetup"] },
) =>
  left.data.setup?.snapshot === right.data.setup?.snapshot &&
  left.data.setup?.turnStarted === right.data.setup?.turnStarted &&
  left.data.chipCarried === right.data.chipCarried;

const samePendingGuestRow = (
  left: { readonly data: Rows["pendingGuest"] },
  right: { readonly data: Rows["pendingGuest"] },
) => left.data.guestName === right.data.guestName && left.data.message === right.data.message;

const renderers = {
  ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, renderEntry])) as Record<
    EntryCellType,
    typeof renderEntry
  >),
  history: ({ item }: { readonly item: { readonly data: Rows["history"] } }) => (
    <LoadEarlier {...item.data} />
  ),
  worktreeSetup: ({ item }: { readonly item: { readonly data: Rows["worktreeSetup"] } }) =>
    item.data.setup === null ? (
      <WorktreePreparingHeader />
    ) : (
      <WorktreeSetupCard {...item.data.setup} chipCarried={item.data.chipCarried} />
    ),
  pendingGuest: ({ item }: { readonly item: { readonly data: Rows["pendingGuest"] } }) => (
    <PendingGuestMessageRow guestName={item.data.guestName} message={item.data.message} />
  ),
} satisfies ListRenderers<Rows>;

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left === right ||
  (left.length === right.length && left.every((id, index) => id === right[index]));

const NO_EXPANDED_ROWS: ReadonlyArray<string> = [];

function expandedIdsForEntry(
  entry: ThreadFeedEntry,
  expandedRows: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (entry.type !== "activity-group" || expandedRows.size === 0) return NO_EXPANDED_ROWS;
  let matchingIds: Array<string> | undefined;
  if (expandedRows.has(entry.id)) matchingIds = [entry.id];
  for (const activity of entry.activities) {
    if (expandedRows.has(activity.id)) (matchingIds ??= []).push(activity.id);
  }
  return matchingIds ?? NO_EXPANDED_ROWS;
}

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

type ThreadInspectorMode =
  | "files"
  | "git"
  | "review"
  | "terminal"
  | "agents"
  | "browser"
  | "device"
  | "preview";

export type ThreadInspectorPreviewProps = DetailRoutes["Thread"] & {
  readonly onMaximize: () => void;
  readonly onBackToAgents?: () => void;
};

/**
 * apps/mobile's thread sync status: cached messages are checking in while the environment is
 * connected, shown once that has lasted `SYNCING_SHOW_DELAY_MS`. A thread that reads live can
 * still be behind while its socket has not answered since the app came back.
 */
function useSyncingMessages(threadRef: ScopedThreadRef, hasDetail: boolean) {
  const { environmentId, threadId } = threadRef;
  // A stream error keeps `cached` but shows as an error, so it never reads as syncing.
  const status = useAtomValue(environmentThreads.stateAtom(environmentId, threadId), (result) => {
    const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
    return Option.isSome(state.error) ? null : state.status;
  });
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const checkingIn =
    hasDetail &&
    connected &&
    (status === "cached" || status === "synchronizing" || (unconfirmed && status === "live"));
  const [shown, setShown] = useState(false);
  if (!checkingIn && shown) setShown(false);
  useEffect(() => {
    if (!checkingIn) return;
    const timer = setTimeout(() => setShown(true), SYNCING_SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [checkingIn]);
  return checkingIn && shown;
}

export function ThreadScreen(props?: { readonly inspectorPreview?: ThreadInspectorPreviewProps }) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom");
  const screenController = useRootContext();
  const contentSides = useThreadContentInsets();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["Thread"];
  const inspectorPreview = props?.inspectorPreview;
  const params = inspectorPreview ?? routeParams;
  const { environmentId, threadId } = params;
  const canUseInspectorColumn = useCanUseSplitInspector() && inspectorPreview === undefined;
  const canUseInspector = useCanUseInspectorSheet() && inspectorPreview === undefined;
  const split = useOptionalSplitView();
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const [inspectorTerminalId, setInspectorTerminalId] = useState<string | undefined>(undefined);
  const [previewTarget, setPreviewTarget] = useState<ThreadInspectorPreviewTarget | null>(null);
  const environmentLabel = useAtomValue(
    settingsTargetsAtom,
    (targets) => targets.find((entry) => entry.environmentId === environmentId)?.label,
  );
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const viewed = focused && foreground && inspectorPreview === undefined;
  useAtomMount(threadStreamHaptics(threadRef));

  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const backgroundRunId = useAtomValue(environmentThreadDetails.backgroundRunIdAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const syncingMessages = useSyncingMessages(threadRef, thread !== null);
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const detailReadPosition = useAtomValue(environmentThreadDetails.readPositionAtom(threadRef));
  const detailReadResetId = useAtomValue(environmentThreadDetails.readResetIdAtom(threadRef));
  const detailVisitedAt = useAtomValue(environmentThreadDetails.lastVisitedAtAtom(threadRef));
  const readPosition = shell === null ? detailReadPosition : shell.source.readPosition;
  const readResetId = shell === null ? detailReadResetId : shell.source.readResetId;
  const visitedAt =
    shell === null
      ? detailVisitedAt === null
        ? null
        : DateTime.formatIso(detailVisitedAt)
      : shell.lastVisitedAt;
  const [readWindow, setReadWindow] = useState(() => ({
    viewed,
    since: readPositionSince(readPosition, visitedAt),
    resetId: readResetId,
  }));
  if (
    (shell !== null || thread !== null) &&
    ((viewed && !readWindow.viewed) ||
      readResetId !== readWindow.resetId ||
      (readWindow.since === undefined && visitedAt !== undefined))
  ) {
    setReadWindow({
      viewed,
      since: readPositionSince(readPosition, visitedAt),
      resetId: readResetId,
    });
  } else if (viewed !== readWindow.viewed) {
    setReadWindow({ ...readWindow, viewed });
  }
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const windowsHost =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.platform.os ===
    "windows";
  const {
    hasMoreHistory,
    loading: historyLoading,
    error: historyError,
    gaps: historyGaps,
  } = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const userInput = requests?.userInputs.find((request) => !request.decisionCard) ?? null;
  const runControls = useThreadRunControls(threadRef);
  const [feedCache] = useState(createThreadFeedCache);
  const [foldExpansionState, setFoldExpansionState] = useState(INITIAL_RUN_FOLD_EXPANSION_STATE);
  const [foldExpansion] = useState(() =>
    createRunFoldExpansionController({
      loadAnchor: async (workAnchorId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.loadEarlierHistory,
          {
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId, workAnchorId },
          },
          { reportFailure: false },
        );
        return result._tag === "Success" && result.value._tag !== "error";
      },
      onStateChange: setFoldExpansionState,
    }),
  );
  useEffect(() => {
    foldExpansion.activate();
    return () => foldExpansion.dispose();
  }, [foldExpansion]);
  const { expandedRuns, failedAnchorsByRun } = foldExpansionState;
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, sameEntryRow])) as Record<
          EntryCellType,
          typeof sameEntryRow
        >),
        history: sameHistoryRow,
        worktreeSetup: sameWorktreeSetupRow,
        pendingGuest: samePendingGuestRow,
      },
    }),
  );
  // This screen shows one thread of one environment for its lifetime, so the run names the target.
  const confirmedStopRunIds = useRef(new Set<RunId>());
  const stop = async () => {
    const runId = runControls.interruptibleRunId;
    if (runId === null) return;
    if (!confirmedStopRunIds.current.has(runId)) {
      const confirmed = await confirm({
        title: m(msg("Stop agent?")),
        message: m(msg`Stop ${{ label: shell?.title ?? params.title }}?`),
        confirmText: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      // The run can end, or another start, while the alert is up.
      const current = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef));
      const runtime = current === null ? null : deriveThreadRuntime(current.projection);
      if (!threadRuntimeHasInterruptibleRun(runtime) || runtime?.activeRunId !== runId) return;
      confirmedStopRunIds.current.add(runId);
    }
    void stopThread(threadRef, runId);
  };
  const missingWorkspace = useMissingWorkspace(shell);
  const resume = async () => {
    if (missingWorkspace !== null) return;
    await resumeThreadRun(
      threadRef,
      appAtomRegistry.get(composerSettingsAtom(threadRef)).modelSelection ?? null,
    );
  };

  const toolCallVisibility = useAtomValue(preferencesAtom, (p) => p.toolCallVisibility);
  const projectId = shell?.projectId ?? thread?.projection.thread.projectId ?? null;
  const tasksProjectId = useTasksProjectId(threadRef, projectId);
  const project = useAtomValue(projectAtomOrNone(environmentId, projectId));
  const projectGroupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  // A stable selector runs once per change to the project list, not once per render.
  const selectProjectTitle = useCallback(
    (projects: ReadonlyArray<EnvironmentProject>) =>
      project === null
        ? null
        : resolveProjectDisplayTitle(project, projects, {
            sidebarProjectGroupingMode: projectGroupingMode,
            sidebarProjectGroupingOverrides: {},
          }),
    [project, projectGroupingMode],
  );
  // The route's subtitle stands in until the project reaches this client.
  const threadProjectTitle =
    useAtomValue(environmentProjects.projectsAtom, selectProjectTitle) ?? params.subtitle;
  const global = isGlobalOrchestratorThreadId(threadId);
  const projectTitle = global ? m(msg("All projects")) : threadProjectTitle;

  const workRowCopyRef = useRef<WorkRowCopyCoordinator | null>(null);
  useEffect(() => {
    return () => {
      workRowCopyRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (projectId === null || global) return;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId }),
    );
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (
      project === null ||
      config === null ||
      isScratchProject(project, config.scratchWorkspaceRoot)
    ) {
      return;
    }
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId === environmentId && last.projectId === projectId) return;
    void savePreferences({ lastThreadProject: { environmentId, projectId } });
  }, [environmentId, projectId, global]);

  const projection = thread?.projection ?? null;
  const promptSuggestion = usePromptSuggestion(environmentId, shell, projection?.runs ?? []);
  const isProviderSubagent = shell !== null && isProviderNativeSubagentThread(shell.source);
  const handoffClosesComposer = shell !== null && threadHandoffClosesComposer(shell.handoff);
  const canMoveThreads = useCanMoveThreads(environmentId);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(environmentId) &&
    shell !== null &&
    shell.archivedAt === null &&
    shell.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(shell.handoff);
  const hostPressure = useThreadHostPressureNote(environmentId, threadId);
  const guestShare = useThreadGuestShare(threadRef);
  const pendingGuestMessages = useMemo(
    () => guestShare?.messages.filter((message) => message.status === "pending") ?? [],
    [guestShare],
  );

  const { cwd } = useThreadWorkspace(threadRef);
  const activeInspectorMode: ThreadInspectorMode = (() => {
    if (chosenInspectorMode !== null) {
      if (chosenInspectorMode === "files" && cwd === null) return "git";
      if (chosenInspectorMode === "preview" && previewTarget === null) {
        return cwd === null ? "git" : "files";
      }
      return chosenInspectorMode;
    }
    return cwd === null ? "git" : "files";
  })();

  const openInspectorMode = useCallback(
    (mode: ThreadInspectorMode) => {
      if (!canUseInspector || split === null) return;
      setChosenInspectorMode(mode);
      split.showInspector();
    },
    [canUseInspector, split],
  );
  const toggleInspectorMode = useCallback(
    (mode: ThreadInspectorMode) => {
      if (!canUseInspector || split === null) return;
      if (split.isInspectorVisible && activeInspectorMode === mode) {
        split.hideInspector();
      } else {
        setChosenInspectorMode(mode);
        split.showInspector();
      }
    },
    [activeInspectorMode, canUseInspector, split],
  );
  const openInspectorPreview = useCallback(
    (target: ThreadInspectorPreviewTarget) => {
      if (!canUseInspectorColumn || split === null) return;
      if (
        target.type === "thread" &&
        target.environmentId === environmentId &&
        target.threadId === threadId
      ) {
        split.hideInspector();
        return;
      }
      setPreviewTarget(target);
      setChosenInspectorMode("preview");
      split.showInspector();
    },
    [canUseInspectorColumn, environmentId, split, threadId],
  );

  const threadInspectorShortcuts = useMemo(
    () =>
      canUseInspectorColumn ? (["agents", "files", "terminal", "review"] as const) : ([] as const),
    [canUseInspectorColumn],
  );
  useHardwareKeyboardCommand(threadInspectorShortcuts, (command) => {
    if (!canUseInspectorColumn) return false;
    if (command === "agents") {
      toggleInspectorMode("agents");
      return true;
    }
    if (command === "files") {
      if (cwd === null) return false;
      toggleInspectorMode("files");
      return true;
    }
    if (command === "terminal") {
      toggleInspectorMode("terminal");
      return true;
    }
    if (command === "review") {
      toggleInspectorMode("review");
      return true;
    }
    return false;
  });

  const gitMenu = useThreadGitMenu({
    threadRef,
    projection,
    navigation,
    ...(canUseInspector
      ? {
          ...(canUseInspectorColumn ? { onOpenReview: () => openInspectorMode("review") } : {}),
          onOpenGitOverview: () => openInspectorMode("git"),
        }
      : {}),
  });
  const terminalMenuItems = useThreadTerminalMenu({
    threadRef,
    navigation,
    ...(canUseInspectorColumn
      ? {
          onOpenTerminal: (terminalId?: string) => {
            setInspectorTerminalId(terminalId);
            openInspectorMode("terminal");
          },
        }
      : {}),
  });
  const canShareWithGuest = useCanShareWithGuest(environmentId);
  const { totalCount: linkedPullRequests, hasOverflow: hasLinkedPullRequestOverflow } =
    gitMenu.linkedPullRequests;
  const hasSubagents = useThreadHasSubagents(inspectorPreview === undefined ? threadRef : null);
  const openAgents = () => {
    if (canUseInspectorColumn) toggleInspectorMode("agents");
    else navigation.push("ThreadAgents", threadRef);
  };
  const hasDevin = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors.includes("devin") === true,
  );
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  // A thread bound for a worktree opens there or not at all, never in the project's own checkout.
  const requiresWorktreePath = useMemo(
    () =>
      projection === null ||
      projection.runs.findLast((run) => run.workspacePreparation !== undefined)
        ?.workspacePreparation?.type === "worktree",
    [projection],
  );
  const editorCwd = requiresWorktreePath ? (worktreePath ?? shell?.worktreePath ?? null) : cwd;
  const openInDevin = async () => {
    if (editorCwd === null || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      shellEnvironment.openInEditor,
      { environmentId, input: { cwd: editorCwd, editor: "devin" } },
      { reportFailure: false },
    );
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    void showAlert(
      m(msg`Open in ${{ editor: "Devin" }}`),
      errorDisplayMessage(error, m) ?? String(error),
    );
  };
  const locale = useLocale();
  const embedWidth = useTimelineEmbedWidth();

  const canContinueElsewhere =
    canMoveThreads &&
    shell !== null &&
    !isProviderSubagent &&
    shell.handoff?.state !== "departed" &&
    shell.handoff?.state !== "departing";

  // apps/mobile reaches these from its command palette and the thread row; Nitro has no palette.
  const threadMenuItems = [
    ...(!global && hasDevin && editorCwd !== null
      ? [
          {
            id: "thread-open-in-devin",
            title: m(msg`Open in ${{ editor: "Devin" }}`),
            icon: "desktopcomputer",
            ...(environmentLabel === undefined ? {} : { subtitle: environmentLabel }),
            disabled: !canOperate,
            onPress: () => void openInDevin(),
          },
        ]
      : []),
    ...(hasSubagents
      ? [
          {
            id: "thread-agents",
            title: m(msg("Agents")),
            icon: "person.2",
            onPress: openAgents,
          },
        ]
      : []),
    ...(linkedPullRequests > 0 && !hasLinkedPullRequestOverflow
      ? [
          {
            id: "thread-pull-requests",
            title: m(msg("Linked pull requests")),
            icon: "arrow.triangle.pull",
            subtitle: m(
              msg`${plural({ count: linkedPullRequests }, { other: part`${{ count: linkedPullRequests }} linked` })}`,
            ),
            onPress: () => navigation.push("ThreadPullRequests", threadRef),
          },
        ]
      : []),
    ...(canShareWithGuest
      ? [
          {
            id: "thread-share-guest",
            title: m(msg("Share with guest")),
            icon: "person.badge.plus",
            onPress: () => navigation.push("ThreadGuestShare", threadRef),
          },
        ]
      : []),
    ...(canMoveWorkspace
      ? [
          {
            id: "thread-move-workspace",
            title: m(msg("Move to project…")),
            icon: "folder",
            disabled: !threadRuntimeCanArchive(shell.runtime),
            onPress: () => navigation.push("ThreadWorkspace", { ...threadRef, mode: "project" }),
          },
        ]
      : []),
    ...(canContinueElsewhere
      ? [
          {
            id: "thread-handoff",
            title: m(msg("Continue on another machine")),
            icon: "arrow.up.right",
            disabled: !threadRuntimeCanArchive(shell.runtime),
            onPress: () => navigation.push("ThreadHandoff", threadRef),
          },
        ]
      : []),
  ];
  const serverBrowserEnabled = useServerBrowserEnabled(environmentId);
  const browserTabCount = useThreadServerBrowserTabCount({
    environmentId,
    threadId,
    enabled: serverBrowserEnabled,
  });
  const deviceSupportEnabled = useDeviceSupportEnabled(environmentId);
  const devicePreviewCount = useThreadDevicePreviewCount({
    environmentId,
    threadId,
    enabled: deviceSupportEnabled,
  });
  const openBrowserPreviewScreen = useOpenBrowserPreview(environmentId, threadId);
  const openBrowserPreview = () => {
    if (canUseInspectorColumn) toggleInspectorMode("browser");
    else openBrowserPreviewScreen();
  };
  const openDevicePreview = () => {
    if (canUseInspectorColumn) toggleInspectorMode("device");
    else navigation.push("ThreadDevicePreview", { environmentId, threadId });
  };
  const previewRevision =
    previewTarget === null
      ? ""
      : previewTarget.type === "localPreview"
        ? `local:${previewTarget.environmentId}:${previewTarget.url}`
        : previewTarget.type === "linkedThread"
          ? `linked:${previewTarget.viaEnvironmentId}:${previewTarget.environmentId}:${previewTarget.threadId}:${previewTarget.fromAgents ? "agents" : ""}`
          : `thread:${previewTarget.environmentId}:${previewTarget.threadId}:${previewTarget.fromAgents ? "agents" : ""}`;
  const inspectorConfig: SplitInspectorConfig | null = !canUseInspector
    ? null
    : {
        active: activeInspectorMode,
        revision: `${cwd ?? ""}|${inspectorTerminalId ?? ""}|${previewRevision}`,
        panes: [
          ...(cwd === null
            ? []
            : [
                {
                  key: "files",
                  title: m(msg({ context: "screen title, workspace files" })`Files`),
                  render: () => (
                    <ThreadFilesInspectorPane
                      environmentId={environmentId}
                      threadId={threadId}
                      onSelectFile={(path) =>
                        navigation.push("ThreadFile", { environmentId, threadId, path })
                      }
                    />
                  ),
                },
              ]),
          {
            key: "git",
            title: m(msg({ context: "screen title" })`Git`),
            render: () => (
              <GitOverviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onReviewChanges: () => {
                    if (canUseInspectorColumn) {
                      openInspectorMode("review");
                    } else {
                      navigation.push("ThreadReview", { environmentId, threadId });
                    }
                  },
                }}
              />
            ),
          },
          {
            key: "review",
            title: m(msg({ context: "screen title, thread code review" })`Review`),
            render: () => (
              <ThreadReviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onMaximize: () => {
                    navigation.push("ThreadReview", { environmentId, threadId });
                  },
                }}
              />
            ),
          },
          {
            key: "terminal",
            title: m(msg({ context: "screen title" })`Terminal`),
            render: () => (
              <ThreadTerminalScreen
                inspector={{
                  environmentId,
                  threadId,
                  terminalId: inspectorTerminalId,
                  onSelectTerminalId: setInspectorTerminalId,
                  onMaximize: (activeTerminalId) => {
                    navigation.push("ThreadTerminal", {
                      environmentId,
                      threadId,
                      terminalId: activeTerminalId,
                    });
                  },
                  onClose: () => split?.hideInspector(),
                }}
              />
            ),
          },
          {
            key: "agents",
            title: m(msg("Agents")),
            render: () => (
              <ThreadInspectorPreviewContext.Provider
                value={canUseInspectorColumn ? openInspectorPreview : null}
              >
                <ThreadAgentsScreen inspector={{ environmentId, threadId }} />
              </ThreadInspectorPreviewContext.Provider>
            ),
          },
          {
            key: "browser",
            title: m(msg({ context: "screen title" })`Browser`),
            headerShown: false,
            render: () => (
              <BrowserPreviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onClose: () => split?.hideInspector(),
                  onMaximize: (tabId) => {
                    navigation.push("ThreadBrowserPreview", {
                      environmentId,
                      threadId,
                      ...(tabId === null ? {} : { tabId }),
                    });
                  },
                }}
              />
            ),
          },
          {
            key: "device",
            title: m(msg({ context: "screen title" })`Devices`),
            headerShown: false,
            render: () => (
              <DevicePreviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onClose: () => split?.hideInspector(),
                  onMaximize: (deviceKey) => {
                    navigation.push("ThreadDevicePreview", {
                      environmentId,
                      threadId,
                      ...(deviceKey === null ? {} : { deviceKey }),
                    });
                  },
                }}
              />
            ),
          },
          ...(previewTarget === null
            ? []
            : [
                {
                  key: "preview",
                  title:
                    previewTarget.type === "localPreview"
                      ? m(msg({ context: "screen title" })`Browser`)
                      : (previewTarget.title ?? m(msg("Thread"))),
                  headerShown: previewTarget.type !== "localPreview",
                  render: () => {
                    if (previewTarget.type === "localPreview") {
                      return (
                        <LocalPreviewScreen
                          key={`${previewTarget.environmentId}:${previewTarget.url}`}
                          inspector={{
                            environmentId: previewTarget.environmentId,
                            url: previewTarget.url,
                            onClose: () => split?.hideInspector(),
                            onMaximize: (url) => {
                              navigation.push("ThreadLocalPreview", {
                                environmentId: previewTarget.environmentId,
                                url,
                              });
                            },
                          }}
                        />
                      );
                    }
                    if (previewTarget.type === "linkedThread") {
                      return (
                        <LinkedThreadScreen
                          key={`${previewTarget.viaEnvironmentId}:${previewTarget.environmentId}:${previewTarget.threadId}`}
                          inspector={{
                            viaEnvironmentId: previewTarget.viaEnvironmentId,
                            environmentId: previewTarget.environmentId,
                            threadId: previewTarget.threadId,
                            label: previewTarget.label,
                            ...(previewTarget.title === undefined
                              ? {}
                              : { title: previewTarget.title }),
                            ...(previewTarget.fromAgents
                              ? { onBackToAgents: () => openInspectorMode("agents") }
                              : {}),
                            onMaximize: () => {
                              navigation.push("LinkedThread", {
                                viaEnvironmentId: previewTarget.viaEnvironmentId,
                                environmentId: previewTarget.environmentId,
                                threadId: previewTarget.threadId,
                                label: previewTarget.label,
                                ...(previewTarget.title === undefined
                                  ? {}
                                  : { title: previewTarget.title }),
                              });
                            },
                          }}
                        />
                      );
                    }
                    return (
                      <ThreadScreen
                        key={`${previewTarget.environmentId}:${previewTarget.threadId}`}
                        inspectorPreview={{
                          environmentId: previewTarget.environmentId,
                          threadId: previewTarget.threadId,
                          title: previewTarget.title,
                          subtitle: "",
                          ...(previewTarget.fromAgents
                            ? { onBackToAgents: () => openInspectorMode("agents") }
                            : {}),
                          onMaximize: () => {
                            navigation.push("Thread", {
                              environmentId: previewTarget.environmentId,
                              threadId: previewTarget.threadId,
                              title: previewTarget.title,
                              subtitle: "",
                            });
                          },
                        }}
                      />
                    );
                  },
                },
              ]),
        ],
      };

  // apps/mobile shows these beside its floating working control; here they are header buttons.
  const headerActions = [
    ...(inspectorPreview === undefined && tasksProjectId !== null
      ? [{ id: "project-tasks", title: m(msg("Project tasks")), systemImage: "list.bullet" }]
      : []),
    ...(inspectorPreview === undefined &&
    isOrchestratorThreadId(threadId) &&
    shell?.archivedAt === null
      ? [
          {
            id: "orchestrator-hub",
            title: m(msg("Open orchestrator hub")),
            systemImage: "person.2",
          },
        ]
      : []),
    ...(inspectorPreview?.onBackToAgents === undefined
      ? []
      : [
          {
            id: "back-to-agents",
            title: m(msg("Agents")),
            systemImage: "chevron.left",
          },
        ]),
    ...(inspectorPreview === undefined
      ? []
      : [
          {
            id: "maximize",
            title: m(msg("Expand")),
            systemImage: "arrow.up.left.and.arrow.down.right",
          },
        ]),
    ...(hasSubagents && inspectorPreview === undefined
      ? [
          {
            id: "agents",
            title: m(msg("Agents")),
            systemImage: "person.2",
          },
        ]
      : []),
    ...(hostPressure === null
      ? []
      : [
          {
            id: "host-pressure",
            title: hostPressure.title,
            systemImage: "exclamationmark.triangle",
          },
        ]),
    ...(devicePreviewCount > 0 && inspectorPreview === undefined
      ? [
          {
            id: "devices",
            title: m(
              msg`${plural({ count: devicePreviewCount }, { "=1": "View device", other: part`View ${{ count: devicePreviewCount }} devices` })}`,
            ),
            systemImage: "iphone",
          },
        ]
      : []),
    ...(browserTabCount > 0 && inspectorPreview === undefined
      ? [
          {
            id: "browser",
            title: m(
              msg`${plural({ count: browserTabCount }, { "=1": "View browser", other: part`View ${{ count: browserTabCount }} browser tabs` })}`,
            ),
            systemImage: "globe",
          },
        ]
      : []),
    ...(global || cwd === null || inspectorPreview !== undefined
      ? []
      : [
          { id: "files", title: m(msg("Files")), systemImage: "folder" },
          ...(Platform.OS === "android"
            ? [
                {
                  id: "git",
                  title: m(msg({ context: "screen title" })`Git`),
                  systemImage: "arrow.triangle.branch",
                },
                {
                  id: "terminal",
                  title: m(msg({ context: "screen title" })`Terminal`),
                  systemImage: "terminal",
                },
              ]
            : []),
        ]),
    ...(canUseInspectorColumn && cwd === null
      ? [{ id: "inspector", title: m(msg("Toggle inspector")), systemImage: "sidebar.right" }]
      : []),
  ];

  const { latestRun, runlessWorkStartedAt, activeWorkStartedAt, providerSubagentStatus } =
    useMemo(() => {
      if (projection === null) {
        return {
          latestRun: null,
          runlessWorkStartedAt: null,
          activeWorkStartedAt: null,
          providerSubagentStatus: null,
        };
      }
      const latestRun = deriveThreadActivityRun(projection);
      const backgroundReport = backgroundRunId !== null && latestRun?.runId === backgroundRunId;
      const runtime = deriveThreadStructureRuntime(projection);
      const runlessWorkStartedAt = deriveRunlessWorkStartedAt(projection);
      return {
        latestRun: backgroundReport ? null : latestRun,
        runlessWorkStartedAt,
        activeWorkStartedAt: backgroundReport
          ? null
          : (resolveThreadWorkingStartedAt({ latestRun, runtime }) ?? runlessWorkStartedAt),
        providerSubagentStatus: deriveProviderSubagentStatus(projection),
      };
    }, [projection, backgroundRunId]);

  const userMessages = useMemo(
    () =>
      items.flatMap((row) =>
        row.item.type === "user_message"
          ? [
              {
                id: row.item.messageId,
                createdAt: DateTime.formatIso(row.item.startedAt ?? row.item.updatedAt),
              },
            ]
          : [],
      ),
    [items],
  );
  const retryablePreparation = useMemo(
    () =>
      projection !== null &&
      workspacePreparationRetryRunIds(projection.runs, projection.turnItems).size > 0,
    [projection],
  );
  const { visible: worktreeSetupSnapshot } = useWorktreeSetup({
    environmentId,
    threadId,
    preparing: latestRun?.status === "preparing" || shell?.runtime?.status === "preparing",
    hasWorktree: shell?.worktreePath != null,
    retryablePreparation,
    runs: projection?.runs ?? [],
    userMessages,
  });
  const setupTurnStarted = latestRun?.startedAt != null;
  const worktreeSetupProps = useMemo<WorktreeSetupCardProps | null>(
    () =>
      worktreeSetupSnapshot === null
        ? null
        : {
            snapshot: worktreeSetupSnapshot,
            turnStarted: setupTurnStarted,
            onCancel: () =>
              void runAtomCommand(
                appAtomRegistry,
                vcsEnvironment.cancelWorktreeSetup,
                { environmentId, input: { threadId } },
                { reportFailure: false },
              ),
            onWorkLocally: null,
          },
    [worktreeSetupSnapshot, setupTurnStarted, environmentId, threadId],
  );
  const preparingWorktree =
    worktreeSetupProps === null &&
    (latestRun?.status === "preparing" || shell?.runtime?.status === "preparing");

  useEffect(() => {
    syncWorktreeSetupDetails(worktreeSetupProps);
  }, [worktreeSetupProps]);

  const viewport = useRef<NativeView | null>(null);
  const mountedReadCells = useRef(new Map<string, NativeView>());
  const frame = useRef<number | null>(null);
  const [engagedResetId, setEngagedResetId] = useState(readResetId);
  const resetBlocked = engagedResetId !== readResetId;
  const [unreadJump, setUnreadJump] = useState<Pick<ListItem<Rows>, "key" | "type"> | null>(null);
  const [anchorItem, setAnchorItem] = useState<Pick<ListItem<Rows>, "key" | "type"> | undefined>();
  const [readAnchorTopInset, setReadAnchorTopInset] = useState(
    () => screenController.view.safeAreaInsets.top,
  );
  const pendingUnreadJump = useRef(false);
  const [readHistoryMissing, setReadHistoryMissing] = useState(false);
  const [readGapItemId, setReadGapItemId] = useState<string | null>(null);
  const scrollOffset = useRef(0);
  const resetScrollOffset = useRef(0);
  const readRows = useRef<{
    readonly snapshot: ReturnType<typeof rows.getSnapshot>;
    readonly unread: ReturnType<typeof rows.getSnapshot>["entries"];
    readonly oldest: MessageReadTarget | undefined;
  } | null>(null);
  const [reader] = useState(() =>
    createMessageReadReporter(async (target, resetId) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.visit,
        {
          environmentId,
          input: {
            threadId,
            visitedAt: target.at,
            read: { itemId: target.itemId, ...(resetId === undefined ? {} : { resetId }) },
          },
        },
        { reportFailure: false },
      );
      return result._tag === "Success";
    }),
  );
  const sampleReadCells = () => {
    const bounds = viewport.current?.getFrameInWindow();
    const snapshot = rows.getSnapshot();
    if (readRows.current?.snapshot !== snapshot) {
      const firstMessage = snapshot.entries.find(
        ({ item }) =>
          "entry" in item.data &&
          item.data.entry.type === "message" &&
          item.data.entry.message.projectedItem?.visibility === "local",
      );
      const entry =
        firstMessage && "entry" in firstMessage.item.data ? firstMessage.item.data.entry : null;
      readRows.current = {
        snapshot,
        unread: snapshot.entries.filter(({ item }) => "unread" in item.data && item.data.unread),
        oldest:
          entry?.type === "message"
            ? messageReadTarget(entry.message.projectedItem, entry.createdAt)
            : undefined,
      };
    }
    const { unread, oldest } = readRows.current;
    const first = unread[0]?.item;
    const firstEntry = first && "entry" in first.data ? first.data.entry : undefined;
    const firstTarget =
      firstEntry?.type === "message"
        ? messageReadTarget(firstEntry.message.projectedItem, firstEntry.createdAt)
        : undefined;
    const firstGap = unreadGapBefore(historyGaps, readPosition?.ordinal, firstTarget);
    setReadGapItemId(firstGap?.seamItemId ?? null);
    const historyMissing = isUnreadHistoryMissing(
      hasMoreHistory,
      { position: readPosition, since: visitedAt },
      oldest,
    );
    setReadHistoryMissing(historyMissing);
    let summary: MessageReadTarget | undefined;
    let candidate: MessageReadTarget | undefined;
    let firstVisible = false;
    if (bounds !== undefined && bounds.height > 0) {
      const earned = reader.earnedOrdinal(readResetId) ?? -Infinity;
      const viewportTop = Math.max(bounds.y, screenController.view.safeAreaInsets.top);
      const cellIsVisible = (id: string, fromTop: boolean) => {
        const cell = mountedReadCells.current.get(id)?.getFrameInWindow();
        if (cell === undefined || cell.height <= 0) return false;
        if (fromTop && cell.y < viewportTop - 1) return false;
        const overlap =
          Math.min(bounds.y + bounds.height, cell.y + cell.height) - Math.max(viewportTop, cell.y);
        return overlap >= Math.min(cell.height, bounds.height * 0.2) - 1;
      };
      const lastUnread = unread.at(-1)?.item;
      const reply = lastUnread && "entry" in lastUnread.data ? lastUnread.data.entry : undefined;
      if (reply?.type === "message" && cellIsVisible(reply.id, false)) {
        summary = orchestratorReadThrough(
          threadId,
          latestRun,
          readPosition,
          reply.message,
          messageReadTarget(reply.message.projectedItem, reply.createdAt),
        );
      }
      for (const { item } of unread) {
        if (!("entry" in item.data) || item.data.entry.type !== "message") break;
        const entry = item.data.entry;
        const target = messageReadTarget(entry.message.projectedItem, entry.createdAt);
        const visible = cellIsVisible(entry.id, true);
        if (item === first) firstVisible = visible;
        if ((target?.ordinal ?? Infinity) <= earned) continue;
        if (
          unreadGapBefore(historyGaps, Math.max(readPosition?.ordinal ?? -Infinity, earned), target)
        )
          break;
        if (!visible) break;
        if (entry.message.streaming) break;
        candidate = target;
      }
      if (candidate === undefined && readPosition !== undefined && latestRun?.completedAt) {
        const last = snapshot.entries.find(
          ({ item }) =>
            "entry" in item.data &&
            item.data.entry.type === "message" &&
            item.data.entry.message.projectedItem?.item.id === readPosition.itemId &&
            item.data.entry.message.runId === latestRun.runId,
        );
        const entry = last && "entry" in last.item.data ? last.item.data.entry : null;
        if (entry?.type === "message" && cellIsVisible(entry.id, false)) {
          const point = messageReadTarget(entry.message.projectedItem, entry.createdAt);
          if (point !== undefined) candidate = { ...point, completedAt: latestRun.completedAt };
        }
      }
    }
    const outsideView = firstVisible && !resetBlocked ? undefined : first;
    setUnreadJump((current) =>
      current?.key === outsideView?.key
        ? current
        : outsideView === undefined
          ? null
          : { key: outsideView.key, type: outsideView.type },
    );
    if (
      pendingUnreadJump.current &&
      !historyMissing &&
      firstGap === undefined &&
      first !== undefined
    ) {
      pendingUnreadJump.current = false;
      setAnchorItem({ key: first.key, type: first.type });
    } else if (firstVisible) {
      setAnchorItem(undefined);
    }
    reader.observe(
      viewed && !syncingMessages && !resetBlocked
        ? (summary ?? (historyMissing ? undefined : candidate))
        : undefined,
      readResetId,
    );
  };
  const sampleReadCellsRef = useRef(sampleReadCells);
  useInsertionEffect(() => {
    sampleReadCellsRef.current = sampleReadCells;
  });
  const scheduleReadSample = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      sampleReadCellsRef.current();
    });
  }, []);
  const attachViewport = useCallback(
    (view: NativeView | null) => {
      viewport.current = view;
      scheduleReadSample();
    },
    [scheduleReadSample],
  );
  const onReadScroll = useCallback(
    ({ contentOffset }: ScrollEvent) => {
      scrollOffset.current = contentOffset.y;
      if (resetBlocked && Math.abs(resetScrollOffset.current - contentOffset.y) >= 32)
        setEngagedResetId(readResetId);
      scheduleReadSample();
    },
    [readResetId, resetBlocked, scheduleReadSample],
  );
  const registerReadCell = useCallback(
    (id: string, view: NativeView | null) => {
      if (view === null) mountedReadCells.current.delete(id);
      else mountedReadCells.current.set(id, view);
      scheduleReadSample();
    },
    [scheduleReadSample],
  );
  useEffect(() => {
    resetScrollOffset.current = scrollOffset.current;
    if (!viewed) reader.flush();
    scheduleReadSample();
    const unsubscribe = rows.subscribe(scheduleReadSample);
    return () => {
      unsubscribe();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      reader.pause();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- remeasure native cells when the viewport becomes readable or has a new marker
  }, [rows, reader, viewed, syncingMessages, readResetId, resetBlocked, scheduleReadSample]);
  useEffect(() => () => reader.finish(), [reader]);

  // The native List owns its rows outside React; the feed builder reuses its unchanged prefix.
  useEffect(() => {
    const feed = buildThreadFeed(items, {
      ...(projection ? { attempts: projection.attempts, nodes: projection.nodes } : {}),
      cache: feedCache,
      resolve: m,
      locale,
    });
    const explicitReadAnchor = readPosition?.before ? readPosition : undefined;
    const readBoundary = explicitReadAnchor
      ? feed.find(
          (entry) =>
            entry.type === "message" &&
            entry.message.projectedItem?.item.id === explicitReadAnchor.itemId,
        )
      : undefined;
    const revealedMessageId = readBoundary?.type === "message" ? readBoundary.message.id : null;
    const present = (expanded: ReadonlySet<RunId>) =>
      deriveThreadFeedPresentation(
        feed,
        latestRun,
        expanded,
        expandedGroups,
        worktreeSetupProps !== null && !setupTurnStarted ? null : activeWorkStartedAt,
        runlessWorkStartedAt !== null,
        feedCache,
        { toolCallVisibility, revealedMessageId, windowsHost },
        m,
        locale,
      );
    const initial = present(expandedRuns);
    const unreadFold =
      revealedMessageId !== null && !initial.some((entry) => entry.id === revealedMessageId)
        ? messageFoldRunId(feed, revealedMessageId, initial)
        : null;
    const presented =
      unreadFold !== null && !expandedRuns.has(unreadFold)
        ? present(new Set(expandedRuns).add(unreadFold))
        : initial;
    foldExpansion.syncPresentedFolds(presented);
    const unsettledRunId = threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
    const failedRunIds = failedFeedRunIds(feed, latestRun);
    const lastAnswerByRun = new Map<RunId, string>();
    for (const entry of feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.runId)
        lastAnswerByRun.set(entry.message.runId, entry.message.id);
    }
    const terminalAnswers = new Set(lastAnswerByRun.values());
    const showSetupFoldChip =
      worktreeSetupProps !== null &&
      worktreeSetupHandedOff(worktreeSetupProps) &&
      worktreeSetupProps.snapshot.phase === "running";
    const setupFoldRowId = showSetupFoldChip
      ? presented.find((entry) => entry.type === "run-fold" && entry.workingSince !== undefined)?.id
      : undefined;
    const setupAnchorIndex = resolveWorktreeSetupAnchorIndex(
      presented,
      worktreeSetupProps !== null && worktreeSetupHandedOff(worktreeSetupProps)
        ? worktreeSetupProps.snapshot
        : null,
    );

    const explicitlyUnreadRun =
      readPosition === undefined && isExplicitThreadUnread(visitedAt, latestRun?.completedAt)
        ? latestRun?.runId
        : undefined;
    const unreadEntries = new Set(
      presented.flatMap((entry) => {
        const target =
          entry.type === "message"
            ? messageReadTarget(entry.message.projectedItem, entry.createdAt)
            : undefined;
        return target !== undefined &&
          ((explicitlyUnreadRun !== undefined &&
            entry.type === "message" &&
            entry.message.runId === explicitlyUnreadRun) ||
            isUnreadMessage(target, readPosition, visitedAt))
          ? [entry.id]
          : [];
      }),
    );
    const firstUnread = unreadEntries.values().next().value;
    const toRow = (entry: ThreadFeedEntry): ListItem<Rows> => {
      const message = entry.type === "message" ? entry.message : null;
      const showAssistantMeta =
        message !== null &&
        message.role === "assistant" &&
        terminalAnswers.has(message.id) &&
        !message.streaming &&
        !(unsettledRunId !== null && message.runId === unsettledRunId) &&
        !(message.runId !== null && failedRunIds.has(message.runId));
      const compactionActive =
        entry.type === "activity-group" &&
        isContextCompactionActivityGroup(entry) &&
        unsettledRunId !== null &&
        entry.runId === unsettledRunId &&
        entry.activities[0]?.projectedItem.item.status === "running";
      return {
        type: entryCellType(entry),
        key: entry.id,
        data: {
          entry,
          expandedRowIds: expandedIdsForEntry(entry, expandedRows),
          showAssistantMeta,
          compactionActive,
          foldLoadFailed: isRunFoldLoadFailed(entry, failedAnchorsByRun),
          dimmed: syncingMessages,
          startsUnread: entry.id === firstUnread,
          unread: unreadEntries.has(entry.id),
          ...(entry.id === setupFoldRowId ? { worktreeSetupFold: worktreeSetupProps } : {}),
        },
      };
    };

    const listed: Array<ListItem<Rows>> = [];
    const gapSeams = historyGapSeamsByRow(historyGaps, presented, feedEntryHistoryEndOrdinal);
    const addGapControls = (entryId: string | null) => {
      for (const seamItemId of gapSeams.get(entryId) ?? []) {
        listed.push({
          type: "history",
          key: `history-gap:${seamItemId}`,
          data: { loading: historyLoading, error: null, hasMore: true, seamItemId },
        });
      }
    };
    for (let index = 0; index < presented.length; index += 1) {
      addGapControls(presented[index]!.id);
      listed.push(toRow(presented[index]!));
      if (index === setupAnchorIndex && (worktreeSetupProps !== null || preparingWorktree)) {
        listed.push({
          type: "worktreeSetup",
          key: `worktree-setup:${threadId}`,
          data: { setup: worktreeSetupProps, chipCarried: setupFoldRowId !== undefined },
        });
      }
    }
    addGapControls(null);
    if (setupAnchorIndex < 0 && (worktreeSetupProps !== null || preparingWorktree)) {
      listed.push({
        type: "worktreeSetup",
        key: `worktree-setup:${threadId}`,
        data: { setup: worktreeSetupProps, chipCarried: setupFoldRowId !== undefined },
      });
    }
    if (hasMoreHistory || historyError !== null) {
      listed.unshift({
        type: "history",
        key: "history",
        data: {
          loading: historyLoading,
          error: historyError === null ? null : threadErrorText(historyError, m),
          hasMore: hasMoreHistory,
        },
      });
    }
    for (const pending of pendingGuestMessages) {
      listed.push({
        type: "pendingGuest",
        key: `pending-guest:${pending.id}`,
        data: {
          guestName: guestShare?.guestName ?? m(msg("Guest")),
          message: pending,
        },
      });
    }

    // Retaining row versions alone still queues a UIKit snapshot.
    if (
      rows.itemCount !== listed.length ||
      listed.some((item, index) => {
        const previous = rows.getItem(index);
        if (previous.type !== item.type || previous.key !== item.key) return true;
        if (previous.type === "history" || item.type === "history") {
          return (
            previous.type !== "history" ||
            item.type !== "history" ||
            !sameHistoryRow(previous, item)
          );
        }
        if (previous.type === "worktreeSetup" || item.type === "worktreeSetup") {
          return (
            previous.type !== "worktreeSetup" ||
            item.type !== "worktreeSetup" ||
            !sameWorktreeSetupRow(previous, item)
          );
        }
        if (previous.type === "pendingGuest" || item.type === "pendingGuest") {
          return (
            previous.type !== "pendingGuest" ||
            item.type !== "pendingGuest" ||
            !samePendingGuestRow(previous, item)
          );
        }
        return !sameEntryRow(previous, item);
      })
    ) {
      if (rows.itemCount > 0 && isListScrolling()) {
        let cancelled = false;
        void waitForScrollIdle().then(() => {
          if (!cancelled) rows.replaceData(listed);
        });
        return () => {
          cancelled = true;
        };
      }
      rows.replaceData(listed);
    }
    // Pre-parse and warm-layout nearby assistant messages (newest first) off the scroll critical path.
    if (embedWidth > 0) {
      let prewarmed = 0;
      for (let index = presented.length - 1; index >= 0 && prewarmed < 30; index -= 1) {
        const entry = presented[index]!;
        if (
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          !entry.message.streaming &&
          entry.message.text.trim().length > 0
        ) {
          prewarmMarkdown(entry.message.text, theme, m, { splitImages: true, width: embedWidth });
          prewarmed += 1;
        } else if (entry.type === "sent-message" && entry.text.trim().length > 0) {
          prewarmMarkdown(entry.text, theme, m, { splitImages: true, width: embedWidth });
          prewarmed += 1;
        }
      }
    }
  }, [
    activeWorkStartedAt,
    embedWidth,
    expandedGroups,
    expandedRows,
    expandedRuns,
    failedAnchorsByRun,
    feedCache,
    foldExpansion,
    guestShare?.guestName,
    hasMoreHistory,
    historyError,
    historyGaps,
    historyLoading,
    items,
    latestRun,
    locale,
    m,
    pendingGuestMessages,
    preparingWorktree,
    projection,
    readPosition,
    visitedAt,
    rows,
    runlessWorkStartedAt,
    setupTurnStarted,
    syncingMessages,
    theme,
    threadId,
    toolCallVisibility,
    windowsHost,
    worktreeSetupProps,
  ]);

  const canQuote = !isProviderSubagent && !handoffClosesComposer && canOperate;
  useEffect(
    () => navigation.addListener("blur", () => workRowCopyRef.current?.cancel()),
    [navigation],
  );
  useEffect(() => subscribeClipboardWriteStart(() => workRowCopyRef.current?.cancel()), []);

  const markMessageUnread = useCallback(
    (fromItemId: TurnItemId) => {
      reader.reset();
      void runAtomCommand(appAtomRegistry, threadEnvironment.markUnread, {
        environmentId,
        input: { threadId, fromItemId },
      });
    },
    [environmentId, threadId, reader],
  );
  const actions = useMemo<TimelineActions>(
    () => ({
      threadRef,
      registerReadCell,
      markMessageUnread: canOperate ? markMessageUnread : null,
      workspaceRoot: cwd,
      canQuote,
      onQuote: (citation) => insertComposerCitation(threadRef, citation),
      copyWorkRow: (request, onCopied) => {
        let coordinator = workRowCopyRef.current;
        if (coordinator === null) {
          coordinator = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
          workRowCopyRef.current = coordinator;
        }
        void coordinator.copy({
          ...request,
          resolve: mNow,
          fetchTurnItem: async (input, signal) => {
            const atom = orchestrationEnvironment.turnItem({ environmentId, input });
            const result = await executeAtomQuery(appAtomRegistry, atom, {
              label: atom.label?.[0] ?? "turn-item",
              reportFailure: false,
              signal,
            });
            return result._tag === "Success" ? result.value.item : null;
          },
          onCopy: (rowId, value) => {
            copyText(value);
            onCopied?.(rowId);
          },
        });
      },
      toggleRow: (rowId, groupId) => {
        setExpandedRows((current) => toggled(current, rowId));
        // A lone call stands in for its group: they open and close together.
        if (groupId !== undefined) setExpandedGroups((current) => toggled(current, groupId));
      },
      toggleGroup: (groupId) => setExpandedGroups((current) => toggled(current, groupId)),
      toggleFold: (runId, deferredWorkItemIds) => foldExpansion.toggle(runId, deferredWorkItemIds),
      loadEarlier: (gapSeamItemId) =>
        void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
          environmentId,
          input: { threadId, ...(gapSeamItemId === undefined ? {} : { gapSeamItemId }) },
        }),
    }),
    [
      canOperate,
      canQuote,
      cwd,
      environmentId,
      foldExpansion,
      markMessageUnread,
      registerReadCell,
      threadId,
      threadRef,
    ],
  );

  const timeline = (
    <View ref={attachViewport} layout={{ flex: 1 }}>
      <List
        dataSource={rows}
        renderers={renderers}
        anchorItem={anchorItem}
        onScroll={onReadScroll}
        estimatedItemSize={140}
        // List anchors measure from section padding, inside the viewport covered by the bar.
        contentPadding={{
          left: contentSides.left,
          right: contentSides.right,
          top: readAnchorTopInset + 8,
          bottom: 12,
        }}
        layout={{ flex: 1 }}
      />
    </View>
  );

  const unreadControl =
    unreadJump === null && !readHistoryMissing && readGapItemId === null ? null : (
      <View layout={{ alignItems: "center", paddingTop: 4, paddingBottom: 4 }}>
        <Button
          compact
          tone="secondary"
          label={m(msg("Jump to first unread"))}
          disabled={historyLoading}
          onPress={() => {
            setEngagedResetId(readResetId);
            setReadAnchorTopInset((current) =>
              Math.max(current, screenController.view.safeAreaInsets.top),
            );
            if (readHistoryMissing || readGapItemId !== null) {
              pendingUnreadJump.current = true;
              void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
                environmentId,
                input: {
                  threadId,
                  ...(readGapItemId !== null && !readHistoryMissing
                    ? { gapSeamItemId: readGapItemId }
                    : readPosition === undefined
                      ? {}
                      : { throughEntryId: readPosition.itemId, detach: true }),
                },
              });
            } else if (unreadJump !== null) {
              setAnchorItem(unreadJump);
            }
            scheduleReadSample();
          }}
        />
      </View>
    );

  const providerSubagentProvider =
    isProviderSubagent && shell
      ? (providers.find((candidate) => candidate.instanceId === shell.modelSelection.instanceId) ??
        null)
      : null;
  const providerSubagentModel =
    providerSubagentProvider && shell
      ? (providerSubagentProvider.models.find(
          (candidate) => candidate.slug === shell.modelSelection.model,
        ) ?? null)
      : null;

  return (
    <ThreadInspectorPreviewContext.Provider
      value={canUseInspectorColumn ? openInspectorPreview : null}
    >
      <TimelineContext.Provider value={actions}>
        {viewed ? <ThreadReadReceipt threadRef={threadRef} /> : null}
        {canUseInspector ? <SplitInspector config={inspectorConfig} /> : null}
        {/* Native keyboard avoidance: the composer (last child) rides the keyboard, the list gains inset. */}
        <KeyboardInset anchorsToEnd layout={{ flex: 1 }} style={{ background: theme.screen }}>
          <NavigationBar
            minimization="automatic"
            title={{
              text: global ? m(msg("Global orchestrator")) : (shell?.title ?? params.title),
              // A running git action shows here, like apps/mobile's progress toast.
              subtitle:
                gitMenu.busy ??
                (syncingMessages
                  ? m(msg("Syncing messages…"))
                  : environmentLabel !== undefined
                    ? `${projectTitle} · ${environmentLabel}`
                    : projectTitle),
            }}
            {...(inspectorPreview !== undefined
              ? {}
              : global
                ? { menu: { title: m(msg("More actions")), items: threadMenuItems } }
                : {
                    menus: [
                      {
                        id: "git",
                        title: gitMenu.title,
                        icon: "point.topleft.down.curvedto.point.bottomright.up",
                        items: [...gitMenu.items, ...threadMenuItems],
                      },
                      ...(terminalMenuItems.length === 0
                        ? []
                        : [
                            {
                              id: "terminal",
                              title: m(msg("Terminal")),
                              icon: "terminal",
                              items: terminalMenuItems,
                            },
                          ]),
                    ],
                  })}
            {...(headerActions.length === 0
              ? {}
              : {
                  actions: {
                    items: headerActions,
                    onSelect: (id) => {
                      if (id === "project-tasks" && tasksProjectId !== null) {
                        navigation.push("ProjectTasks", {
                          environmentId,
                          projectId: tasksProjectId,
                        });
                      } else if (id === "orchestrator-hub") {
                        navigation.push("Orchestrators", threadRef);
                      } else if (id === "back-to-agents") {
                        inspectorPreview?.onBackToAgents?.();
                      } else if (id === "maximize") {
                        inspectorPreview?.onMaximize();
                      } else if (id === "agents") {
                        openAgents();
                      } else if (id === "host-pressure" && hostPressure !== null) {
                        showThreadHostPressureNote(hostPressure);
                      } else if (id === "devices") {
                        openDevicePreview();
                      } else if (id === "browser") {
                        openBrowserPreview();
                      } else if (id === "git") {
                        if (canUseInspector) toggleInspectorMode("git");
                        else navigation.push("GitOverview", { environmentId, threadId });
                      } else if (id === "terminal") {
                        if (canUseInspectorColumn) toggleInspectorMode("terminal");
                        else navigation.push("ThreadTerminal", { environmentId, threadId });
                      } else if (id === "inspector") {
                        toggleInspectorMode(activeInspectorMode);
                      } else if (canUseInspector) {
                        toggleInspectorMode("files");
                      } else {
                        navigation.push("ThreadFiles", { environmentId, threadId });
                      }
                    },
                  },
                })}
          />
          {timeline}
          {items.length === 0 &&
          !preparingWorktree &&
          worktreeSetupProps === null &&
          activeWorkStartedAt === null &&
          pendingGuestMessages.length === 0 &&
          !historyLoading &&
          !hasMoreHistory ? (
            <EmptyThreadPlaceholder left={contentSides.left} right={contentSides.right} />
          ) : null}
          {inspectorPreview === undefined ? (
            <ThreadBrowserFloat
              environmentId={environmentId}
              threadId={threadId}
              enabled={serverBrowserEnabled}
              onOpen={openBrowserPreview}
            />
          ) : null}
          {isProviderSubagent && shell ? (
            <View
              layout={{
                position: "absolute",
                left: contentSides.left + 12,
                right: contentSides.right + 12,
                bottom: insets.bottom + 8,
                gap: 6,
              }}
            >
              {unreadControl}
              <ThreadHandoffCard thread={shell} />
              <ChildThreadApprovals threadRef={threadRef} />
              <ProviderSubagentBar
                provider={providerSubagentProvider}
                modelLabel={
                  providerSubagentModel?.name ?? formatModelSlugName(shell.modelSelection.model)
                }
                effortLabel={formatModelSelectionEffort(
                  shell.modelSelection,
                  providerSubagentProvider?.models,
                )}
                status={providerSubagentStatus}
                inspect={
                  providerSubagentProvider?.driver === "antigravity"
                    ? { environmentId, threadId }
                    : null
                }
                onOpenParent={
                  shell.lineage.parentThreadId === null
                    ? null
                    : () =>
                        navigation.push("Thread", {
                          environmentId,
                          threadId: shell.lineage.parentThreadId!,
                          title: "",
                          subtitle: "",
                        })
                }
              />
            </View>
          ) : handoffClosesComposer && shell ? (
            <View
              layout={{
                position: "absolute",
                left: contentSides.left + 12,
                right: contentSides.right + 12,
                bottom: insets.bottom + 8,
                gap: 6,
              }}
            >
              {unreadControl}
              <ThreadHandoffCard thread={shell} />
            </View>
          ) : (
            <Composer
              threadRef={threadRef}
              bottomInset={insets.bottom}
              workspaceMissing={missingWorkspace !== null}
              run={{
                controls: runControls,
                approvals: userInput === null ? (requests?.approvals ?? []) : [],
                promptSuggestion: approval === null && userInput === null ? promptSuggestion : null,
                onStop: stop,
                onResume: resume,
              }}
              accessory={
                <>
                  {unreadControl}
                  {shell && missingWorkspace ? (
                    <MissingWorkspaceCard thread={shell} workspace={missingWorkspace} />
                  ) : null}
                  {shell ? <ThreadHandoffCard thread={shell} /> : null}
                  {shell ? (
                    <UsageLimitRecoveryCard
                      key={shell.latestRun?.runId}
                      thread={shell}
                      environmentId={environmentId}
                    />
                  ) : null}
                  <ChildThreadApprovals threadRef={threadRef} />
                  <ThreadGuestShareBar threadRef={threadRef} canOperateThread={canOperate} />
                  <ThreadSideChatsRow environmentId={environmentId} threadId={threadId} />
                  <BackgroundWorkLine threadRef={threadRef} canOperate={canOperate} />
                  <NextActions
                    threadRef={threadRef}
                    decisions={requests?.userInputs.filter((request) => request.decisionCard) ?? []}
                    shell={shell}
                    previousVisit={readWindow.since}
                    canOperate={canOperate}
                  />
                  <ThreadInlineWorkflowCards threadRef={threadRef} />
                  <ThreadStatusPills
                    threadRef={threadRef}
                    queuedCount={runControls.queuedCount}
                    onOpenAgents={
                      canUseInspectorColumn ? () => toggleInspectorMode("agents") : undefined
                    }
                  />
                  <PendingReviewComments
                    threadRef={threadRef}
                    onOpenReview={() =>
                      canUseInspectorColumn
                        ? openInspectorMode("review")
                        : navigation.push("ThreadReview", { environmentId, threadId })
                    }
                  />
                  {approval ? (
                    <PendingApprovalCard
                      key={approval.requestId}
                      threadRef={threadRef}
                      approval={approval}
                      canOperate={canOperate}
                    />
                  ) : userInput ? (
                    <PendingUserInputCard
                      key={userInput.requestId}
                      threadRef={threadRef}
                      request={userInput}
                      canOperate={canOperate}
                      onStop={runControls.interruptibleRunId === null ? null : stop}
                    />
                  ) : null}
                </>
              }
            />
          )}
        </KeyboardInset>
      </TimelineContext.Provider>
    </ThreadInspectorPreviewContext.Provider>
  );
}

/** Mounted only when the thread is empty, so reading top safe area never runs during timeline scroll. */
function EmptyThreadPlaceholder(props: { readonly left: number; readonly right: number }) {
  const theme = useTheme();
  const m = useMessages();
  const vertical = useSafeArea("top", "bottom");
  return (
    <View
      layout={{
        position: "absolute",
        top: vertical.top,
        left: props.left + 24,
        right: props.right + 24,
        bottom: vertical.bottom + 84,
        justifyContent: "center",
        alignItems: "center",
        gap: 8,
      }}
    >
      <Text
        fontSize={18}
        lineHeight={24}
        fontWeight="bold"
        color={theme.foreground}
        textAlign="center"
        numberOfLines={0}
      >
        {m(msg("No conversation yet"))}
      </Text>
      <Text
        fontSize={14}
        lineHeight={20}
        color={theme.secondary}
        textAlign="center"
        numberOfLines={0}
        layout={{ maxWidth: 320 }}
      >
        {m(msg("Ask the agent to inspect the repo, run a command, or continue the active thread."))}
      </Text>
    </View>
  );
}
