import {
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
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
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Todos from "../../../todos/Todos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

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
    "List the user's own to-dos, the cards they keep on Kanban, not agent work. Unfinished first, then the newest finished up to `doneLimit` (default 50) of `doneTotal`.",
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
    "Add one of the user's own to-dos (omit `id`, give `title`) or change one (give `id`; omitted fields stay, null clears). Not for tracking your own steps or delegated work. A to-do starts no work. `status` moves its Kanban card, `done` finishes it, and any other reopens it. `threadId` links the chat working on it.",
  parameters: Schema.Struct({
    id: Schema.optional(TodoId),
    title: Schema.optional(TodoTitle),
    notes: Schema.optional(TodoNotes),
    projectId: Schema.optional(Schema.NullOr(ProjectId)),
    priority: Schema.optional(TodoPriority),
    dueDate: Schema.optional(Schema.NullOr(TodoDueDate)),
    status: Schema.optional(TodoStatus),
    threadId: Schema.optional(Schema.NullOr(ThreadId)),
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
