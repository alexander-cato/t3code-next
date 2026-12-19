import { OrchestratorMcpFailure, type TodosError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Todos from "../../../todos/Todos.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TodosToolkit } from "./tools.ts";

const toFailure = (error: TodosError) =>
  new OrchestratorMcpFailure({
    code: error.cause === undefined ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const refused = "change this environment's to-dos";

export const layer = McpToolAccess.toLayer(TodosToolkit, {
  t3_todos_list: McpToolAccess.reads(({ status, projectId, doneLimit }) =>
    Effect.gen(function* () {
      const todos = yield* Todos.Todos;
      const { todos: listed, doneTotal } = yield* todos
        .list({ doneLimit })
        .pipe(Effect.mapError(toFailure));
      return {
        todos: listed.filter(
          (todo) =>
            (status === undefined || todo.status === status) &&
            (projectId === undefined || todo.projectId === projectId),
        ),
        doneTotal,
      };
    }),
  ),
  t3_todo_save: McpToolAccess.writes(
    ({ id, title, ...fields }) =>
      Effect.gen(function* () {
        const todos = yield* Todos.Todos;
        if (id !== undefined) {
          return yield* todos
            .update({ id, ...(title === undefined ? {} : { title }), ...fields })
            .pipe(Effect.mapError(toFailure));
        }
        if (title === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A new to-do needs `title`.",
          });
        }
        return yield* todos.create({ title, ...fields }).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers: { refused } },
  ),
  t3_todo_delete: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const todos = yield* Todos.Todos;
        return yield* todos.remove(input).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers: { refused } },
  ),
});
