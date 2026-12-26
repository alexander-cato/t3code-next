import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../serverActivation.ts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type Todo,
  TodoDueDate,
  type TodoCreateInput,
  type TodoDeleteInput,
  type TodoDeleteResult,
  type TodoGetInput,
  TodoId,
  type TodoList,
  type TodoPriority,
  type TodoStartChatInput,
  type TodoStartChatResult,
  type TodoSummaryList,
  type TodosSubscribeInput,
  type TodoStatus,
  type TodoUpdateInput,
  TODO_NOTES_PREVIEW_LENGTH,
  TODOS_DONE_LISTED,
  TODOS_OPEN_MAX,
  TodosError,
} from "@t3tools/contracts/todos";

/** The user's backlog: to-dos the Kanban board shows as cards and agents read and change. */
export class Todos extends Context.Service<
  Todos,
  {
    readonly subscribe: (input: TodosSubscribeInput) => Stream.Stream<TodoSummaryList, TodosError>;
    /** To-dos with their full notes; a project narrows `doneTotal` too. */
    readonly list: (input: TodosFilter) => Effect.Effect<TodoList, TodosError>;
    readonly get: (input: TodoGetInput) => Effect.Effect<Todo, TodosError>;
    /** Links the to-do to a new chat, or says which chat it already has. */
    readonly startChat: (
      input: TodoStartChatInput,
    ) => Effect.Effect<TodoStartChatResult, TodosError>;
    readonly create: (input: TodoCreateInput) => Effect.Effect<Todo, TodosError>;
    readonly update: (input: TodoUpdateInput) => Effect.Effect<Todo, TodosError>;
    readonly remove: (input: TodoDeleteInput) => Effect.Effect<TodoDeleteResult, TodosError>;
    /** Unlinks to-dos delegated to a thread that was deleted. */
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void, TodosError>;
  }
>()("t3/todos/Todos") {}

interface TodosFilter extends TodosSubscribeInput {
  readonly status?: TodoStatus | undefined;
  readonly projectId?: ProjectId | undefined;
}

interface TodoSummaryRow {
  readonly id: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly priority: TodoPriority;
  readonly dueDate: string | null;
  readonly status: TodoStatus;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

interface TodoRow extends TodoSummaryRow {
  readonly notes: string;
}

const isDueDate = Schema.is(TodoDueDate);

// A day written before calendar validation reads as no day, rather than sinking the whole list.
const fromRow = <Row extends TodoSummaryRow>(row: Row) => ({
  ...row,
  id: TodoId.make(row.id),
  projectId: row.projectId === null ? null : ProjectId.make(row.projectId),
  threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
  dueDate: row.dueDate !== null && isDueDate(row.dueDate) ? row.dueDate : null,
});

const storageError = (operation: string, todoId?: TodoId) => (cause: unknown) =>
  new TodosError({
    message: `Could not ${operation}.`,
    ...(todoId === undefined ? {} : { todoId }),
    cause,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const revision = yield* SubscriptionRef.make(0);
  const changed = SubscriptionRef.update(revision, (value) => value + 1);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const selectColumns = sql.literal(`
    todo_id AS "id", title AS "title", project_id AS "projectId",
    priority AS "priority", due_date AS "dueDate", status AS "status", thread_id AS "threadId",
    created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"`);

  const notesColumn = sql.literal(`notes AS "notes"`);
  const previewColumn = sql.literal(
    `substr(notes, 1, ${TODO_NOTES_PREVIEW_LENGTH}) AS "notesPreview"`,
  );

  // One transaction, so a to-do moving to or from done is never in both halves, or neither.
  const read = <Row extends TodoSummaryRow>(
    column: typeof notesColumn,
    { doneLimit, status, projectId }: TodosFilter,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const inProject = projectId === undefined ? sql`1 = 1` : sql`project_id = ${projectId}`;
          const open =
            status === "done"
              ? []
              : yield* sql<Row>`
                  SELECT ${selectColumns}, ${column} FROM todos
                  WHERE ${status === undefined ? sql`status != 'done'` : sql`status = ${status}`}
                    AND ${inProject}
                  ORDER BY created_at, rowid`;
          const done =
            status !== undefined && status !== "done"
              ? []
              : yield* sql<Row>`
                  SELECT ${selectColumns}, ${column} FROM todos
                  WHERE status = 'done' AND ${inProject}
                  ORDER BY completed_at DESC, rowid DESC LIMIT ${doneLimit ?? TODOS_DONE_LISTED}`;
          const [total] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM todos WHERE status = 'done' AND ${inProject}`;
          return { todos: [...open, ...done].map(fromRow), doneTotal: total?.count ?? 0 };
        }),
      )
      .pipe(Effect.mapError(storageError("read the to-dos")));

  const list = Effect.fn("Todos.list")((input: TodosFilter) => read<TodoRow>(notesColumn, input));

  const find = (id: TodoId) =>
    sql<TodoRow>`SELECT ${selectColumns}, ${notesColumn} FROM todos WHERE todo_id = ${id}`.pipe(
      Effect.mapError(storageError("read the to-do", id)),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(new TodosError({ message: "To-do not found.", todoId: id }))
          : Effect.succeed<Todo>(fromRow(row)),
      ),
    );

  const get = Effect.fn("Todos.get")(({ id }: TodoGetInput) => find(id));

  const requireProject = Effect.fn("Todos.requireProject")(function* (
    projectId: ProjectId | null | undefined,
  ) {
    if (projectId === null || projectId === undefined) return;
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(storageError("read the project")));
    if (Option.isNone(project)) {
      return yield* new TodosError({ message: `Project ${projectId} was not found.` });
    }
  });

  const subscribe = (input: TodosSubscribeInput) =>
    SubscriptionRef.changes(revision).pipe(
      Stream.mapEffect(() =>
        read<TodoSummaryRow & { readonly notesPreview: string }>(previewColumn, input),
      ),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    );

  const requireOpenRoom = Effect.gen(function* () {
    const [count] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM todos WHERE status != 'done'`;
    if ((count?.count ?? 0) >= TODOS_OPEN_MAX) {
      return yield* new TodosError({
        message: `At most ${TODOS_OPEN_MAX} to-dos can be open. Finish or delete one first.`,
      });
    }
  });

  const create = Effect.fn("Todos.create")(function* (input: TodoCreateInput) {
    yield* requireProject(input.projectId);
    const uuid = yield* random.uuidV4().pipe(Effect.mapError(storageError("create the to-do")));
    const now = yield* nowIso;
    const status = input.status ?? "backlog";
    const todo: Todo = {
      id: TodoId.make(`todo:${uuid}`),
      title: input.title,
      notes: input.notes ?? "",
      projectId: input.projectId ?? null,
      priority: input.priority ?? "none",
      dueDate: input.dueDate ?? null,
      status,
      threadId: null,
      createdAt: now,
      updatedAt: now,
      completedAt: status === "done" ? now : null,
    };
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (status !== "done") yield* requireOpenRoom;
          yield* sql`
            INSERT INTO todos (todo_id, title, notes, project_id, priority, due_date, status,
              thread_id, created_at, updated_at, completed_at)
            VALUES (${todo.id}, ${todo.title}, ${todo.notes}, ${todo.projectId}, ${todo.priority},
              ${todo.dueDate}, ${todo.status}, ${todo.threadId}, ${todo.createdAt},
              ${todo.updatedAt}, ${todo.completedAt})`;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(storageError("save the to-do")(cause)),
        }),
      );
    yield* changed;
    return todo;
  });

  const update = Effect.fn("Todos.update")(function* (input: TodoUpdateInput) {
    if (input.projectId !== undefined) yield* requireProject(input.projectId);
    const now = yield* nowIso;
    // One transaction, so a concurrent edit or delete never lands between the read and the write.
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* find(input.id);
          const status = input.status ?? current.status;
          if (current.status === "done" && status !== "done") yield* requireOpenRoom;
          const next: Todo = {
            ...current,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.notes === undefined ? {} : { notes: input.notes }),
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            ...(input.priority === undefined ? {} : { priority: input.priority }),
            ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
            status,
            updatedAt: now,
            completedAt:
              status !== "done" ? null : current.status === "done" ? current.completedAt : now,
          };
          yield* sql`
            UPDATE todos SET title = ${next.title}, notes = ${next.notes},
              project_id = ${next.projectId}, priority = ${next.priority},
              due_date = ${next.dueDate}, status = ${next.status}, thread_id = ${next.threadId},
              updated_at = ${next.updatedAt}, completed_at = ${next.completedAt}
            WHERE todo_id = ${input.id}`;
          return next;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(storageError("save the to-do", input.id)(cause)),
        }),
      );
    yield* changed;
    return next;
  });

  const startChat = Effect.fn("Todos.startChat")(function* (input: TodoStartChatInput) {
    const now = yield* nowIso;
    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const todo = yield* find(input.id);
          if (todo.threadId !== null) {
            const [chat] = yield* sql<{ readonly deletedAt: string | null }>`
              SELECT deleted_at AS "deletedAt" FROM orchestration_v2_projection_threads
              WHERE thread_id = ${todo.threadId}`;
            if (chat?.deletedAt === null) return { todo, chat: "exists" as const };
            if (chat === undefined && todo.threadId !== input.replaceThreadId) {
              return { todo, chat: "unsent" as const };
            }
          }
          if (todo.projectId === null) {
            return yield* new TodosError({
              message: "Choose a project for this to-do before starting a chat.",
              todoId: input.id,
            });
          }
          yield* requireProject(todo.projectId);
          const status = todo.status === "backlog" ? ("in_progress" as const) : todo.status;
          yield* sql`
            UPDATE todos SET thread_id = ${input.threadId}, status = ${status}, updated_at = ${now}
            WHERE todo_id = ${input.id}`;
          return {
            todo: { ...todo, threadId: input.threadId, status, updatedAt: now },
            chat: "claimed" as const,
          };
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(storageError("start the chat", input.id)(cause)),
        }),
      );
    if (result.chat === "claimed") yield* changed;
    return result satisfies TodoStartChatResult;
  });

  const remove = Effect.fn("Todos.remove")(function* (input: TodoDeleteInput) {
    const deleted = yield* sql<{ readonly id: string }>`
      DELETE FROM todos WHERE todo_id = ${input.id} RETURNING todo_id AS "id"`.pipe(
      Effect.mapError(storageError("delete the to-do", input.id)),
    );
    if (deleted.length > 0) yield* changed;
    return { deleted: deleted.length > 0 };
  });

  const forgetThread = Effect.fn("Todos.forgetThread")(function* (threadId: ThreadId) {
    const unlinked = yield* sql<{ readonly id: string }>`
      UPDATE todos SET thread_id = NULL WHERE thread_id = ${threadId}
      RETURNING todo_id AS "id"`.pipe(Effect.mapError(storageError("unlink the deleted thread")));
    if (unlinked.length > 0) yield* changed;
  });

  return Todos.of({ subscribe, list, get, startChat, create, update, remove, forgetThread });
});

export const layer = Layer.effect(Todos, make);

/** Deleting a thread unlinks the to-dos delegated to it; the to-dos stay. */
export const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const todos = yield* Todos;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "thread.deleted"
          ? todos
              .forgetThread(event.threadId)
              .pipe(Effect.catch((cause) => Effect.logWarning("to-do cleanup skipped", { cause })))
          : Effect.void,
      ),
    );
  }),
);
