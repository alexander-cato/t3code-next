import * as Effect from "effect/Effect";

import * as Todos from "../../../todos/Todos.ts";
import { assertNotFromLink } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { TodosToolkit } from "./tools.ts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TODOS_DONE_LIMIT_MAX, TODOS_DONE_LISTED, type TodosError } from "@t3tools/contracts/todos";

const toFailure = (error: TodosError) =>
  new OrchestratorMcpFailure({
    code: error.cause === undefined ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const refused = "read or change this environment's to-dos";
/** Keeps one answer readable; the description states it. */

// To-dos are personal, so unlike other reads and writes, even a full-access link gets none of them.
const refuseLinkedWork = loadCaller().pipe(
  Effect.flatMap((caller) => assertNotFromLink(caller, refused)),
);

export const layer = McpToolAccess.toLayer(TodosToolkit, {
  t3_todos_list: McpToolAccess.reads(({ doneLimit = TODOS_DONE_LISTED, ...filter }) =>
    Effect.gen(function* () {
      yield* refuseLinkedWork;
      const todos = yield* Todos.Todos;
      return yield* todos
        .list({ ...filter, doneLimit: Math.min(doneLimit, TODOS_DONE_LIMIT_MAX) })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  t3_todo_save: McpToolAccess.writes(
    ({ id, title, ...fields }) =>
      Effect.gen(function* () {
        yield* refuseLinkedWork;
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
        yield* refuseLinkedWork;
        const todos = yield* Todos.Todos;
        return yield* todos.remove(input).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers: { refused } },
  ),
});
