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
  projectWorkPage,
  projectTaskStateLabel,
  projectWorkStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import {
  startOfToday,
  type WorkNode,
  workStanding,
  type WorkView,
  workView,
  workViewNodes,
} from "@t3tools/client-runtime/project-work";
import {
  type ProjectTaskCursor,
  type ProjectTaskGroup,
  projectTaskGroup,
  type ProjectTaskState,
} from "@t3tools/contracts/orchestrators";
import { type ScopedProjectRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, type TextInputInstance, View } from "react-native";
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
import { useNowMinuteMs } from "../../lib/clock";
import { useProject } from "../../state/entities";
import {
  orchestratorEnvironment,
  projectPromptsAtom,
  useCanReadProjectTasks,
} from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import {
  AnswerBlock,
  FoldGroup,
  Prompt,
  WORK_TONE_CLASS,
  WorkDetail,
  WorkRow,
  type WorkRowContext,
  type WorkTone,
} from "./ProjectWorkRows";
import { ActionRow } from "./TaskRow";
import { useFocusedFieldAnchor } from "./useFocusedFieldAnchor";

type WorkCursors = Readonly<Record<ProjectTaskGroup, readonly ProjectTaskCursor[]>>;
const FIRST_PAGES: WorkCursors = { open: [], finished: [] };
const LOUD: ReadonlySet<ProjectTaskState> = new Set(["needs-you", "working", "blocked"]);
/** Where a link into Work points: the fold that holds tasks in that state opens. */
const folds = (state: ProjectTaskState | undefined) => ({
  waiting: state !== undefined && projectTaskGroup(state) === "open" && !LOUD.has(state),
  finished: state !== undefined && projectTaskGroup(state) === "finished",
});
/** The width at which the selected task gets a pane beside the list, as on an iPad. */
export const TWO_PANES = 760;
export const LIST_WIDTH = 412;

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
  const [cursors, setCursors] = useState(FIRST_PAGES);
  const [expanded, setExpanded] = useState(() => folds(initialState));
  const [selection, setSelection] = useState<ScopedThreadRef | null>(null);
  if (owner !== scope) {
    setOwner(scope);
    setSearch("");
    setCursors(FIRST_PAGES);
    setExpanded(folds(initialState));
    setSelection(null);
    setReceipts(new Map());
  } else if (retain && receipts.size) {
    const kept = retain(receipts);
    if (kept !== receipts) setReceipts(kept);
  }
  return {
    search,
    setSearch,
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
}: {
  readonly position?: WorkPosition | undefined;
  readonly initialState?: ProjectTaskState | undefined;
  readonly onOpen?: OpenWorkThread | undefined;
  readonly projectRef: ScopedProjectRef;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const barOverlap = useBarOverlap();
  const { environmentId, projectId } = projectRef;
  const supported = useCanReadProjectTasks(environmentId);
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const local = useProjectWorkPosition(
    initialState,
    supported ? JSON.stringify([environmentId, projectId]) : null,
  );
  const current = position ?? local;
  const { search, setSearch, setCursors } = current;
  const inputRef = useRef<TextInputInstance>(null);
  const query = useDebouncedValue(search.trim(), 180);
  const label = gt`Search tasks`;
  return (
    <View className="flex-1 gap-3" style={{ paddingTop: barOverlap + 8 }}>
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
      </View>
      {supported ? (
        <TaskPages
          key={JSON.stringify([environmentId, projectId])}
          position={current}
          connected={connected}
          onOpen={onOpen}
          projectRef={projectRef}
          query={query}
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
  shippedSince,
  creations,
}: {
  readonly group: ProjectTaskGroup;
  readonly position: WorkPosition;
  readonly enabled: boolean;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
  /** Asks the first page how many tasks shipped since then. */
  readonly shippedSince?: string;
  readonly creations?: readonly ProjectWorkCreation[];
}) {
  const cursors = position.cursors[group];
  const cursor = cursors.at(-1);
  const input = {
    projectId,
    query,
    group,
    ...(cursor ? { cursor } : shippedSince ? { shippedSince } : {}),
  };
  const { data, dataTimestamp, isPending, error, refresh } = useEnvironmentQuery(
    enabled ? orchestratorEnvironment.projectTasks({ environmentId, input }) : null,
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
    rows: page.items,
    next: page.nextCursor,
    shipped: data?.shipped,
    acknowledged: page.acknowledged,
    cursors,
    setCursors: (next: readonly ProjectTaskCursor[]) =>
      position.setCursors({ ...position.cursors, [group]: next }),
    loading: enabled && !data && !error,
    isPending,
    error,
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
}: {
  readonly position: WorkPosition;
  readonly connected: boolean;
  readonly onOpen?: OpenWorkThread | undefined;
  readonly projectRef: ScopedProjectRef;
  readonly query: string;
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
  const [width, setWidth] = useState(0);
  const wide = width >= TWO_PANES;
  const shared = { position, enabled: connected && focused && active, projectRef, query };
  const current = useWorkPage({
    ...shared,
    group: "open",
    shippedSince: startOfToday(useNowMinuteMs()),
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
  const view = workView(
    [
      ...current.rows.filter((row) => !row.creation),
      ...closed.rows.filter((row) => !seen.has(row.threadId)),
    ],
    prompts,
    query,
    m,
  );
  const nodes = workViewNodes(view);
  const chosen = position.selection?.environmentId === environmentId ? position.selection : null;
  const shown = wide
    ? (nodes.find((node) => node.row.threadId === chosen?.threadId) ?? nodes[0] ?? null)
    : null;
  const context: WorkRowContext = {
    environmentId,
    connected,
    leadThreadId: lead?.threadId,
    selectedThreadId: wide ? (shown?.row.threadId ?? null) : (chosen?.threadId ?? null),
    onOpen: open,
    select: wide ? (threadId) => position.setSelection({ environmentId, threadId }) : undefined,
  };
  const filtered = query !== "";
  const family = filtered ? null : children;
  const finished = [...view.done, ...view.otherOutcomes];
  const empty = creations.length === 0 && view.empty;
  const more = current.next !== null || current.cursors.length > 0;
  const standing = workStanding(view.answerCount, current.shipped, m);
  const { expanded, setExpanded } = position;

  return (
    <View
      className="flex-1 flex-row"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <ScrollView
        {...fieldAnchor}
        automaticallyAdjustKeyboardInsets
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        style={wide ? { flexGrow: 0, width: LIST_WIDTH } : undefined}
        contentContainerClassName="gap-3 px-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {!connected && <Text className="text-foreground-muted">{gt`Environment offline`}</Text>}
        {empty ? null : (
          <Standing
            standing={standing}
            onShipped={() => setExpanded({ ...expanded, finished: true })}
          />
        )}
        <NeedsYou view={view} context={context} />
        <OpenGroup label={gt`Blocked`} nodes={view.blocked} tone="blocked" context={context} />
        <OpenGroup label={gt`Working now`} nodes={view.working} tone="working" context={context} />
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
        {view.waitingCount ? (
          <FoldGroup
            label={gt`Waiting`}
            count={`${view.waitingCount}${more ? "+" : ""}`}
            reveal={filtered || view.waitingOpen}
            expanded={expanded.waiting}
            onExpandedChange={(waiting) => setExpanded({ ...expanded, waiting })}
          >
            {view.waiting.map((node) => (
              <WorkRow key={node.row.threadId} context={context} node={node} />
            ))}
            <Pager page={current} />
          </FoldGroup>
        ) : (
          <Pager page={current} />
        )}
        {finished.length || closed.error || closed.next || closed.cursors.length ? (
          <FoldGroup
            label={gt`Finished`}
            finished
            count={`${closed.cursors.length * 40 + finished.length}${closed.next ? "+" : ""}`}
            reveal={filtered}
            expanded={expanded.finished}
            onExpandedChange={(open) => setExpanded({ ...expanded, finished: open })}
          >
            {finished.map((node) => (
              <WorkRow key={node.row.threadId} context={context} node={node} tone="finished" />
            ))}
            {closed.error ? <LoadError page={closed} /> : null}
            <Pager page={closed} />
          </FoldGroup>
        ) : null}
        {(current.loading || closed.loading) && empty ? (
          <AppActivityIndicator />
        ) : empty && !current.error && !closed.error && !family ? (
          filtered ? (
            <Text className="px-2 text-sm text-foreground-muted">{gt`No results found.`}</Text>
          ) : (
            <WorkEmpty />
          )
        ) : null}
        {family}
      </ScrollView>
      {wide ? <WorkPane view={view} node={shown} context={context} /> : null}
    </View>
  );
}

/** "2 need you · 3 shipped today". The shipped count opens the finished tasks. */
export function Standing({
  standing,
  onShipped,
}: {
  readonly standing: ReturnType<typeof workStanding>;
  readonly onShipped: () => void;
}) {
  return (
    <View className="flex-row flex-wrap items-center gap-x-1.5 px-2">
      <Text textRole="footnote" className="text-foreground-muted">
        {standing.need}
      </Text>
      {standing.shipped ? (
        <>
          <Text textRole="footnote" className="text-foreground-muted">
            ·
          </Text>
          <Pressable accessibilityRole="button" hitSlop={10} onPress={onShipped}>
            <Text textRole="footnote" className="text-primary-text">
              {standing.shipped}
            </Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );
}

export function WorkEmpty() {
  const gt = useGT();
  return (
    <View accessibilityRole="summary" className="items-center gap-1 px-6 py-10">
      <Text className="font-t3-medium text-foreground">{gt`No tasks yet`}</Text>
      <Text textRole="footnote" className="text-center text-foreground-muted">
        {gt`Ask the orchestrator for something. Each thing it takes on shows here, with the agents working on it.`}
      </Text>
    </View>
  );
}

export function NeedsYou({
  view,
  context,
  contextFor,
}: {
  readonly view: Pick<WorkView, "answers" | "answerCount">;
  readonly context: WorkRowContext;
  /** Where the blocks come from several projects, each one's own context. */
  readonly contextFor?: (answer: WorkView["answers"][number]) => WorkRowContext;
}) {
  const gt = useGT();
  if (!view.answers.length) return null;
  return (
    <View className="overflow-hidden rounded-2xl bg-warning pb-1">
      <GroupTitle label={gt`Needs you`} count={view.answerCount} tone="need" />
      {view.answers.map((answer) => (
        <AnswerBlock key={answer.key} context={contextFor?.(answer) ?? context} answer={answer} />
      ))}
    </View>
  );
}

/** The selected task beside a wide list: what it asks, then everything its row leaves out. */
export function WorkPane({
  view,
  node,
  context,
}: {
  readonly view: Pick<WorkView, "answers">;
  readonly node: WorkNode | null;
  readonly context: WorkRowContext;
}) {
  const gt = useGT();
  const m = useMessages();
  if (!node) return <View className="flex-1" />;
  const { row } = node;
  const answer = view.answers.find(({ tasks }) =>
    tasks.some((task) => task.threadId === row.threadId),
  );
  const tone: WorkTone = answer
    ? "need"
    : row.state === "blocked"
      ? "blocked"
      : row.state === "working"
        ? "working"
        : "waiting";
  return (
    <ScrollView
      key={row.threadId}
      className="flex-1 border-l border-border"
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 p-6"
    >
      <View className="gap-1">
        <Text textRole="footnote" className={cn("font-t3-medium", WORK_TONE_CLASS[tone])}>
          {answer ? gt`Needs you` : projectWorkStateLabel(row, m)}
        </Text>
        <Text accessibilityRole="header" textRole="title" className="text-foreground">
          {row.title}
        </Text>
      </View>
      {answer?.prompts.map((prompt) => (
        <Prompt key={prompt.key} context={context} prompt={prompt} tasks={answer.tasks} pane />
      ))}
      <WorkDetail context={context} node={node} pane />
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
  nodes,
  tone,
  context,
}: {
  readonly label: string;
  readonly nodes: readonly WorkNode[];
  readonly tone: WorkTone;
  readonly context: WorkRowContext;
}) {
  if (!nodes.length) return null;
  return (
    <View className="overflow-hidden rounded-2xl bg-grouped-card pb-1">
      <GroupTitle label={label} count={nodes.length} tone={tone} />
      {nodes.map((node) => (
        <WorkRow key={node.row.threadId} context={context} node={node} tone={tone} />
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
