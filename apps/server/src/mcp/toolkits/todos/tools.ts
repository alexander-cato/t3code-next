import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Todos from "../../../todos/Todos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  Todo,
  TodoDeleteResult,
  TodoDoneLimit,
  TodoDueDate,
  TodoId,
  TodoList,
  TodoNotes,
  TodoPriority,
  TodoStatus,
  TodoTitle,
} from "@t3tools/contracts/todos";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Todos.Todos,
  ],
};

const TodosListTool = Tool.make("t3_todos_list", {
  ...shared,
  description:
    "List the user's own to-dos, the cards on their Kanban, not agent work. Unfinished first, then the newest `doneLimit` finished (default 50, max 200) of `doneTotal`.",
  parameters: Schema.Struct({
    status: Schema.optional(TodoStatus),
    projectId: Schema.optional(ProjectId),
    doneLimit: Schema.optional(TodoDoneLimit),
  }),
  success: TodoList,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const TodoSaveTool = Tool.make("t3_todo_save", {
  ...shared,
  description:
    "Add one of the user's own to-dos (omit `id`, give `title`) or change one (give `id`; omitted fields stay, null clears). Not for tracking your own steps or delegated work. A to-do starts no work. `status` moves its Kanban card, `done` finishes it, and any other reopens it.",
  parameters: Schema.Struct({
    id: Schema.optional(TodoId),
    title: Schema.optional(TodoTitle),
    notes: Schema.optional(TodoNotes),
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    priority: Schema.optional(TodoPriority),
    dueDate: Schema.optional(Schema.NullOr(TodoDueDate)),
    status: Schema.optional(TodoStatus),
  }),
  success: Todo,
}).annotate(Tool.Destructive, false);

const TodoDeleteTool = Tool.make("t3_todo_delete", {
  ...shared,
  description: "Delete a to-do, only when the user asks. To finish one, save `status: done`.",
  parameters: Schema.Struct({ id: TodoId }),
  success: TodoDeleteResult,
}).annotate(Tool.Destructive, true);

export const TodosToolkit = Toolkit.make(TodosListTool, TodoSaveTool, TodoDeleteTool);
