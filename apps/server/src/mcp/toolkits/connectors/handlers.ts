import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import { McpConnectors } from "../../../mcpConnectors/McpConnectors.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PreviewAutomationBroker } from "../../PreviewAutomationBroker.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { ConnectorToolkit } from "./tools.ts";
import { type McpToolDescriptor } from "@t3tools/contracts/mcpConnectors";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type PreviewAutomationOperation } from "@t3tools/contracts/previewAutomation";

const connectorCaller = Effect.gen(function* () {
  const caller = yield* loadCaller();
  yield* assertLiveCaller(caller);
  yield* assertNotLinked(caller, "use this environment's MCP connectors");
  const scope = yield* McpInvocationContext.requireThreadScope(caller.scope, "MCP connectors");
  return {
    provider: scope.thread.providerInstanceId,
    interactionMode: caller.limits.interactionMode,
  };
});

const requireActionMode = (mode: string) =>
  mode === "plan"
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Connector and WebMCP calls are unavailable in Plan mode.",
        }),
      )
    : Effect.void;

const webMcp = Effect.fn("ConnectorToolkit.webMcp")(function* <A>(
  operation: Extract<PreviewAutomationOperation, "webMcpList" | "webMcpCall">,
  input: unknown,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker;
  return yield* broker.invoke<A>({ scope, operation, input, updateCurrentTab: false });
});

export const layer = McpToolAccess.toLayer(ConnectorToolkit, {
  connector_tools: McpToolAccess.readsAsCaller(({ name }) =>
    Effect.gen(function* () {
      const { provider } = yield* connectorCaller;
      const connectors = yield* McpConnectors;
      return name === undefined
        ? { connectors: yield* connectors.available(provider) }
        : yield* connectors.listTools(name, provider);
    }),
  ),
  connector_call: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { provider, interactionMode } = yield* connectorCaller;
      yield* requireActionMode(interactionMode);
      const connectors = yield* McpConnectors;
      return yield* connectors.callTool(input.name, provider, input.tool, input.arguments ?? {});
    }),
  ),
  preview_webmcp_tools: McpToolAccess.readsAsCaller((input) =>
    webMcp<{ tools: ReadonlyArray<typeof McpToolDescriptor.Type> }>("webMcpList", input),
  ),
  preview_webmcp_call: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      yield* requireActionMode(caller.limits.interactionMode);
      return yield* webMcp<{ result: Schema.Json }>("webMcpCall", input);
    }),
  ),
});
