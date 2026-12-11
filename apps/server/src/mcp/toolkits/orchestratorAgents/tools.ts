import {
  OrchestratorAgentLimit,
  OrchestratorDecisionInput,
  OrchestratorDecisionResult,
  OrchestratorList,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorService } from "../../../orchestrators/OrchestratorService.ts";
import { OrchestratorDecisions } from "../../../orchestrators/OrchestratorDecisions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const OrchestratorTool = Tool.make("t3_orchestrator", {
  description:
    "A project's orchestrator is the chat that oversees its work and runs agent chats. `list` orchestrators with their agents. `add` an existing chat by `threadId` so its orchestrator hears when it finishes, or `remove` it or a queued launch. `limit` sets `agentLimit`, how many agents work at once. `orchestratorThreadId` defaults to this chat. From other chats, change these only on user request.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "add", "remove", "limit"]),
    threadId: Schema.optional(ThreadId),
    orchestratorThreadId: Schema.optional(ThreadId),
    agentLimit: Schema.optional(OrchestratorAgentLimit),
  }),
  success: Schema.Struct({
    orchestrators: Schema.optional(OrchestratorList.fields.orchestrators),
    threadId: Schema.optional(ThreadId),
    agentLimit: Schema.optional(OrchestratorAgentLimit),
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

const DecisionTool = Tool.make("t3_decision", {
  description:
    "Ask for a decision in your own chat and keep working. Give a stable key, one question, short options, one recommended option, and links to the affected chats or pull requests. The user's answer arrives as a new user message. Reuse the key when retrying. Withdraw an obsolete decision by requestId. If a provider question already exists, link to it instead of asking again.",
  parameters: OrchestratorDecisionInput,
  success: OrchestratorDecisionResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    OrchestratorDecisions,
    ThreadManagement.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Title, "Ask or withdraw a decision")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const OrchestratorAgentsToolkit = Toolkit.make(OrchestratorTool, DecisionTool);
