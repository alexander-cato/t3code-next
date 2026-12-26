import { useAtomValue } from "@effect/atom-react";
import {
  changedTodoFields,
  type OpenedTodo,
  TODO_PRIORITIES,
  TODO_PRIORITY_LABELS,
  TODO_STATUS_LABELS,
  TODO_STATUSES,
} from "@t3tools/client-runtime/state/todos";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
  type TodoPriority,
  type TodoStatus,
} from "@t3tools/contracts/todos";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { readLocalApi } from "~/localApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useProjects } from "~/state/entities";
import { todosEnvironment, useTodoEnvironmentIds } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export type TodoDialogTarget =
  | { readonly kind: "create"; readonly status: TodoStatus }
  | { readonly kind: "edit"; readonly todo: OpenedTodo };

const NO_PROJECT = "none";

const projectKey = (environmentId: string, projectId: string) => `${environmentId}\n${projectId}`;

/** Adds a to-do, or edits one: its title, notes, project, priority, due day and column. */
export function TodoDialog(props: { target: TodoDialogTarget; onClose: () => void }) {
  const gt = useGT();
  const id = useId();
  const m = useMessages();
  const priorityItems = Object.fromEntries(
    TODO_PRIORITIES.map((value) => [value, m(TODO_PRIORITY_LABELS[value])]),
  );
  const statusItems = Object.fromEntries(
    TODO_STATUSES.map((value) => [value, m(TODO_STATUS_LABELS[value])]),
  );
  const editing = props.target.kind === "edit" ? props.target.todo : null;
  const todoEnvironmentIds = useTodoEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // A to-do lives on one server, so an edit offers only that server's projects.
  const allProjects = useProjects();
  const projects = allProjects.filter(
    (project) =>
      project.archivedAt == null &&
      (editing === null
        ? todoEnvironmentIds.includes(project.environmentId)
        : project.environmentId === editing.environmentId),
  );
  const [title, setTitle] = useState(editing?.title ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [project, setProject] = useState(
    editing?.projectId ? projectKey(editing.environmentId, editing.projectId) : NO_PROJECT,
  );
  const [priority, setPriority] = useState<TodoPriority>(editing?.priority ?? "none");
  const [dueDate, setDueDate] = useState(editing?.dueDate ?? "");
  const [status, setStatus] = useState<TodoStatus>(
    editing?.status ?? (props.target.kind === "create" ? props.target.status : "backlog"),
  );
  const [saving, setSaving] = useState(false);
  const create = useAtomCommand(todosEnvironment.create, "to-do create");
  const update = useAtomCommand(todosEnvironment.update, "to-do update");
  const remove = useAtomCommand(todosEnvironment.remove, "to-do delete");

  const [projectEnvironmentId, projectId] =
    project === NO_PROJECT ? [null, null] : (project.split("\n") as [EnvironmentId, string]);
  const environmentId: EnvironmentId | null =
    editing?.environmentId ??
    projectEnvironmentId ??
    (primaryEnvironmentId !== null && todoEnvironmentIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : (todoEnvironmentIds[0] ?? null));
  const canWrite = useAtomValue(
    (editing === null ? todosEnvironment.create : todosEnvironment.update).permissionAtom(
      environmentId,
    ),
  );

  const save = async () => {
    const trimmed = title.trim();
    if (trimmed.length === 0 || environmentId === null) return;
    const fields = {
      title: trimmed,
      notes,
      projectId: projectId === null ? null : ProjectId.make(projectId),
      priority,
      dueDate: dueDate === "" ? null : dueDate,
      status,
    };
    setSaving(true);
    const result =
      editing === null
        ? await create({ environmentId, input: fields })
        : await update({
            environmentId,
            input: { id: editing.id, ...changedTodoFields(editing, fields) },
          });
    setSaving(false);
    if (result._tag === "Success") props.onClose();
  };

  const deleteTodo = async () => {
    if (editing === null) return;
    const confirmed = await readLocalApi()?.dialogs.confirm(
      gt`Delete "${{ title: editing.title }}"?`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const result = await remove({
      environmentId: editing.environmentId,
      input: { id: editing.id },
    });
    if (result._tag === "Success") props.onClose();
  };

  const projectItems: Record<string, string> = {
    [NO_PROJECT]: gt`No project`,
    // A to-do outlives its project, so an archived or deleted one still needs a name here.
    ...(project === NO_PROJECT
      ? {}
      : {
          [project]:
            allProjects.find(
              (candidate) => projectKey(candidate.environmentId, candidate.id) === project,
            )?.title ?? gt`Unknown project`,
        }),
    ...Object.fromEntries(
      projects.map((candidate) => [
        projectKey(candidate.environmentId, candidate.id),
        candidate.title,
      ]),
    ),
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{editing === null ? <T>New to-do</T> : <T>Edit to-do</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <Label className="flex flex-col items-stretch" htmlFor={`${id}-title`}>
                <T context="name of a to-do">Title</T>
                <Input
                  nativeInput
                  id={`${id}-title`}
                  autoFocus
                  required
                  maxLength={TODO_TITLE_MAX_LENGTH}
                  value={title}
                  placeholder={gt`What needs doing?`}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </Label>
              <Label className="flex flex-col items-stretch" htmlFor={`${id}-notes`}>
                <T>Notes</T>
                <Textarea
                  id={`${id}-notes`}
                  size="sm"
                  maxLength={TODO_NOTES_MAX_LENGTH}
                  value={notes}
                  placeholder={gt`Context, links, acceptance criteria`}
                  onChange={(event) => setNotes(event.target.value)}
                />
              </Label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-project`}>
                  <T>Project</T>
                  <Select
                    value={project}
                    items={projectItems}
                    onValueChange={(value) => {
                      if (typeof value === "string") setProject(value);
                    }}
                  >
                    <SelectTrigger id={`${id}-project`} className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {Object.entries(projectItems).map(([value, label]) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Label>
                <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-due`}>
                  <T>Due</T>
                  <Input
                    nativeInput
                    id={`${id}-due`}
                    className="h-9 sm:h-8"
                    type="date"
                    max="9999-12-31"
                    value={dueDate}
                    onChange={(event) => setDueDate(event.target.value)}
                  />
                </Label>
                <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-priority`}>
                  <T>Priority</T>
                  <Select
                    value={priority}
                    items={priorityItems}
                    onValueChange={(value) => {
                      if (TODO_PRIORITIES.includes(value as TodoPriority))
                        setPriority(value as TodoPriority);
                    }}
                  >
                    <SelectTrigger id={`${id}-priority`} className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {TODO_PRIORITIES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {priorityItems[value]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Label>
                <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-status`}>
                  <T context="kanban column a to-do sits in">Column</T>
                  <Select
                    value={status}
                    items={statusItems}
                    onValueChange={(value) => {
                      if (TODO_STATUSES.includes(value as TodoStatus))
                        setStatus(value as TodoStatus);
                    }}
                  >
                    <SelectTrigger id={`${id}-status`} className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {TODO_STATUSES.map((value) => (
                        <SelectItem key={value} value={value}>
                          {statusItems[value]}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Label>
              </div>
              {environmentId === null ? (
                <p className="text-sm text-muted-foreground">
                  <T>Connect to a CCode server that keeps to-dos to add one.</T>
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {editing !== null ? (
              <Button
                type="button"
                variant="ghost-destructive"
                className="sm:me-auto"
                disabled={!canWrite}
                onClick={() => void deleteTodo()}
              >
                <T>Delete</T>
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={saving || !canWrite || environmentId === null || title.trim() === ""}
            >
              {editing === null ? <T>Add to-do</T> : <T>Save</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
