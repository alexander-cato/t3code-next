import {
  HubDocumentAction,
  HubTaskAction,
  HubTaskPageRequest,
  OrchestratorMcpFailure,
  type HubError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Hubs from "../../../hubs/HubService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HubToolkit } from "./tools.ts";

const coordinator = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "t3_hub")),
  Effect.flatMap((scope) =>
    scope.capabilities.has("orchestration")
      ? Effect.succeed(scope.thread.threadId)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This credential cannot access coordinator Hubs.",
          }),
        ),
  ),
);
const isDocumentAction = Schema.is(HubDocumentAction);
const isTaskAction = Schema.is(HubTaskAction);
const isTaskPage = Schema.is(HubTaskPageRequest);
const invalidChange = (action: "task" | "documents") =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `Supply a valid ${action} change.`,
  });
const refused = (error: HubError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(HubToolkit, {
  t3_hub: McpToolAccess.either(
    (input) =>
      input.action === "status" ||
      input.action === "tasks" ||
      (input.action === "documents" && input.change?.action !== "write"),
    McpToolAccess.readsAsCaller(
      Effect.fnUntraced(function* (input: typeof HubToolkit.tools.t3_hub.parametersSchema.Type) {
        const id = yield* coordinator;
        const hubs = yield* Hubs.HubService;
        if (input.action === "documents") {
          if (!isDocumentAction(input.change)) return yield* invalidChange("documents");
          const documents = yield* hubs
            .readDocuments(id, input.change)
            .pipe(Effect.mapError(refused));
          return { documents };
        }
        if (input.action === "tasks") {
          if (!isTaskPage(input.page)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Supply a Hub task bucket and its cursor if reading another page.",
            });
          }
          return {
            tasksPage: yield* hubs.tasksPage(id, input.page).pipe(Effect.mapError(refused)),
          };
        }
        const hub = yield* hubs.get(id).pipe(Effect.mapError(refused));
        return { hub };
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "documents",
      McpToolAccess.writesOwnerWork(
        "change Hub documents",
        Effect.fnUntraced(function* (input: typeof HubToolkit.tools.t3_hub.parametersSchema.Type) {
          const id = yield* coordinator;
          const hubs = yield* Hubs.HubService;
          if (!isDocumentAction(input.change)) return yield* invalidChange("documents");
          const documents = yield* hubs
            .writeDocument(id, input.change)
            .pipe(Effect.mapError(refused));
          return { documents };
        }),
      ),
      McpToolAccess.writesWithCapability(
        Effect.fnUntraced(function* (
          input: typeof HubToolkit.tools.t3_hub.parametersSchema.Type,
          limits: import("../../threadAccess.ts").CallerLimits,
        ) {
          const id = yield* coordinator;
          const hubs = yield* Hubs.HubService;
          if (!isTaskAction(input.change)) return yield* invalidChange("task");
          const hub = yield* hubs.task(id, input.change, limits).pipe(Effect.mapError(refused));
          return { hub };
        }),
      ),
    ),
  ),
});
