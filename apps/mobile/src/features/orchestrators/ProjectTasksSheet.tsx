import { dispatchingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { useLaunchingThreads, usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useEnvironmentScope } from "../../state/session";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  type ProjectWorkReceipts,
  type ProjectWorkCreation,
  type ProjectWorkRow,
  projectWorkPage,
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import { projectWorkSections } from "@t3tools/client-runtime/project-work";
import {
  type ProjectTaskCursor,
  type ProjectTaskGroup,
  projectTaskGroup,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { ScrollView, type TextInputInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { useAppActive } from "../../lib/appState";
import { useProject } from "../../state/entities";
import {
  orchestratorEnvironment,
  projectPromptsAtom,
  useCanReadProjectTasks,
} from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  AnswerBlock,
  FoldGroup,
  WORK_TONE_CLASS,
  WorkRow,
  type WorkRowContext,
  type WorkTone,
} from "./ProjectWorkRows";
import { ActionRow } from "./TaskRow";
import { useFocusedFieldAnchor } from "./useFocusedFieldAnchor";

type WorkCursors = Readonly<Record<ProjectTaskGroup, readonly ProjectTaskCursor[]>>;
const FIRST_PAGES: WorkCursors = { open: [], finished: [] };
const FOLDED = { waiting: false, finished: false };

export function ProjectTasksSheet({ route }: StaticScreenProps<ScopedProjectRef>) {
  const gt = useGT();
  const navigation = useNavigation();
  const project = useProject(route.params);
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Work`} subtitle={project?.title} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ProjectWork projectRef={route.params} />
      </ScreenContent>
    </View>
  );
}

export function useProjectWorkPosition(
  initialState: ProjectTaskState | undefined,
  scope: string | null,
  retain?: (receipts: ProjectWorkReceipts) => ProjectWorkReceipts,
) {
  const [owner, setOwner] = useState(scope);
  const [receipts, setReceipts] = useState<ProjectWorkReceipts>(() => new Map());
  const [search, setSearch] = useState("");
  const [state, setState] = useState(initialState);
  const [cursors, setCursors] = useState(FIRST_PAGES);
  const [expanded, setExpanded] = useState(FOLDED);
  const [selection, setSelection] = useState<ScopedThreadRef | null>(null);
  if (owner !== scope) {
    setOwner(scope);
    setSearch("");
    setState(initialState);
    setCursors(FIRST_PAGES);
    setExpanded(FOLDED);
    setSelection(null);
    setReceipts(new Map());
  } else if (retain && receipts.size) {
    const kept = retain(receipts);
    if (kept !== receipts) setReceipts(kept);
  }
  return {
    search,
    setSearch,
    state,
    setState,
    cursors,
    setCursors,
    expanded,
    setExpanded,
    selection,
    setSelection,
    receipts,
    setReceipts,
  };
}
export type WorkPosition = ReturnType<typeof useProjectWorkPosition>;
type OpenWorkThread = (ref: ScopedThreadRef) => void;

export function ProjectWork({
  position,
  initialState,
  onOpen,
  projectRef,
  children,
  header,
}: {
  readonly header?: ReactNode;
  readonly position?: WorkPosition | undefined;
  readonly initialState?: ProjectTaskState | undefined;
  readonly onOpen?: OpenWorkThread | undefined;
  readonly projectRef: ScopedProjectRef;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const barOverlap = useBarOverlap();
  const { environmentId, projectId } = projectRef;
  const supported = useCanReadProjectTasks(environmentId);
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const local = useProjectWorkPosition(
    initialState,
    supported ? JSON.stringify([environmentId, projectId]) : null,
  );
  const current = position ?? local;
  const { search, setSearch, state, setState, setCursors } = current;
  const inputRef = useRef<TextInputInstance>(null);
  const query = useDebouncedValue(search.trim(), 180);
  const all = gt`All states`;
  const label = gt`Search tasks`;
  return (
    <View className="flex-1 gap-3" style={{ paddingTop: barOverlap + 8 }}>
      {header ? <View className="px-4">{header}</View> : null}
      <View className="flex-row items-center gap-2 px-4">
        <SearchField
          inputRef={inputRef}
          autoFocus={false}
          maxLength={256}
          accessibilityLabel={label}
          placeholder={label}
          clearAccessibilityLabel={gt`Clear search`}
          value={search}
          onChangeText={(value) => {
            setCursors(FIRST_PAGES);
            setSearch(value);
          }}
        />
        <ListFilterMenu
          label={state ? projectTaskStateLabel(state, m) : all}
          accessibilityLabel={gt`Status`}
          active={state !== undefined}
          actions={[
            { id: "all", title: all, state: !state ? "on" : "off" },
            ...PROJECT_TASK_STATES.map((id) => ({
              id,
              title: projectTaskStateLabel(id, m),
              state: id === state ? ("on" as const) : ("off" as const),
            })),
          ]}
          onSelect={(id) => {
            setCursors(FIRST_PAGES);
            setState(PROJECT_TASK_STATES.find((key) => key === id));
          }}
        />
      </View>
      {supported ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId])}
          position={current}
          connected={connected}
          onOpen={onOpen}
          projectRef={projectRef}
          query={query}
          state={state}
        >
          {children}
        </TaskPages>
      ) : (
        <Text className="px-4 text-foreground-muted">
          {connected ? gt`Not available on this environment` : gt`Environment offline`}
        </Text>
      )}
    </View>
  );
}

function useWorkPage({
  group,
  position,
  enabled,
  projectRef: { environmentId, projectId },
  query,
  state,
  creations,
}: {
  readonly group: ProjectTaskGroup;
  readonly position: WorkPosition;
  readonly enabled: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  readonly state: ProjectTaskState | undefined;
  readonly creations?: readonly ProjectWorkCreation[];
}) {
  const asked = state === undefined || projectTaskGroup(state) === group;
  const cursors = position.cursors[group];
  const cursor = cursors.at(-1);
  const input = {
    projectId,
    query,
    ...(state ? { state } : { group }),
    ...(cursor ? { cursor } : {}),
  };
  const { data, dataTimestamp, isPending, error, refresh } = useEnvironmentQuery(
    enabled && asked ? orchestratorEnvironment.projectTasks({ environmentId, input }) : null,
  );
  const page = projectWorkPage(
    environmentId,
    input,
    data ?? null,
    useAtomValue(orchestratorEnvironment.projectStandingsAtom),
    useAtomValue(orchestratorEnvironment.arrangementAtom),
    useEnvironmentScope(environmentId, AuthSourceControlWriteScope),
    creations,
    creations ? position.receipts : undefined,
    dataTimestamp,
  );
  return {
    rows: asked ? page.items : [],
    next: asked ? page.nextCursor : null,
    acknowledged: page.acknowledged,
    cursors,
    setCursors: (next: readonly ProjectTaskCursor[]) =>
      position.setCursors({ ...position.cursors, [group]: next }),
    loading: enabled && asked && !data && !error,
    isPending,
    error: asked ? error : null,
    refresh,
  };
}

type WorkPage = ReturnType<typeof useWorkPage>;

function TaskPages({
  children,
  connected,
  position,
  onOpen,
  projectRef,
  query,
  state,
}: {
  readonly position: WorkPosition;
  readonly connected: boolean;
  readonly onOpen?: OpenWorkThread | undefined;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  readonly state: ProjectTaskState | undefined;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const fieldAnchor = useFocusedFieldAnchor();
  const focused = useIsFocused();
  const active = useAppActive();
  const { environmentId, projectId } = projectRef;
  const { receipts, setReceipts } = position;
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const prompts = useAtomValue(projectPromptsAtom(projectRef, canWrite));
  const lead = useAtomValue(orchestratorEnvironment.arrangementAtom, ({ orchestrators }) =>
    orchestrators.find(
      (owner) => owner.environmentId === environmentId && owner.projectId === projectId,
    ),
  );
  const push = useOpenThread();
  const open = (ref: ScopedThreadRef, origin: ScopedThreadRef["threadId"]) => {
    position.setSelection({ environmentId, threadId: origin });
    (onOpen ?? push)(ref);
  };
  const selectDetail = useSelectWorkspaceDetail();
  const { confirmDeletePendingTask } = usePendingTaskListActions((params) =>
    selectDetail({ name: "Thread", params }),
  );
  const pending = new Map(
    usePendingNewTasks().flatMap((task) =>
      task.kind === "pending" &&
      task.environmentId === environmentId &&
      task.projectId === projectId
        ? [[task.message.threadId, task] as const]
        : [],
    ),
  );
  const dispatching = useAtomValue(dispatchingQueuedMessageIdsAtom);
  const launching = useLaunchingThreads([]);
  const shared = { position, enabled: connected && focused && active, projectRef, query, state };
  const current = useWorkPage({
    ...shared,
    group: "open",
    creations: [
      ...Array.from(pending.values(), (task) => ({
        environmentId,
        threadId: task.message.threadId,
        projectId: task.projectId,
        title: task.title,
        createdAt: task.createdAt,
        phase: dispatching[task.message.messageId] ? ("sending" as const) : ("unsent" as const),
      })),
      ...launching.map((chat) => ({
        environmentId: chat.environmentId,
        threadId: chat.id,
        projectId: chat.projectId,
        title: chat.title,
        createdAt: chat.createdAt,
        phase: "sending" as const,
      })),
    ],
  });
  const closed = useWorkPage({ ...shared, group: "finished" });
  const { acknowledged } = current;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the committed RPC observation in the inspector route before navigation detaches this pane.
  useLayoutEffect(() => {
    if (acknowledged !== receipts) setReceipts(acknowledged);
  }, [acknowledged, receipts, setReceipts]);
  const creations = current.rows.filter((row) => row.creation);
  const seen = new Set(current.rows.map((row) => row.threadId));
  const sections = projectWorkSections(
    [
      ...current.rows.filter((row) => !row.creation),
      ...closed.rows.filter((row) => !seen.has(row.threadId)),
    ],
    prompts,
    state ?? "all",
    query,
    m,
  );
  const context: WorkRowContext = {
    environmentId,
    connected,
    leadThreadId: lead?.threadId,
    selectedThreadId:
      position.selection?.environmentId === environmentId ? position.selection.threadId : null,
    onOpen: open,
  };
  const filtered = query !== "" || state !== undefined;
  const family = filtered ? null : children;
  const empty =
    creations.length +
      sections.answers.length +
      sections.blocked.length +
      sections.working.length +
      sections.waitingCount +
      sections.finished.length ===
    0;
  const more = current.next !== null || current.cursors.length > 0;

  return (
    <ScrollView
      {...fieldAnchor}
      automaticallyAdjustKeyboardInsets
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {!connected && <Text className="text-foreground-muted">{gt`Environment offline`}</Text>}
      {sections.answers.length ? (
        <View className="overflow-hidden rounded-2xl bg-warning pb-1">
          <GroupTitle label={gt`Needs your answer`} count={sections.answerCount} tone="need" />
          {sections.answers.map((answer) => (
            <AnswerBlock key={answer.key} context={context} answer={answer} />
          ))}
        </View>
      ) : null}
      <OpenGroup
        label={gt`Blocked`}
        rows={sections.blocked}
        tone="blocked"
        context={context}
        agentLine
      />
      <OpenGroup
        label={gt`Working now`}
        rows={sections.working}
        tone="working"
        context={context}
        agentLine
      />
      {creations.length ? (
        <ListSection>
          {creations.map((entry) => {
            const unsent = entry.creation === "unsent" ? pending.get(entry.threadId) : undefined;
            return unsent ? (
              <ActionRow
                key={entry.threadId}
                label={unsent.title}
                icon="clock"
                description={gt`Unsent`}
                onPress={() => open({ environmentId, threadId: entry.threadId }, entry.threadId)}
                action={{
                  title: gt({ context: "verb, thread action" })`Delete`,
                  destructive: true,
                  run: () => confirmDeletePendingTask(unsent),
                }}
              />
            ) : (
              <ActionRow
                key={entry.threadId}
                label={entry.title}
                icon="circle.dashed"
                description={projectTaskStateLabel(entry.state, m)}
                onPress={undefined}
                action={null}
              />
            );
          })}
        </ListSection>
      ) : null}
      {current.error ? <LoadError page={current} /> : null}
      {sections.waitingCount ? (
        <FoldGroup
          label={gt`Waiting`}
          count={`${sections.waitingCount}${more ? "+" : ""}`}
          reveal={filtered}
          expanded={position.expanded.waiting}
          onExpandedChange={(waiting) => position.setExpanded({ ...position.expanded, waiting })}
        >
          {sections.waiting.map((group) => (
            <View key={group.key}>
              <Text
                textRole="footnote"
                accessibilityRole="header"
                className="pe-4 ps-12 pt-2 font-t3-medium text-foreground-muted"
              >
                {`${group.label}  ${group.rows.length}`}
              </Text>
              {group.rows.map((row) => (
                <WorkRow key={row.threadId} context={context} row={row} tone="waiting" />
              ))}
            </View>
          ))}
          <Pager page={current} />
        </FoldGroup>
      ) : (
        <Pager page={current} />
      )}
      {sections.finished.length || closed.error || closed.next || closed.cursors.length ? (
        <FoldGroup
          label={gt`Finished`}
          finished
          count={`${closed.cursors.length * 40 + sections.finished.length}${closed.next ? "+" : ""}`}
          reveal={filtered}
          expanded={position.expanded.finished}
          onExpandedChange={(finished) => position.setExpanded({ ...position.expanded, finished })}
        >
          {sections.finished.map((row) => (
            <WorkRow key={row.threadId} context={context} row={row} tone="finished" />
          ))}
          {closed.error ? <LoadError page={closed} /> : null}
          <Pager page={closed} />
        </FoldGroup>
      ) : null}
      {(current.loading || closed.loading) && empty ? (
        <AppActivityIndicator />
      ) : empty && !current.error && !closed.error && !family ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {filtered ? gt`No results found.` : gt`No tasks in this project.`}
        </Text>
      ) : null}
      {family}
    </ScrollView>
  );
}

function GroupTitle({
  label,
  count,
  tone,
}: {
  readonly label: string;
  readonly count: number;
  readonly tone: WorkTone;
}) {
  return (
    <View accessible accessibilityRole="header" className="flex-row items-baseline gap-2 px-4 pt-3">
      <Text className={cn("shrink font-t3-bold", WORK_TONE_CLASS[tone])}>{label}</Text>
      <Text className="text-foreground-muted">{count}</Text>
    </View>
  );
}

function OpenGroup({
  label,
  rows,
  tone,
  context,
  agentLine = false,
}: {
  readonly label: string;
  readonly rows: readonly ProjectWorkRow[];
  readonly tone: WorkTone;
  readonly context: WorkRowContext;
  readonly agentLine?: boolean;
}) {
  if (!rows.length) return null;
  return (
    <View className="overflow-hidden rounded-2xl bg-grouped-card pb-1">
      <GroupTitle label={label} count={rows.length} tone={tone} />
      {rows.map((row) => (
        <WorkRow key={row.threadId} context={context} row={row} tone={tone} agentLine={agentLine} />
      ))}
    </View>
  );
}

function LoadError({ page }: { readonly page: WorkPage }) {
  const gt = useGT();
  return (
    <ListSection footer={page.error ?? ""}>
      <ListActionRow label={gt`Retry`} onPress={page.refresh} />
    </ListSection>
  );
}

function Pager({ page }: { readonly page: WorkPage }) {
  const gt = useGT();
  const { next, cursors } = page;
  if (!next && !cursors.length) return null;
  return (
    <View>
      {cursors.length ? (
        <ListActionRow
          icon="chevron.left"
          label={gt`Previous page`}
          onPress={() => page.setCursors(cursors.slice(0, -1))}
        />
      ) : null}
      {next ? (
        <ListActionRow
          icon="chevron.right"
          label={gt`Next page`}
          disabled={page.isPending}
          onPress={() => page.setCursors([...cursors, next])}
        />
      ) : null}
    </View>
  );
}
