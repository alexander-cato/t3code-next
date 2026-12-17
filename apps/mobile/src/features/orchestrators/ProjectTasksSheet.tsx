import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useIsFocused, useNavigation } from "@react-navigation/native";
import {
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
import { useRef, useState } from "react";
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
import { TaskRow } from "./TaskRow";

export function ProjectTasksSheet({ route }: StaticScreenProps<ScopedProjectRef>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const barOverlap = useBarOverlap();
  const { environmentId, projectId } = route.params;
  const project = useProject(route.params);
  const supported = useCanReadProjectTasks(environmentId);
  const connected = useAtomValue(connectedEnvironmentIdsAtom, (ids) => ids.includes(environmentId));
  const [search, setSearch] = useState("");
  const [state, setState] = useState<ProjectTaskState>();
  const inputRef = useRef<TextInputInstance>(null);
  const query = useDebouncedValue(search.trim(), 180);
  const all = gt`All states`;
  const label = gt`Search tasks`;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={gt`Project tasks`}
        subtitle={project?.title}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>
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
              onChangeText={setSearch}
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
              onSelect={(id) => setState(PROJECT_TASK_STATES.find((key) => key === id))}
            />
          </View>
          {connected && supported ? (
            <TaskPages
              key={JSON.stringify([environmentId, projectId, query, state])}
              environmentId={environmentId}
              input={{ projectId, query, ...(state ? { state } : {}) }}
            />
          ) : (
            <Text className="px-4 text-foreground-muted">
              {connected ? gt`Not available on this environment` : gt`Environment offline`}
            </Text>
          )}
        </View>
      </ScreenContent>
    </View>
  );
}

function TaskPages({
  environmentId,
  input,
}: {
  readonly environmentId: ScopedProjectRef["environmentId"];
  readonly input: ProjectTasksInput;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const active = useAppActive();
  const [cursors, setCursors] = useState<readonly ProjectTaskCursor[]>([]);
  const cursor = cursors.at(-1);
  const { data, isPending, error, refresh } = useEnvironmentQuery(
    focused && active
      ? orchestratorEnvironment.projectTasks({
          environmentId,
          input: cursor ? { ...input, cursor } : input,
        })
      : null,
  );
  const next = data?.nextCursor;
  return (
    <ScrollView
      key={cursors.length}
      automaticallyAdjustKeyboardInsets
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-3 px-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {cursor ? (
        <ListSection>
          <ListActionRow
            icon="chevron.left"
            label={gt`Previous page`}
            onPress={() => setCursors(cursors.slice(0, -1))}
          />
        </ListSection>
      ) : null}
      {data?.items.length ? (
        <ListSection>
          {data.items.map((entry) => (
            <TaskRow key={entry.threadId} entry={entry} environmentId={environmentId} connected />
          ))}
        </ListSection>
      ) : null}
      {error ? (
        <ListSection footer={error}>
          <ListActionRow label={gt`Retry`} onPress={refresh} />
        </ListSection>
      ) : isPending ? (
        <AppActivityIndicator />
      ) : next ? (
        <ListSection>
          <ListActionRow
            icon="chevron.right"
            label={gt`Next page`}
            onPress={() => setCursors([...cursors, next])}
          />
        </ListSection>
      ) : data && !data.items.length ? (
        <Text className="px-2 text-sm text-foreground-muted">
          {cursor || input.query || input.state
            ? gt`No results found.`
            : gt`No tasks in this project.`}
        </Text>
      ) : null}
    </ScrollView>
  );
}
