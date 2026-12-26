import {
  isOrchestratorReport,
  isOrchestratorWorkerMessage,
} from "@t3tools/contracts/orchestrators";

import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";

import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import type { ThreadStructure } from "./models.ts";

interface Report {
  readonly completed: boolean;
  conversationFrom: number;
  terminal: TurnItemId | null;
}

export function orchestratorReports(projection: ThreadStructure) {
  const reports = new Map<RunId, Report>();
  const starters = new Set(
    projection.messages.filter(isOrchestratorReport).map((message) => message.id),
  );
  for (const run of projection.runs) {
    if (!starters.has(run.userMessageId) && !isOrchestratorReport({ id: run.userMessageId }))
      continue;
    reports.set(run.id, {
      completed: run.status === "completed",
      conversationFrom: Infinity,
      terminal: null,
    });
  }

  if (!reports.size && !starters.size) return null;
  for (const { item } of projection.visibleTurnItems) {
    const report = item.runId && reports.get(item.runId);
    if (!report || item.ordinal >= report.conversationFrom) continue;
    if (item.type === "user_message" && item.createdBy === "user") {
      report.conversationFrom = item.ordinal;
    } else if (item.type === "assistant_message") {
      if (item.delivery !== "async") report.terminal = item.id;
    } else if (item.type !== "checkpoint" && item.type !== "reasoning") {
      // Providers without phases can narrate before a tool and finish with no answer.
      report.terminal = null;
    }
  }
  return reports;
}

export function orchestratorConversation(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  reports: ReadonlyMap<RunId, Report>,
) {
  return rows.filter(({ item }) => {
    const report = item.runId && reports.get(item.runId);
    if (item.type === "user_message" && isOrchestratorWorkerMessage(item)) {
      return item.attachments.length > 0;
    }
    if (!report || item.ordinal >= report.conversationFrom) return true;
    switch (item.type) {
      case "notification":
        return item.outcome === "failed" || item.sourceQuestion !== undefined;
      case "assistant_message": {
        if (item.attachments?.length || item.delivery === "async") return true;
        const final =
          item.phase === "final_answer" ||
          (item.phase === undefined && report.completed && item.id === report.terminal);
        return !item.streaming && final && item.text.trim().length > 0;
      }
      case "dynamic_tool":
        return (
          item.status === "completed" &&
          (sentMessageFromToolItem(item) !== undefined ||
            htmlRenderFromToolItem(item) !== undefined ||
            mcpAppFromToolItem(item) !== undefined)
        );
      case "user_input_request":
      case "approval_request":
      case "secret_request":
      case "link_request":
      case "handoff_request":
      case "feedback_request":
      case "proposed_plan":
      case "error":
      case "run_interrupt_request":
      case "run_interrupt_result":
        return true;
      case "system_notice":
        return item.level !== "info";
      default:
        return false;
    }
  });
}
