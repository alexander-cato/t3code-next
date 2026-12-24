import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorService } from "../../../orchestrators/OrchestratorService.ts";
import { OrchestratorDecisions } from "../../../orchestrators/OrchestratorDecisions.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  OrchestratorAgentLimit,
  OrchestratorList,
  OrchestratorHistoryInput,
  OrchestratorWorkPage,
  OrchestratorEvidence,
  OrchestratorTaskPlan,
  OrchestratorTask,
} from "@t3tools/contracts/orchestrators";
import {
  OrchestratorDecisionInput,
  OrchestratorDecisionResult,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectId,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

const OrchestratorTool = Tool.make("t3_orchestrator", {
  description:
    "List leads. Page status (history for resolved). Handoff by projectId, stable key and message. Use reports keys. Continue read_report with offset and revision as query. Ack with receiptToken as query. Track threadId with plan or untrack. Record evidence. Add/remove by threadId. Limit sets agentLimit.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "list",
      "add",
      "remove",
      "limit",
      "status",
      "handoff",
      "report",
      "reports",
      "read_report",
      "ack_report",
      "reissue_report",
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
    handoffKey: Schema.optional(Schema.String),
    nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
    reportsUnavailable: Schema.optional(Schema.Boolean),
    reportsDeferred: Schema.optional(Schema.Boolean),
    revision: Schema.optional(Schema.String),
    receiptToken: Schema.optional(Schema.String),
    evidence: Schema.optional(Schema.String),
    reports: Schema.optional(
      Schema.Array(
        Schema.Struct({
          key: Schema.String,
          threadId: ThreadId,
          projectId: ProjectId,
          requestItemId: TurnItemId,
          requestRunId: RunId,
          runId: Schema.optional(RunId),
          resumeRunId: Schema.optional(RunId),
          workerThreadId: Schema.optional(ThreadId),
          workerRunId: Schema.optional(RunId),
          workers: Schema.optional(
            Schema.Array(
              Schema.Struct({
                threadId: ThreadId,
                runId: Schema.optional(RunId),
              }),
            ),
          ),
          nextWorkerCursor: Schema.optional(Schema.String),
          workersPending: Schema.optional(Schema.Boolean),
          workersUnavailable: Schema.optional(Schema.Boolean),
          incomplete: Schema.optional(Schema.Boolean),
          recovery: Schema.optional(Schema.Literals(["reissue", "held", "new_handoff"])),
          read: Schema.optional(Schema.Boolean),
          status: Schema.Literals(["open", "pending", "accepted", "failed"]),
          itemId: Schema.optional(TurnItemId),
        }),
      ),
    ),
    nextOffset: Schema.optional(Schema.NullOr(OrchestratorHistoryInput.fields.offset)),
    task: Schema.optional(Schema.NullOr(OrchestratorTask)),
    threadId: Schema.optional(ThreadId),
    agentLimit: Schema.optional(OrchestratorAgentLimit),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    OrchestratorService,
    OrchestratorMcpService,
    ThreadManagement.ThreadManagementService,
    McpInvocationContext.McpInvocationContext,
  ],
})
  .annotate(Tool.Title, "Manage orchestrators")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DecisionTool = Tool.make("t3_decision", {
  description:
    "Ask for a decision in your chat and keep working. Give a stable key, one question, short options with one recommended, and links to the affected chats or pull requests. The answer arrives as a new user message. Reuse the key to retry. Withdraw an obsolete decision by requestId. Link to an existing provider question instead of asking again.",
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
