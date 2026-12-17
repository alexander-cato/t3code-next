import {
  OrchestratorAgentLimit,
  OrchestratorDecisionInput,
  OrchestratorDecisionResult,
  OrchestratorList,
  OrchestratorHistoryInput,
  OrchestratorWorkPage,
  OrchestratorEvidence,
  OrchestratorTaskPlan,
  OrchestratorTask,
  ProjectId,
  TrimmedNonEmptyString,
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
    "List leads and agents. Page work via status (history:true for resolved). Handoff authorized work by projectId, stable key and message. Leads track a threadId with plan or untrack it. Agents record their own evidence. Add a chat or remove a chat or queued launch by threadId. Limit sets agentLimit. Defaults to this lead.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "list",
      "add",
      "remove",
      "limit",
      "status",
      "handoff",
      "track",
      "untrack",
      "record",
    ]),
    projectId: Schema.optional(ProjectId),
    history: Schema.optional(Schema.Boolean),
    query: Schema.optional(OrchestratorHistoryInput.fields.query),
    offset: Schema.optional(OrchestratorHistoryInput.fields.offset),
    key: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
    message: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8000))),
    plan: Schema.optional(OrchestratorTaskPlan),
    evidence: Schema.optional(OrchestratorEvidence),
    threadId: Schema.optional(ThreadId),
    orchestratorThreadId: Schema.optional(ThreadId),
    agentLimit: Schema.optional(OrchestratorAgentLimit),
  }),
  success: Schema.Struct({
    orchestrators: Schema.optional(OrchestratorList.fields.orchestrators),
    global: OrchestratorList.fields.global,
    work: Schema.optional(OrchestratorWorkPage),
    task: Schema.optional(Schema.NullOr(OrchestratorTask)),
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
