import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * To-dos are the user's own backlog, apart from any chat: the Kanban board's durable cards and
 * the agent tools' shared list. A to-do starts no work until the user, or an agent, delegates it.
 */
export const TODO_TITLE_MAX_LENGTH = 500;
export const TODO_NOTES_MAX_LENGTH = 20_000;
/** Unfinished to-dos per environment; finished ones do not count. */
export const TODOS_OPEN_MAX = 500;
/** Finished to-dos listed unless the reader asks for more, newest first. */
export const TODOS_DONE_LISTED = 50;

export const TodoId = TrimmedNonEmptyString.pipe(Schema.brand("TodoId"));
export type TodoId = typeof TodoId.Type;

/** The Kanban column the card sits in. `done` is a completed to-do. */
export const TodoStatus = Schema.Literals(["backlog", "in_progress", "review", "done"]);
export type TodoStatus = typeof TodoStatus.Type;

export const TodoPriority = Schema.Literals(["none", "low", "medium", "high"]);
export type TodoPriority = typeof TodoPriority.Type;

/** A calendar day, `YYYY-MM-DD`; due and overdue are judged in the viewing client's time zone. */
export const TodoDueDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type TodoDueDate = typeof TodoDueDate.Type;

export const TodoTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(TODO_TITLE_MAX_LENGTH));
export const TodoNotes = Schema.String.check(Schema.isMaxLength(TODO_NOTES_MAX_LENGTH));

export const Todo = Schema.Struct({
  id: TodoId,
  title: TodoTitle,
  notes: TodoNotes,
  projectId: Schema.NullOr(ProjectId),
  priority: TodoPriority,
  dueDate: Schema.NullOr(TodoDueDate),
  status: TodoStatus,
  /** The chat this to-do was delegated to, in the same environment. */
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type Todo = typeof Todo.Type;

export const TodoDoneLimit = PositiveInt;

export const TodosSubscribeInput = Schema.Struct({
  /** Finished to-dos to list, newest first. Omitted means `TODOS_DONE_LISTED`. */
  doneLimit: Schema.optional(TodoDoneLimit),
});
export type TodosSubscribeInput = typeof TodosSubscribeInput.Type;
export const TodoList = Schema.Struct({
  /** Every unfinished to-do, then the newest finished ones up to the limit. */
  todos: Schema.Array(Todo),
  /** Every finished to-do, listed or not. */
  doneTotal: NonNegativeInt,
});
export type TodoList = typeof TodoList.Type;

export const TodoCreateInput = Schema.Struct({
  title: TodoTitle,
  notes: Schema.optional(TodoNotes),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  priority: Schema.optional(TodoPriority),
  dueDate: Schema.optional(Schema.NullOr(TodoDueDate)),
  status: Schema.optional(TodoStatus),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
});
export type TodoCreateInput = typeof TodoCreateInput.Type;

/** Omitted fields keep their value; `null` clears a project, due date or thread link. */
export const TodoUpdateInput = Schema.Struct({
  id: TodoId,
  title: Schema.optional(TodoTitle),
  notes: Schema.optional(TodoNotes),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  priority: Schema.optional(TodoPriority),
  dueDate: Schema.optional(Schema.NullOr(TodoDueDate)),
  status: Schema.optional(TodoStatus),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
});
export type TodoUpdateInput = typeof TodoUpdateInput.Type;

export const TodoDeleteInput = Schema.Struct({ id: TodoId });
export type TodoDeleteInput = typeof TodoDeleteInput.Type;

export const TodoDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
export type TodoDeleteResult = typeof TodoDeleteResult.Type;

export class TodosError extends Schema.TaggedError<TodosError>()("TodosError", {
  message: Schema.String,
  todoId: Schema.optional(TodoId),
  cause: Schema.optional(Schema.Defect()),
}) {}
