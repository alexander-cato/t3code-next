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
    (input) => input.action === "list",
    McpToolAccess.readsAsCaller(
      Effect.fnUntraced(function* (_input: Input) {
        return yield* (yield* OrchestratorService).list;
      }),
    ),
    // An agent's reports start turns in its orchestrator, so the caller must match both chats' modes.
    McpToolAccess.writesThreads(
      (input: Input) => [input.threadId, input.orchestratorThreadId],
      Effect.fnUntraced(function* (input: Input) {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_orchestrator");
        if (input.action === "limit") {
          if (input.agentLimit === undefined) return yield* invalid("limit needs an agentLimit.");
          yield* (yield* OrchestratorService)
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
        yield* (yield* OrchestratorService)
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
