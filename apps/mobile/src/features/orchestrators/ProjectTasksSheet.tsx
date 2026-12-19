import { dispatchingQueuedMessageIdsAtom } from "../../state/use-thread-outbox";
import { useLaunchingThreads, usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useEnvironmentScope } from "../../state/session";
import { AuthSourceControlWriteScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  type ProjectWorkReceipts,
  projectWorkPage,
  PROJECT_TASK_STATES,
  projectTaskStateLabel,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type {
  ProjectTaskCursor,
  ProjectTasksInput,
  ProjectTaskState,
  ScopedProjectRef,
} from "@t3tools/contracts";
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
import { useAppActive } from "../../lib/appState";
import { useProject } from "../../state/entities";
import { orchestratorEnvironment, useCanReadProjectTasks } from "../../state/orchestrators";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { TaskRow, ActionRow } from "./TaskRow";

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
  const [cursors, setCursors] = useState<readonly ProjectTaskCursor[]>([]);
  const [selection, setSelection] = useState<ScopedThreadRef | null>(null);
  if (owner !== scope) {
    setOwner(scope);
    setSearch("");
    setState(initialState);
    setCursors([]);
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
            setCursors([]);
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
            setCursors([]);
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
          environmentId={environmentId}
          input={{ projectId, query, ...(state ? { state } : {}) }}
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

function TaskPages({
  children,
  connected,
  position,
  onOpen,
  environmentId,
  input,
}: {
  readonly position: WorkPosition;
  readonly connected: boolean;
  readonly onOpen?: OpenWorkThread | undefined;
  readonly environmentId: ScopedProjectRef["environmentId"];
  readonly input: ProjectTasksInput;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const focused = useIsFocused();
  const active = useAppActive();
  const { cursors, setCursors, receipts, setReceipts } = position;
  const cursor = cursors.at(-1);
  const { data, dataTimestamp, isPending, error, refresh } = useEnvironmentQuery(
    connected && focused && active
      ? orchestratorEnvironment.projectTasks({
          environmentId,
          input: cursor ? { ...input, cursor } : input,
        })
      : null,
  );
  const standings = useAtomValue(orchestratorEnvironment.projectStandingsAtom);
  const arrangement = useAtomValue(orchestratorEnvironment.arrangementAtom);
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const push = useOpenThread();
  const open = (ref: ScopedThreadRef, origin?: ScopedThreadRef["threadId"]) => {
    position.setSelection({ environmentId, threadId: origin ?? ref.threadId });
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
      task.projectId === input.projectId
        ? [[task.message.threadId, task] as const]
        : [],
    ),
  );
  const dispatching = useAtomValue(dispatchingQueuedMessageIdsAtom);
  const launching = useLaunchingThreads([]);
  const {
    items: rows,
    nextCursor: next,
    acknowledged,
  } = projectWorkPage(
    environmentId,
    cursor ? { ...input, cursor } : input,
    data ?? null,
    standings,
    arrangement,
    canWrite,
    [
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
    receipts,
    dataTimestamp,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the committed RPC observation in the inspector route before navigation detaches this pane.
  useLayoutEffect(() => {
    if (acknowledged !== receipts) setReceipts(acknowledged);
  }, [acknowledged, receipts, setReceipts]);
  const showFamily = !cursor && !input.query && !input.state;

  return (
    <ScrollView
      key={JSON.stringify([input.query, input.state, cursors.length])}
      automaticallyAdjustKeyboardInsets
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {!connected && <Text className="text-foreground-muted">{gt`Environment offline`}</Text>}
      {cursor ? (
        <ListSection>
          <ListActionRow
            icon="chevron.left"
            label={gt`Previous page`}
            onPress={() => setCursors(cursors.slice(0, -1))}
          />
        </ListSection>
      ) : null}
      {showFamily ? children : null}
      {rows.length ? (
        <ListSection>
          {rows.map((entry) => {
            const unsent = entry.creation === "unsent" ? pending.get(entry.threadId) : undefined;
            if (unsent)
              return (
                <ActionRow
                  key={entry.threadId}
                  label={unsent.title}
                  icon="clock"
                  description={gt`Unsent`}
                  onPress={() => open({ environmentId, threadId: entry.threadId })}
                  action={{
                    title: gt({ context: "verb, thread action" })`Delete`,
                    destructive: true,
                    run: () => confirmDeletePendingTask(unsent),
                  }}
                />
              );
            if (entry.creation === "sending")
              return (
                <ActionRow
                  key={entry.threadId}
                  label={entry.title}
                  icon="circle.dashed"
                  description={projectTaskStateLabel(entry.state, m)}
                  onPress={undefined}
                  action={null}
                />
              );
            return (
              <TaskRow
                key={entry.threadId}
                entry={entry}
                environmentId={environmentId}
                connected={connected}
                selected={
                  position.selection?.environmentId === environmentId &&
                  position.selection.threadId === entry.threadId
                }
                onOpen={(ref) => open(ref, entry.threadId)}
              />
            );
          })}
        </ListSection>
      ) : null}
      {error ? (
        <ListSection footer={error}>
          <ListActionRow label={gt`Retry`} onPress={refresh} />
        </ListSection>
      ) : connected && isPending ? (
        <AppActivityIndicator />
      ) : next ? (
        <ListSection>
          <ListActionRow
            icon="chevron.right"
            label={gt`Next page`}
            onPress={() => setCursors([...cursors, next])}
          />
        </ListSection>
      ) : (data || !connected) && !rows.length && !(showFamily && children) ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {cursor || input.query || input.state
            ? gt`No results found.`
            : gt`No tasks in this project.`}
        </Text>
      ) : null}
    </ScrollView>
  );
}
