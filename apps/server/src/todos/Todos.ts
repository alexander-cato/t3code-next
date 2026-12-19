import {
  ProjectId,
  ThreadId,
  type Todo,
  type TodoCreateInput,
  type TodoDeleteInput,
  type TodoDeleteResult,
  TodoId,
  type TodoList,
  type TodoPriority,
  type TodosSubscribeInput,
  type TodoStatus,
  type TodoUpdateInput,
  TODOS_DONE_LISTED,
  TODOS_OPEN_MAX,
  TodosError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../serverActivation.ts";

/** The user's backlog: to-dos the Kanban board shows as cards and agents read and change. */
export class Todos extends Context.Service<
  Todos,
  {
    readonly subscribe: (input: TodosSubscribeInput) => Stream.Stream<TodoList, TodosError>;
    readonly list: (input: TodosSubscribeInput) => Effect.Effect<TodoList, TodosError>;
    readonly create: (input: TodoCreateInput) => Effect.Effect<Todo, TodosError>;
    readonly update: (input: TodoUpdateInput) => Effect.Effect<Todo, TodosError>;
    readonly remove: (input: TodoDeleteInput) => Effect.Effect<TodoDeleteResult, TodosError>;
    /** Unlinks to-dos delegated to a thread that was deleted. */
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void, TodosError>;
  }
>()("t3/todos/Todos") {}

interface TodoRow {
  readonly id: string;
  readonly title: string;
  readonly notes: string;
  readonly projectId: string | null;
  readonly priority: TodoPriority;
  readonly dueDate: string | null;
  readonly status: TodoStatus;
  readonly threadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

const fromRow = (row: TodoRow): Todo => ({
  ...row,
  id: TodoId.make(row.id),
  projectId: row.projectId === null ? null : ProjectId.make(row.projectId),
  threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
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
    todo_id AS "id", title AS "title", notes AS "notes", project_id AS "projectId",
    priority AS "priority", due_date AS "dueDate", status AS "status", thread_id AS "threadId",
    created_at AS "createdAt", updated_at AS "updatedAt", completed_at AS "completedAt"`);

  const list = Effect.fn("Todos.list")(
    function* ({ doneLimit }: TodosSubscribeInput) {
      const open = yield* sql<TodoRow>`
      SELECT ${selectColumns} FROM todos WHERE status != 'done' ORDER BY created_at, rowid`;
      const done = yield* sql<TodoRow>`
      SELECT ${selectColumns} FROM todos WHERE status = 'done'
      ORDER BY completed_at DESC, rowid DESC LIMIT ${doneLimit ?? TODOS_DONE_LISTED}`;
      const [total] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM todos WHERE status = 'done'`;
      return {
        todos: [...open, ...done].map(fromRow),
        doneTotal: total?.count ?? 0,
      } satisfies TodoList;
    },
    Effect.mapError(storageError("read the to-dos")),
  );

  const find = (id: TodoId) =>
    sql<TodoRow>`SELECT ${selectColumns} FROM todos WHERE todo_id = ${id}`.pipe(
      Effect.map((rows) => (rows[0] === undefined ? undefined : fromRow(rows[0]))),
      Effect.mapError(storageError("read the to-do", id)),
    );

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
      Stream.mapEffect(() => list(input)),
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
      threadId: input.threadId ?? null,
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
          if (current === undefined) {
            return yield* new TodosError({ message: "To-do not found.", todoId: input.id });
          }
          const status = input.status ?? current.status;
          if (current.status === "done" && status !== "done") yield* requireOpenRoom;
          const next: Todo = {
            ...current,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.notes === undefined ? {} : { notes: input.notes }),
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            ...(input.priority === undefined ? {} : { priority: input.priority }),
            ...(input.dueDate === undefined ? {} : { dueDate: input.dueDate }),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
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

  return Todos.of({ subscribe, list, create, update, remove, forgetThread });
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
