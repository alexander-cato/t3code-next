import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { useAtomValue } from "@effect/atom-react";
import {
  type StaticScreenProps,
  StackActions,
  useNavigation,
  usePreventRemove,
} from "@react-navigation/native";
import { localDayOf } from "@t3tools/client-runtime/daily-recap";
import {
  type AtomCommandResult,
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  changedTodoFields,
  type EnvironmentTodo,
  formatTodoDay,
  groupTodosByStatus,
  type OpenedTodo,
  TODO_PRIORITIES,
  TODO_PRIORITY_LABELS,
  TODO_STATUS_LABELS,
  TODO_STATUSES,
  todoDueState,
} from "@t3tools/client-runtime/state/todos";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
  type TodoId,
  type TodoStatus,
  TODOS_DONE_LISTED,
} from "@t3tools/contracts/todos";
import { getMessages, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useProjects, useThreadShell } from "../../state/entities";
import { todoEnvironmentIdsAtom, todosAtom, todosEnvironment } from "../../state/todos";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow as SelectRow } from "./components/SettingsSelectRow";
import { FormField } from "./SettingsScheduledTasksRouteScreen";
import { useTodoChat } from "./useTodoChat";

const NO_PROJECT = "none";
const projectKey = (environmentId: string, projectId: string) => `${environmentId}\n${projectId}`;

function showFailure(title: string, result: AtomCommandResult<unknown, unknown> | undefined) {
  if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  void getMessages().then((resolve) =>
    Dialog.alert(title, atomCommandFailureMessage(result, resolve)),
  );
}

function useToday() {
  return localDayOf(new Date(useNowMinuteMs()).toISOString());
}

/** The user's own to-dos, by the column they sit in on the web and desktop Kanban board. */
export function SettingsTodosRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const today = useToday();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const available = useAtomValue(todoEnvironmentIdsAtom).length > 0;
  const [doneLimit, setDoneLimit] = useState(TODOS_DONE_LISTED);
  const { todos, hasOlderDone, loading } = useAtomValue(todosAtom(doneLimit));
  const columns = groupTodosByStatus(todos);
  const open = (todo: { environmentId: EnvironmentId; id: TodoId } | null) =>
    navigation.dispatch(StackActions.push("SettingsTodo", { todo }));

  return (
    <SettingsScreen
      title={gt`Your to-dos`}
      actions={[
        {
          accessibilityLabel: gt`New to-do`,
          icon: "plus",
          disabled: !available,
          onPress: () => open(null),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          {!available
            ? gt`Connect to a CCode server that keeps to-dos to see yours.`
            : loading && todos.length === 0
              ? gt`Loading to-dos…`
              : todos.length === 0
                ? gt`No to-dos yet. Add something you want to get to.`
                : gt`Your own list. Nothing here runs until you start a chat from it.`}
        </Text>
        {TODO_STATUSES.map((status) =>
          columns[status].length === 0 ? null : (
            <SettingsSection key={status} title={m(TODO_STATUS_LABELS[status])}>
              {columns[status].map((todo, index) => (
                <TodoRow
                  key={`${todo.environmentId}:${todo.id}`}
                  todo={todo}
                  today={today}
                  borderTop={index > 0}
                  onOpen={() => open({ environmentId: todo.environmentId, id: todo.id })}
                />
              ))}
            </SettingsSection>
          ),
        )}
        {hasOlderDone ? (
          <Button
            label={gt`Show older to-dos`}
            tone="text"
            onPress={() => setDoneLimit((limit) => limit + TODOS_DONE_LISTED)}
          />
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function TodoRow(props: {
  readonly todo: EnvironmentTodo;
  readonly today: string;
  readonly borderTop: boolean;
  readonly onOpen: () => void;
}) {
  const { todo, today } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const canWrite = useAtomValue(todosEnvironment.update.permissionAtom(todo.environmentId));
  const update = useAtomCommand(todosEnvironment.update, {
    label: "to-do move",
    reportFailure: false,
  });
  const remove = useAtomCommand(todosEnvironment.remove, {
    label: "to-do delete",
    reportFailure: false,
  });
  const openChat = useTodoChat();
  const project = useProjects().find(
    (candidate) =>
      candidate.environmentId === todo.environmentId && candidate.id === todo.projectId,
  );
  const thread = useThreadShell(
    todo.threadId === null ? null : { environmentId: todo.environmentId, threadId: todo.threadId },
  );
  const done = todo.status === "done";
  const due = todoDueState(todo, today);
  const move = async (status: TodoStatus) =>
    showFailure(
      gt`Could not update to-do`,
      await update({ environmentId: todo.environmentId, input: { id: todo.id, status } }),
    );
  const details = [
    todo.projectId === null ? null : (project?.title ?? gt`Unknown project`),
    todo.priority === "none" ? null : m(TODO_PRIORITY_LABELS[todo.priority]),
    todo.dueDate === null
      ? null
      : due === "today"
        ? gt`Due today`
        : due === "overdue"
          ? gt`Overdue · ${{ day: formatTodoDay(todo.dueDate, locale, today) }}`
          : formatTodoDay(todo.dueDate, locale, today),
  ].filter((detail) => detail != null);

  return (
    <View
      className={cn(
        "flex-row items-center gap-1 px-2 py-1",
        props.borderTop && "border-t border-border-subtle",
      )}
    >
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: done, disabled: !canWrite }}
        accessibilityLabel={
          done ? gt`Reopen ${{ title: todo.title }}` : gt`Mark ${{ title: todo.title }} done`
        }
        disabled={!canWrite}
        onPress={() => void move(done ? "backlog" : "done")}
        className="h-11 w-11 items-center justify-center active:opacity-70 disabled:opacity-50"
      >
        <SymbolView
          name={done ? "checkmark.circle.fill" : "circle"}
          size={22}
          tintColorClassName={done ? "accent-primary" : "accent-icon"}
        />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit ${{ title: todo.title }}`}
        onPress={props.onOpen}
        className="min-h-11 min-w-0 flex-1 justify-center gap-0.5 py-1 active:opacity-70"
      >
        <Text
          textRole="body"
          className={done ? "text-foreground-muted line-through" : "text-foreground"}
          numberOfLines={2}
        >
          {todo.title}
        </Text>
        {details.length > 0 ? (
          <Text
            className={cn(
              "text-sm",
              due === "overdue" ? "text-danger-foreground" : "text-foreground-muted",
            )}
            numberOfLines={1}
          >
            {details.join(" · ")}
          </Text>
        ) : null}
      </Pressable>
      <Menu
        actions={[
          ...(thread !== null || (canWrite && (todo.threadId !== null || project !== undefined))
            ? [{ id: "chat", title: todo.threadId !== null ? gt`Open chat` : gt`Start chat` }]
            : []),
          ...TODO_STATUSES.filter((status) => status !== todo.status).map((status) => ({
            id: status,
            title: gt`Move to ${{ column: m(TODO_STATUS_LABELS[status]) }}`,
            attributes: { disabled: !canWrite },
          })),
          {
            id: "delete",
            title: gt`Delete`,
            attributes: { destructive: true, disabled: !canWrite },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "chat") {
            void openChat(todo).then((result) => showFailure(gt`Could not start chat`, result));
          } else if (action === "delete") {
            Dialog.alert(gt`Delete to-do?`, todo.title, [
              { text: gt`Cancel`, style: "cancel" },
              {
                text: gt`Delete`,
                style: "destructive",
                onPress: () =>
                  void remove({
                    environmentId: todo.environmentId,
                    input: { id: todo.id },
                  }).then((result) => showFailure(gt`Could not delete to-do`, result)),
              },
            ]);
          } else {
            const status = TODO_STATUSES.find((candidate) => candidate === action);
            if (status !== undefined) void move(status);
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ title: todo.title }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}

type TodoRouteProps = StaticScreenProps<{
  readonly todo: { readonly environmentId: EnvironmentId; readonly id: TodoId } | null;
}>;

/** Adds a to-do, or edits the one the route names. */
export function SettingsTodoRouteScreen({ route }: TodoRouteProps) {
  const target = route.params.todo;
  return target === null ? (
    <TodoForm opened={null} />
  ) : (
    <OpenTodo environmentId={target.environmentId} id={target.id} />
  );
}

function OpenTodo(props: { readonly environmentId: EnvironmentId; readonly id: TodoId }) {
  const { environmentId, id } = props;
  const result = useAtomValue(todosEnvironment.get({ environmentId, input: { id } }));
  const gt = useGT();
  const m = useMessages();
  // The editor keeps the to-do as it was opened, so a save can tell what the user changed.
  const [opened, setOpened] = useState<OpenedTodo | null>(null);
  if (opened === null && result._tag === "Success" && !result.waiting) {
    setOpened({ ...result.value, environmentId });
  }
  if (opened !== null) return <TodoForm opened={opened} />;
  return (
    <SettingsScreen title={gt`Edit to-do`}>
      <Text className="px-7 pt-4 text-base text-foreground-muted">
        {result._tag === "Failure" && !result.waiting
          ? atomCommandFailureMessage(result, m)
          : gt`Loading to-do…`}
      </Text>
    </SettingsScreen>
  );
}

function TodoForm({ opened }: { readonly opened: OpenedTodo | null }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const today = useToday();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const todoEnvironmentIds = useAtomValue(todoEnvironmentIdsAtom);
  // A to-do lives on one server, so an edit offers only that server's projects.
  const allProjects = useProjects();
  const projects = allProjects.filter(
    (project) =>
      project.archivedAt == null &&
      (opened === null
        ? todoEnvironmentIds.includes(project.environmentId)
        : project.environmentId === opened.environmentId),
  );
  const [title, setTitle] = useState(opened?.title ?? "");
  const [notes, setNotes] = useState(opened?.notes ?? "");
  const [project, setProject] = useState(
    opened?.projectId ? projectKey(opened.environmentId, opened.projectId) : NO_PROJECT,
  );
  const [priority, setPriority] = useState(opened?.priority ?? "none");
  const [dueDate, setDueDate] = useState(opened?.dueDate ?? null);
  const [status, setStatus] = useState<TodoStatus>(opened?.status ?? "backlog");
  const [pickingDay, setPickingDay] = useState(false);
  const [saving, setSaving] = useState(false);
  const saved = useRef(false);
  const create = useAtomCommand(todosEnvironment.create, {
    label: "to-do create",
    reportFailure: false,
  });
  const update = useAtomCommand(todosEnvironment.update, {
    label: "to-do update",
    reportFailure: false,
  });

  const selected = allProjects.find(
    (candidate) => projectKey(candidate.environmentId, candidate.id) === project,
  );
  const environmentId =
    opened?.environmentId ?? selected?.environmentId ?? todoEnvironmentIds[0] ?? null;
  const canWrite = useAtomValue(
    (opened === null ? todosEnvironment.create : todosEnvironment.update).permissionAtom(
      environmentId,
    ),
  );
  const fields = {
    title: title.trim(),
    notes,
    projectId: project === NO_PROJECT ? null : ProjectId.make(project.split("\n")[1] ?? ""),
    priority,
    dueDate,
    status,
  };
  const changed =
    opened === null
      ? fields.title !== "" || notes.trim() !== ""
      : Object.keys(changedTodoFields(opened, fields)).length > 0;

  usePreventRemove(changed, ({ data }) => {
    if (saved.current) {
      navigation.dispatch(data.action);
      return;
    }
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });

  const save = async () => {
    if (environmentId === null || fields.title === "") return;
    setSaving(true);
    const result =
      opened === null
        ? await create({ environmentId, input: fields })
        : await update({
            environmentId,
            input: { id: opened.id, ...changedTodoFields(opened, fields) },
          });
    setSaving(false);
    if (result._tag === "Failure") {
      showFailure(gt`Could not save to-do`, result);
      return;
    }
    saved.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <SettingsScreen title={opened === null ? gt`New to-do` : gt`Edit to-do`} guardBack={changed}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <FormField
            label={gt({ context: "name of a to-do" })`Title`}
            autoFocus={opened === null}
            value={title}
            maxLength={TODO_TITLE_MAX_LENGTH}
            placeholder={gt`What needs doing?`}
            onChange={setTitle}
          />
          <FormField
            borderTop
            multiline
            label={gt`Notes`}
            value={notes}
            maxLength={TODO_NOTES_MAX_LENGTH}
            placeholder={gt`Context, links, acceptance criteria`}
            onChange={setNotes}
          />
        </SettingsSection>
        <SettingsSection>
          <SelectRow
            label={gt`Project`}
            value={
              selected?.title ?? (project === NO_PROJECT ? gt`No project` : gt`Unknown project`)
            }
            actions={[
              { id: NO_PROJECT, title: gt`No project` },
              ...projects.map((candidate) => ({
                id: projectKey(candidate.environmentId, candidate.id),
                title: candidate.title,
              })),
            ].map((action) => ({
              ...action,
              state: action.id === project ? ("on" as const) : undefined,
            }))}
            onSelect={setProject}
          />
          <SelectRow
            borderTop
            label={gt`Priority`}
            value={m(TODO_PRIORITY_LABELS[priority])}
            actions={TODO_PRIORITIES.map((value) => ({
              id: value,
              title: m(TODO_PRIORITY_LABELS[value]),
              state: value === priority ? ("on" as const) : undefined,
            }))}
            onSelect={(id) => {
              const next = TODO_PRIORITIES.find((value) => value === id);
              if (next !== undefined) setPriority(next);
            }}
          />
          <SelectRow
            borderTop
            label={gt({ context: "kanban column a to-do sits in" })`Column`}
            value={m(TODO_STATUS_LABELS[status])}
            actions={TODO_STATUSES.map((value) => ({
              id: value,
              title: m(TODO_STATUS_LABELS[value]),
              state: value === status ? ("on" as const) : undefined,
            }))}
            onSelect={(id) => {
              const next = TODO_STATUSES.find((value) => value === id);
              if (next !== undefined) setStatus(next);
            }}
          />
          <View className="min-h-14 flex-row items-center border-t border-border-subtle pe-2 ps-4">
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (dueDate === null) setDueDate(today);
                setPickingDay((picking) => dueDate === null || !picking);
              }}
              className="min-h-14 min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
            >
              <Text textRole="body" className="text-foreground">
                <T>Due</T>
              </Text>
              <Text
                textRole="footnote"
                className="min-w-0 flex-1 text-right text-foreground-muted"
                numberOfLines={1}
              >
                {dueDate === null ? gt`No due day` : formatTodoDay(dueDate, locale, today)}
              </Text>
            </Pressable>
            {dueDate === null ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Clear due day`}
                onPress={() => {
                  setDueDate(null);
                  setPickingDay(false);
                }}
                className="h-11 w-11 items-center justify-center active:opacity-70"
              >
                <SymbolView name="xmark" size={14} tintColorClassName="accent-icon" />
              </Pressable>
            )}
          </View>
          {pickingDay && dueDate !== null ? (
            <DateTimePicker
              value={new Date(`${dueDate}T12:00:00`)}
              mode="date"
              display={Platform.OS === "ios" ? "spinner" : "default"}
              onDismiss={() => setPickingDay(false)}
              onValueChange={(_, day) => {
                // Android shows a dialog that closes on pick; iOS stays inline.
                if (Platform.OS === "android") setPickingDay(false);
                setDueDate(localDayOf(day.toISOString()));
              }}
            />
          ) : null}
        </SettingsSection>
        <Button
          fullWidth
          tone="primary"
          label={opened === null ? gt`Add to-do` : gt`Save`}
          loading={saving}
          disabled={!canWrite || environmentId === null || fields.title === ""}
          onPress={() => void save()}
        />
      </ScrollView>
    </SettingsScreen>
  );
}
