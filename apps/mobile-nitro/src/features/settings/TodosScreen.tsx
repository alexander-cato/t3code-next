import { useAtomValue } from "@effect/atom-react";
import { localDayOf } from "@t3tools/client-runtime/daily-recap";
import { atomCommandFailureMessage, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { todoEnvironmentIdsAtom, todosAtom, todosEnvironment } from "../../state/todos.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { pickDate, showAlert } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, ValueRow } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { openTodoChat } from "./openTodoChat.ts";
import { alertFailure, FormField } from "./ScheduledTasksScreen.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const NO_PROJECT = "none";
const projectKey = (environmentId: string, projectId: string) => `${environmentId}\n${projectId}`;
const startOfDay = (nowMs: number) => new Date(nowMs).setHours(0, 0, 0, 0);

function useToday(): string {
  return localDayOf(new Date(useSecondClock(true, startOfDay)).toISOString());
}

/** The user's own to-dos, by the column they sit in on the web and desktop Kanban board. */
export function TodosScreen() {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const today = useToday();
  const available = useAtomValue(todoEnvironmentIdsAtom).length > 0;
  const [doneLimit, setDoneLimit] = useState(TODOS_DONE_LISTED);
  const { todos, hasOlderDone, loading } = useAtomValue(todosAtom(doneLimit));
  const columns = groupTodosByStatus(todos);
  return (
    <SettingsPage lazy>
      <Note>
        {!available
          ? m(msg("Connect to a CCode server that keeps to-dos to see yours."))
          : loading && todos.length === 0
            ? m(msg("Loading to-dos…"))
            : todos.length === 0
              ? m(msg("No to-dos yet. Add something you want to get to."))
              : m(msg("Your own list. Nothing here runs until you start a chat from it."))}
      </Note>
      {available ? (
        <GroupedSection>
          <ActionRow
            icon="plus"
            title={m(msg("New to-do"))}
            onPress={() => navigation.push("Todo", { todo: null })}
          />
        </GroupedSection>
      ) : null}
      {TODO_STATUSES.map((status) =>
        columns[status].length === 0 ? null : (
          <GroupedSection key={status} title={m(TODO_STATUS_LABELS[status])}>
            {columns[status].map((todo) => (
              <TodoRow key={`${todo.environmentId}:${todo.id}`} todo={todo} today={today} />
            ))}
          </GroupedSection>
        ),
      )}
      {hasOlderDone ? (
        <Button
          label={m(msg("Show older to-dos"))}
          tone="text"
          onPress={() => setDoneLimit((limit) => limit + TODOS_DONE_LISTED)}
        />
      ) : null}
    </SettingsPage>
  );
}

function TodoRow(props: { readonly todo: EnvironmentTodo; readonly today: string }) {
  const { todo, today } = props;
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const { environmentId, threadId } = todo;
  const canWrite = useAtomValue(todosEnvironment.update.permissionAtom(environmentId));
  const project = useAtomValue(environmentProjects.projectsAtom, (projects) =>
    projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === todo.projectId,
    ),
  );
  const hasThread = useAtomValue(environmentThreadShells.threadShellsAtom, (threads) =>
    threads.some((thread) => thread.environmentId === environmentId && thread.id === threadId),
  );
  const done = todo.status === "done";
  const due = todoDueState(todo, today);
  const day = todo.dueDate === null ? null : formatTodoDay(todo.dueDate, locale, today);
  const details = [
    todo.projectId === null ? null : (project?.title ?? m(msg("Unknown project"))),
    todo.priority === "none" ? null : m(TODO_PRIORITY_LABELS[todo.priority]),
    due === "today"
      ? m(msg("Due today"))
      : due === "overdue" && day !== null
        ? m(msg`Overdue · ${{ day }}`)
        : day,
  ].filter((detail) => detail != null);

  const move = async (status: TodoStatus) =>
    alertFailure(
      m(msg("Could not update to-do")),
      await runAtomCommand(
        appAtomRegistry,
        todosEnvironment.update,
        { environmentId, input: { id: todo.id, status } },
        { reportFailure: false },
      ),
    );
  const remove = async () => {
    const choice = await showAlert(m(msg("Delete to-do?")), todo.title, [
      { title: m(msg("Cancel")), style: "cancel" },
      { title: m(msg("Delete")), style: "destructive" },
    ]);
    if (choice !== 1) return;
    alertFailure(
      m(msg("Could not delete to-do")),
      await runAtomCommand(
        appAtomRegistry,
        todosEnvironment.remove,
        { environmentId, input: { id: todo.id } },
        { reportFailure: false },
      ),
    );
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingLeft: 8,
        paddingRight: 10,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Pressable
        disabled={!canWrite}
        onPress={() => void move(done ? "backlog" : "done")}
        layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        style={{ opacity: canWrite ? 1 : 0.5 }}
      >
        <Icon
          name={done ? "checkmark.circle.fill" : "circle"}
          size={22}
          color={done ? theme.primaryText : theme.secondary}
        />
      </Pressable>
      <Pressable
        onPress={() => navigation.push("Todo", { todo: { environmentId, id: todo.id } })}
        layout={{ flex: 1, gap: 2, minHeight: 44, justifyContent: "center" }}
      >
        <Text fontSize={17} color={done ? theme.secondary : theme.foreground} numberOfLines={2}>
          {todo.title}
        </Text>
        {details.length === 0 ? null : (
          <Text
            fontSize={14}
            color={due === "overdue" ? theme.danger : theme.secondary}
            numberOfLines={1}
          >
            {details.join(" · ")}
          </Text>
        )}
      </Pressable>
      <EllipsisMenu
        accessibilityTitle={m(msg`Actions for ${{ title: todo.title }}`)}
        items={[
          ...(hasThread || (canWrite && (threadId !== null || project !== undefined))
            ? [
                {
                  id: "chat",
                  title: threadId !== null ? m(msg("Open chat")) : m(msg("Start chat")),
                },
              ]
            : []),
          ...TODO_STATUSES.filter((status) => status !== todo.status).map((status) => ({
            id: status,
            title: m(msg`Move to ${{ column: m(TODO_STATUS_LABELS[status]) }}`),
            disabled: !canWrite,
          })),
          { id: "delete", title: m(msg("Delete")), destructive: true, disabled: !canWrite },
        ]}
        onSelect={(id) => {
          if (id === "chat") {
            void openTodoChat(todo).then((result) => {
              if (result !== undefined) alertFailure(m(msg("Could not start chat")), result);
            });
            return;
          }
          if (id === "delete") {
            void remove();
            return;
          }
          const status = TODO_STATUSES.find((candidate) => candidate === id);
          if (status !== undefined) void move(status);
        }}
      />
    </View>
  );
}

/** Adds a to-do, or edits the one the route names. */
export function TodoScreen() {
  const { todo: target } = useRoute().params as SettingsRoutes["Todo"];
  return target === null ? (
    <TodoEditor opened={null} />
  ) : (
    <OpenTodo environmentId={target.environmentId} id={target.id} />
  );
}

function OpenTodo(props: { readonly environmentId: EnvironmentId; readonly id: TodoId }) {
  const { environmentId, id } = props;
  const m = useMessages();
  const result = useAtomValue(todosEnvironment.get({ environmentId, input: { id } }));
  // The editor keeps the to-do as it was opened, so a save can tell what the user changed.
  const [opened, setOpened] = useState<OpenedTodo | null>(null);
  if (opened === null && result._tag === "Success" && !result.waiting) {
    setOpened({ ...result.value, environmentId });
  }
  if (opened !== null) return <TodoEditor opened={opened} />;
  return (
    <SettingsPage lazy>
      <Note>
        {result._tag === "Failure" && !result.waiting
          ? atomCommandFailureMessage(result, m)
          : m(msg("Loading to-do…"))}
      </Note>
    </SettingsPage>
  );
}

function TodoEditor({ opened }: { readonly opened: OpenedTodo | null }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const today = useToday();
  const navigation = useNavigation<Navigation>();
  const todoEnvironmentIds = useAtomValue(todoEnvironmentIdsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  // A to-do lives on one server, so an edit offers only that server's projects.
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
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);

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

  const chooseDay = async () => {
    const picked = await pickDate({
      title: m(msg("Due day")),
      confirmText: m(msg("Done")),
      initial: new Date(`${dueDate ?? today}T12:00:00`),
      minimum: new Date(0),
      dayOnly: true,
    });
    if (picked !== undefined) setDueDate(localDayOf(picked));
  };

  const save = async () => {
    if (environmentId === null || title.trim() === "" || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    const fields = {
      title: title.trim(),
      notes,
      projectId: project === NO_PROJECT ? null : ProjectId.make(project.split("\n")[1] ?? ""),
      priority,
      dueDate,
      status,
    };
    const result =
      opened === null
        ? await runAtomCommand(
            appAtomRegistry,
            todosEnvironment.create,
            { environmentId, input: fields },
            { reportFailure: false },
          )
        : await runAtomCommand(
            appAtomRegistry,
            todosEnvironment.update,
            { environmentId, input: { id: opened.id, ...changedTodoFields(opened, fields) } },
            { reportFailure: false },
          );
    submitting.current = false;
    setSaving(false);
    if (result._tag === "Failure") {
      alertFailure(m(msg("Could not save to-do")), result);
      return;
    }
    navigation.goBack();
  };

  return (
    <SettingsPage lazy>
      <GroupedSection>
        <FormField
          label={m(msg({ context: "name of a to-do" })`Title`)}
          placeholder={m(msg("What needs doing?"))}
          defaultValue={title}
          disabled={!canWrite}
          onChange={(value) => setTitle(value.slice(0, TODO_TITLE_MAX_LENGTH))}
        />
        <FormField
          label={m(msg("Notes"))}
          placeholder={m(msg("Context, links, acceptance criteria"))}
          defaultValue={notes}
          disabled={!canWrite}
          multiline
          onChange={(value) => setNotes(value.slice(0, TODO_NOTES_MAX_LENGTH))}
        />
      </GroupedSection>
      <GroupedSection>
        <ValueRow
          label={m(msg("Project"))}
          value={
            selected?.title ??
            (project === NO_PROJECT ? m(msg("No project")) : m(msg("Unknown project")))
          }
          chevron="down"
          disabled={!canWrite}
          menu={
            <MenuOverlay
              items={[
                { id: NO_PROJECT, title: m(msg("No project")) },
                ...projects.map((candidate) => ({
                  id: projectKey(candidate.environmentId, candidate.id),
                  title: candidate.title,
                })),
              ].map((item) => ({ ...item, group: "project", on: item.id === project }))}
              onSelect={setProject}
            />
          }
        />
        <ValueRow
          label={m(msg("Priority"))}
          value={m(TODO_PRIORITY_LABELS[priority])}
          chevron="down"
          disabled={!canWrite}
          menu={
            <MenuOverlay
              items={TODO_PRIORITIES.map((value) => ({
                id: value,
                title: m(TODO_PRIORITY_LABELS[value]),
                group: "priority",
                on: value === priority,
              }))}
              onSelect={(id) => {
                const next = TODO_PRIORITIES.find((value) => value === id);
                if (next !== undefined) setPriority(next);
              }}
            />
          }
        />
        <ValueRow
          label={m(msg({ context: "kanban column a to-do sits in" })`Column`)}
          value={m(TODO_STATUS_LABELS[status])}
          chevron="down"
          disabled={!canWrite}
          menu={
            <MenuOverlay
              items={TODO_STATUSES.map((value) => ({
                id: value,
                title: m(TODO_STATUS_LABELS[value]),
                group: "status",
                on: value === status,
              }))}
              onSelect={(id) => {
                const next = TODO_STATUSES.find((value) => value === id);
                if (next !== undefined) setStatus(next);
              }}
            />
          }
        />
        <ValueRow
          label={m(msg("Due"))}
          value={dueDate === null ? m(msg("No due day")) : formatTodoDay(dueDate, locale, today)}
          chevron="right"
          disabled={!canWrite}
          onPress={() => void chooseDay()}
        />
        {dueDate === null || !canWrite ? null : (
          <ActionRow
            icon="xmark"
            title={m(msg("Clear due day"))}
            onPress={() => setDueDate(null)}
          />
        )}
      </GroupedSection>
      <Button
        fullWidth
        label={opened === null ? m(msg("Add to-do")) : m(msg("Save"))}
        loading={saving}
        disabled={!canWrite || environmentId === null || title.trim() === ""}
        onPress={() => void save()}
      />
    </SettingsPage>
  );
}
