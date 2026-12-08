import { OrchestratorList, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorService } from "../../../orchestrators/OrchestratorService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const OrchestratorTool = Tool.make("t3_orchestrator", {
  description:
    "A project's orchestrator is the chat that oversees its work and runs agent chats. `list` orchestrators with their agents. `add` an existing chat by `threadId` so its orchestrator hears when it finishes, or `remove` it; `orchestratorThreadId` defaults to this chat. From other chats, change these only on user request.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "add", "remove"]),
    threadId: Schema.optional(ThreadId),
    orchestratorThreadId: Schema.optional(ThreadId),
  }),
  success: Schema.Struct({
    orchestrators: Schema.optional(OrchestratorList.fields.orchestrators),
    threadId: Schema.optional(ThreadId),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    OrchestratorService,
    ThreadManagement.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Title, "Manage orchestrators")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const OrchestratorAgentsToolkit = Toolkit.make(OrchestratorTool);
