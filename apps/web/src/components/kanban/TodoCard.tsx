import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentTodo,
  formatTodoDay,
  TODO_PRIORITY_LABELS,
  TODO_STATUS_LABELS,
  TODO_STATUSES,
  todoDueState,
} from "@t3tools/client-runtime/state/todos";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { TodoStatus } from "@t3tools/contracts/todos";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, MessageSquareIcon } from "lucide-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { useThreadShell } from "~/state/entities";
import { todosEnvironment } from "~/state/todos";
import { useAtomCommand } from "~/state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import { useTodoChat } from "../todos/useTodoChat";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { delegatedThreadState } from "./Kanban.logic";

/** The drag payload a to-do card carries to another column. */
export const TODO_DRAG_TYPE = "application/x-t3-todo";

/** A to-do on the board: opens its editor, moves between columns, and starts or opens its chat. */
export function TodoCard(props: {
  todo: EnvironmentTodo;
  project: EnvironmentProject | null;
  today: string;
  now: string;
  className: string;
  onEdit: () => void;
}) {
  const { todo } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const m = useMessages();
  const update = useAtomCommand(todosEnvironment.update, "to-do move");
  const canWrite = useAtomValue(todosEnvironment.update.permissionAtom(todo.environmentId));
  const openChat = useTodoChat();
  const due = todoDueState(todo, props.today);
  const move = (status: TodoStatus) =>
    status === todo.status
      ? undefined
      : void update({ environmentId: todo.environmentId, input: { id: todo.id, status } });
  const chatRef = todo.threadId === null ? null : scopeThreadRef(todo.environmentId, todo.threadId);
  // Any listed chat, even one the tag filter hides from the columns.
  const thread = useThreadShell(chatRef);
  const hasDraft = useComposerDraftStore(
    (store) => chatRef !== null && store.getDraftIdByRef(chatRef) !== null,
  );
  const chatState = delegatedThreadState(thread, hasDraft, props.now);
  const chatLabel =
    chatState === null
      ? null
      : {
          unsent: gt`Chat not sent`,
          waiting: gt`Awaiting you`,
          running: gt`Working`,
          review: gt`Ready for review`,
          settled: gt`Chat settled`,
          idle: gt`Chat open`,
        }[chatState];
  const canOpenChat =
    thread !== null || (canWrite && (todo.threadId !== null || props.project !== null));

  return (
    <li
      className="group/card relative list-none"
      draggable={canWrite}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(TODO_DRAG_TYPE, `${todo.environmentId}\n${todo.id}`);
      }}
    >
      <button type="button" className={props.className} onClick={props.onEdit}>
        <span
          className={cn(
            "line-clamp-2 ps-6 pe-8 text-compact font-medium",
            todo.status === "done" ? "text-muted-foreground line-through" : "text-foreground",
          )}
        >
          {todo.title}
        </span>
        {todo.notesPreview.trim() !== "" ? (
          <span className="mt-1 line-clamp-2 text-xs text-muted-foreground">
            {todo.notesPreview}
          </span>
        ) : null}
        <span className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
          {props.project ? (
            <ProjectFavicon project={props.project} className="size-3.5 shrink-0" />
          ) : null}
          {todo.projectId === null ? null : (
            <span className="min-w-0 flex-1 truncate">
              {props.project?.title ?? gt`Unknown project`}
            </span>
          )}
          {todo.priority !== "none" ? (
            <span
              className={cn(
                "shrink-0",
                todo.priority === "high" ? "font-medium text-warning-foreground" : null,
              )}
            >
              {m(TODO_PRIORITY_LABELS[todo.priority])}
            </span>
          ) : null}
          {todo.dueDate !== null ? (
            <span
              className={cn(
                "shrink-0 tabular-nums",
                due === "overdue"
                  ? "text-destructive-foreground"
                  : due === "today"
                    ? "text-warning-foreground"
                    : null,
              )}
            >
              {due === "today" ? gt`Due today` : formatTodoDay(todo.dueDate, locale, props.today)}
            </span>
          ) : null}
        </span>
        {chatLabel !== null ? (
          <span className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <MessageSquareIcon aria-hidden className="size-3 shrink-0" />
            {chatLabel}
          </span>
        ) : null}
      </button>
      <span className="absolute top-3.5 left-3 flex">
        <Checkbox
          checked={todo.status === "done"}
          disabled={!canWrite}
          aria-label={
            todo.status === "done"
              ? gt`Reopen ${{ title: todo.title }}`
              : gt`Mark ${{ title: todo.title }} done`
          }
          onCheckedChange={(checked) => move(checked ? "done" : "backlog")}
        />
      </span>
      <span className="absolute top-2 right-2 opacity-0 group-hover/card:opacity-100 has-focus-visible:opacity-100 has-data-popup-open:opacity-100">
        <Menu>
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost" aria-label={gt`To-do actions`} />}
          >
            <EllipsisIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {canOpenChat ? (
              <MenuItem onClick={() => void openChat(todo)}>
                {todo.threadId !== null ? <T>Open chat</T> : <T>Start chat</T>}
              </MenuItem>
            ) : null}
            <MenuItem
              disabled={!canWrite}
              onClick={() => move(todo.status === "done" ? "backlog" : "done")}
            >
              {todo.status === "done" ? <T>Reopen</T> : <T>Mark done</T>}
            </MenuItem>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                <T>Move to</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={todo.status}
                onValueChange={(value) => move(value as TodoStatus)}
              >
                {TODO_STATUSES.map((column) => (
                  <MenuRadioItem key={column} value={column} disabled={!canWrite} closeOnClick>
                    {m(TODO_STATUS_LABELS[column])}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuGroup>
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}
