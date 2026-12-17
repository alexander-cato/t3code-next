import { OrchestratorMcpFailure, type OrchestratorError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { OrchestratorService } from "../../../orchestrators/OrchestratorService.ts";
import { OrchestratorDecisions } from "../../../orchestrators/OrchestratorDecisions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OrchestratorAgentsToolkit } from "./tools.ts";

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
    (input) => input.action === "list" || input.action === "status",
    McpToolAccess.readsAsCaller(
      Effect.fnUntraced(function* (input: Input) {
        const orchestrators = yield* OrchestratorService;
        if (input.action === "list") return yield* orchestrators.list;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_orchestrator");
        const work = yield* orchestrators
          .status(
            {
              orchestratorThreadId: caller.thread.threadId,
              query: input.query ?? "",
              offset: input.offset ?? 0,
            },
            input.history === true,
            input.projectId,
          )
          .pipe(Effect.mapError(refused));
        return { work };
      }),
    ),
    // An agent's reports start turns in its orchestrator, so the caller must match both chats' modes.
    McpToolAccess.writesThreads(
      (input: Input) => [input.threadId, input.orchestratorThreadId],
      Effect.fnUntraced(function* (input: Input) {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_orchestrator");
        const orchestrators = yield* OrchestratorService;
        if (input.action === "handoff") {
          if (!input.projectId || !input.key || !input.message)
            return yield* invalid("handoff needs projectId, key and message.");
          const threadId = yield* orchestrators
            .handoff(caller.thread.threadId, input.projectId, input.key, input.message)
            .pipe(Effect.mapError(refused));
          return { threadId };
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
