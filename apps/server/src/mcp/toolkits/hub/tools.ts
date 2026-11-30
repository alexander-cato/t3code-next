import {
  HubDocumentAction,
  HubDocumentResult,
  HubSnapshot,
  HubTaskAction,
  HubTaskPageRequest,
  HubTasksPage,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as Hubs from "../../../hubs/HubService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const HubTool = Tool.make("t3_hub", {
  description:
    "Manage work from this thread's configured coordinator Hub. Read its status and the first task pages with status. Read more tasks with tasks and a page containing the bucket and its nextTaskCursors value. For todo or queued work, use task with add, edit, queue, or cancel. Assign the requested modelSelection on add or edit. Reuse the same task key when delivery was uncertain, even if a worker has not appeared yet. A new key starts independent work. If a worker is waiting for a decision, read its thread and surface it. For a stalled task, use retry or stop when the owner asks. In a coordinator or its worker thread, use documents to list or read shared MEMORY.md and Library notes, or write Markdown with the most recently read version. Use history to list past Library versions and read with version to retrieve one.",
  parameters: Schema.Struct({
    action: Schema.Literals(["status", "task", "tasks", "documents"]),
    change: Schema.optional(Schema.Union([HubTaskAction, HubDocumentAction])),
    page: Schema.optional(HubTaskPageRequest),
  }),
  success: Schema.Struct({
    hub: Schema.optional(HubSnapshot),
    tasksPage: Schema.optional(HubTasksPage),
    documents: Schema.optional(HubDocumentResult),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    Hubs.HubService,
    ThreadManagement.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Title, "Manage coordinator Hub")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const HubToolkit = Toolkit.make(HubTool);
