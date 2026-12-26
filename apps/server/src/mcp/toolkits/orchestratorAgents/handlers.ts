import * as Effect from "effect/Effect";

import {
  handoffCommandId,
  OrchestratorService,
} from "../../../orchestrators/OrchestratorService.ts";
import { fitsReportPage } from "../../../orchestrators/OrchestratorReports.ts";
import { OrchestratorDecisions } from "../../../orchestrators/OrchestratorDecisions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import { assertLiveCaller, readCaller, type Caller } from "../../threadAccess.ts";
import { OrchestratorAgentsToolkit } from "./tools.ts";
import {
  isGlobalOrchestratorThreadId,
  type OrchestratorError,
} from "@t3tools/contracts/orchestrators";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

type Input = typeof OrchestratorAgentsToolkit.tools.t3_orchestrator.parametersSchema.Type;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const refused = (error: OrchestratorError) => invalid(error.message);

export const layer = McpToolAccess.toLayer(OrchestratorAgentsToolkit, {
  t3_decision: McpToolAccess.actsAsCaller(
    Effect.fnUntraced(function* (
      input: typeof OrchestratorAgentsToolkit.tools.t3_decision.parametersSchema.Type,
    ) {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_decision");
      return yield* (yield* OrchestratorDecisions).update(caller.thread, input);
    }),
  ),
  t3_orchestrator: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "status" || input.action === "reports",
    McpToolAccess.readsAsCaller(
      Effect.fnUntraced(function* (input: Input) {
        const orchestrators = yield* OrchestratorService;
        if (input.action === "list") return yield* orchestrators.list;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_orchestrator");
        if (input.action === "reports") {
          if (scope.client || caller.thread.subagent) return yield* invalid("Lead chat required.");
          const context = yield* readCaller();
          yield* assertLiveCaller(context);
          if (!context.caller || input.offset !== undefined)
            return yield* invalid("Pass nextCursor as query for the next reports page.");
          return yield* orchestrators.handoffReports
            .reports(context.caller, {
              key: input.key,
              cursor: input.query,
              history: input.history,
              projectId: input.projectId,
            })
            .pipe(Effect.mapError(refused));
        }
        const work = yield* orchestrators
          .status(
            {
              orchestratorThreadId: caller.thread.threadId,
              query: input.query ?? "",
              offset: input.offset ?? 0,
            },
            input.history === true,
            input.projectId,
            isGlobalOrchestratorThreadId(caller.thread.threadId)
              ? (page) => fitsReportPage({ work: page, reportsUnavailable: true })
              : undefined,
          )
          .pipe(Effect.mapError(refused));
        if (
          isGlobalOrchestratorThreadId(caller.thread.threadId) &&
          !scope.client &&
          !caller.thread.subagent &&
          !input.history &&
          !input.query &&
          !input.offset
        ) {
          const inbox = yield* Effect.gen(function* () {
            const context = yield* readCaller();
            yield* assertLiveCaller(context);
            if (!context.caller) return yield* invalid("Lead chat required.");
            return yield* orchestrators.handoffReports.reports(context.caller, {
              projectId: input.projectId,
            });
          }).pipe(Effect.orElseSucceed(() => ({ reportsUnavailable: true })));
          return fitsReportPage({ work, ...inbox })
            ? { work, ...inbox }
            : { work, reportsDeferred: true };
        }
        return { work };
      }),
    ),
    // Worker membership can start turns. Handoff receipts have no caller-selected target.
    McpToolAccess.writesThreads(
      (input: Input) => [input.threadId, input.orchestratorThreadId],
      Effect.fnUntraced(function* (input: Input, validated: Caller) {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_orchestrator");
        const orchestrators = yield* OrchestratorService;
        if (
          input.action === "report" ||
          input.action === "read_report" ||
          input.action === "ack_report" ||
          input.action === "reissue_report"
        ) {
          if (
            scope.client ||
            caller.thread.subagent ||
            !scope.capabilities.has("orchestration") ||
            !validated.caller ||
            !input.key ||
            Object.entries(input).some(
              ([field, value]) =>
                value !== undefined &&
                field !== "action" &&
                field !== "key" &&
                !(input.action === "read_report" && (field === "offset" || field === "query")) &&
                !(input.action === "ack_report" && field === "query"),
            )
          ) {
            return yield* invalid(
              "Use only key, plus offset and revision as query for read_report or the final receiptToken as query for ack_report.",
            );
          }
          if (input.action === "ack_report") {
            if (!input.query) return yield* invalid("Pass the final receiptToken as query.");
            return yield* orchestrators.handoffReports
              .acknowledge(validated.caller, input.key, input.query)
              .pipe(Effect.mapError(refused));
          }
          if (input.action === "reissue_report") {
            return yield* orchestrators
              .reissueReport(validated.caller, input.key)
              .pipe(Effect.mapError(refused));
          }
          if (input.action === "read_report") {
            if (!isGlobalOrchestratorThreadId(validated.caller.id))
              return yield* invalid("Global chat required.");
            const offset = input.offset ?? 0;
            const receipt = yield* orchestrators.handoffReports
              .readTarget(validated.caller, input.key, offset, input.query)
              .pipe(Effect.mapError(refused));
            const page = yield* (yield* OrchestratorMcpService)
              .readThread(scope, {
                threadId: receipt.threadId,
                itemId: receipt.itemId,
                textOffset: offset,
                maxCharsPerItem: 3_000,
                limit: 1,
                runLimit: 1,
              })
              .pipe(McpToolAccess.withHistoryPermit);
            const [item] = page.items;
            if (!item) return yield* invalid("Result unavailable.");
            // Agent reads omit local, completed and unset fields. Keep explicit provenance intact.
            const message = {
              ...item,
              sourceThreadId: item.sourceThreadId ?? page.thread.threadId,
              visibility: item.visibility ?? "local",
              status: item.status ?? "completed",
              textTruncated: item.textTruncated ?? false,
              text: item.text ?? null,
              messageId: item.messageId ?? null,
              createdBy: item.createdBy ?? null,
              creationSource: item.creationSource ?? null,
              title: item.title ?? null,
            };
            return yield* orchestrators.handoffReports
              .servePage(validated.caller, input.key, offset, message, input.query)
              .pipe(Effect.mapError(refused));
          }
          const receipt = yield* orchestrators.handoffReports
            .report(validated.caller, input.key)
            .pipe(Effect.mapError(refused));
          return { reports: [receipt] };
        }
        if (input.action === "handoff") {
          if (!input.projectId || !input.key || !input.message)
            return yield* invalid("handoff needs projectId, key and message.");
          const threadId = yield* orchestrators
            .handoff(caller.thread.threadId, input.projectId, input.key, input.message)
            .pipe(Effect.mapError(refused));
          return isGlobalOrchestratorThreadId(caller.thread.threadId)
            ? {
                threadId,
                handoffKey:
                  "message:" + handoffCommandId(caller.thread.threadId, input.projectId, input.key),
              }
            : { threadId };
        }
        if (input.action === "track" || input.action === "record" || input.action === "untrack") {
          const threadId = input.threadId ?? caller.thread.threadId;
          const change =
            input.action === "record"
              ? input.evidence && { evidence: input.evidence }
              : input.action === "untrack"
                ? { plan: null }
                : input.plan && { plan: input.plan };
          if (!change) return yield* invalid("track needs plan. record needs evidence.");
          const task = yield* orchestrators
            .updateTask(caller.thread.threadId, threadId, change)
            .pipe(Effect.mapError(refused));
          return { threadId, task };
        }
        if (input.action === "limit") {
          if (input.agentLimit === undefined) return yield* invalid("limit needs an agentLimit.");
          if (input.orchestratorThreadId && input.orchestratorThreadId !== caller.thread.threadId)
            return yield* invalid("Only the project orchestrator may set its limit.");
          yield* orchestrators
            .setAgentLimit({
              orchestratorThreadId: input.orchestratorThreadId ?? caller.thread.threadId,
              agentLimit: input.agentLimit,
            })
            .pipe(Effect.mapError(refused));
          return { agentLimit: input.agentLimit };
        }
        if (input.threadId === undefined)
          return yield* invalid(`${input.action} needs a threadId.`);
        // A queued launch has no chat yet for the access check above to see, so its owner decides.
        yield* orchestrators
          .setAgent(
            {
              threadId: input.threadId,
              orchestratorThreadId:
                input.action === "remove"
                  ? null
                  : (input.orchestratorThreadId ?? caller.thread.threadId),
            },
            undefined,
            caller.thread.threadId,
          )
          .pipe(Effect.mapError(refused));
        return { threadId: input.threadId };
      }),
    ),
  ),
});
