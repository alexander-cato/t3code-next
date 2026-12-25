import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import { CommandId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type OrchestratorDecisionInput,
  type OrchestratorDecisionResult,
} from "@t3tools/contracts/orchestrationV2";

export class OrchestratorDecisions extends Context.Service<
  OrchestratorDecisions,
  {
    readonly update: (
      caller: McpThreadCaller,
      input: OrchestratorDecisionInput,
    ) => Effect.Effect<OrchestratorDecisionResult, OrchestratorMcpFailure>;
  }
>()("t3/orchestrators/OrchestratorDecisions") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const update = Effect.fn("OrchestratorDecisions.update")(function* (
    caller: McpThreadCaller,
    input: OrchestratorDecisionInput,
  ) {
    const { threadId } = caller;
    const dispatchFailure = (error: { readonly message: string }) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
    if (input.action === "withdraw") {
      yield* threads
        .dispatch({
          type: "decision.withdraw",
          commandId: CommandId.make(`command:withdraw:${threadId}:${input.requestId}`),
          threadId,
          requestId: input.requestId,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { requestId: input.requestId };
    }
    if (!input.options.includes(input.recommended)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Set recommended to one of these exact options.\n${input.options.join("\n")}`,
      });
    }
    if (new Set(input.options).size !== input.options.length) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Give distinct options.",
      });
    }
    const requestId = RuntimeRequestId.make(
      `decision:${threadId}:${encodeURIComponent(input.key)}`,
    );
    const records = yield* threads
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        runStatuses: ["preparing", "starting", "running", "waiting"],
      })
      .pipe(Effect.mapError(dispatchFailure));
    const shown = {
      requestId,
      message:
        'The decision card is already shown to the user. End the turn now. Your only optional reply is "The decision card is ready." Keep the question, options and recommendation in the card.',
    };
    const existing = records.runtimeRequests.find((request) => request.id === requestId);
    if (existing !== undefined) return existing.status === "pending" ? shown : { requestId };
    const run = ThreadManagement.latestActiveRun(records);
    if (run === undefined || run.providerInstanceId !== caller.providerInstanceId) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "Only the active turn in this chat can raise a decision.",
      });
    }
    yield* threads
      .dispatch({
        type: "decision.ask",
        commandId: CommandId.make(`command:${requestId}:${run.id}`),
        threadId,
        runId: run.id,
        requestId,
        input,
      })
      .pipe(Effect.mapError(dispatchFailure));
    return shown;
  });
  return OrchestratorDecisions.of({ update });
});

export const layer = Layer.effect(OrchestratorDecisions, make);
