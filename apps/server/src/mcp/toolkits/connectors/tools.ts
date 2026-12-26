import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import { McpConnectors } from "../../../mcpConnectors/McpConnectors.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../../PreviewAutomationBroker.ts";
import {
  McpConnectorError,
  McpConnectorKey,
  McpConnectorToolName,
  McpToolArguments,
  McpToolDescriptor,
} from "@t3tools/contracts/mcpConnectors";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewAutomationError } from "@t3tools/contracts/previewAutomation";

const failure = Schema.Union([McpConnectorError, OrchestratorMcpFailure]);
const callerDependencies = [McpInvocationContext.McpInvocationContext, ThreadManagementService];
const dependencies = [...callerDependencies, McpConnectors];
const webMcpDependencies = [...callerDependencies, PreviewAutomationBroker];

const visibleToThread = <T extends Tool.Any>(tool: T) =>
  tool.annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

export const ConnectorToolkit = Toolkit.make(
  visibleToThread(
    Tool.make("connector_tools", {
      description:
        "List MCP connectors approved for your provider account. Pass a connector name for its approved tools.",
      parameters: Schema.Struct({ name: Schema.optional(McpConnectorKey.fields.name) }),
      success: Schema.Struct({
        connectors: Schema.optional(Schema.Array(Schema.String)),
        name: Schema.optional(Schema.String),
        tools: Schema.optional(Schema.Array(McpToolDescriptor)),
      }),
      failure,
      dependencies,
    }),
  )
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  visibleToThread(
    Tool.make("connector_call", {
      description: "Call an approved tool from connector_tools on that connector.",
      parameters: Schema.Struct({
        ...McpConnectorKey.fields,
        tool: McpConnectorToolName,
        arguments: Schema.optional(McpToolArguments),
      }),
      success: Schema.Struct({ result: Schema.Json }),
      failure,
      dependencies,
    }),
  )
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true),
  visibleToThread(
    Tool.make("preview_webmcp_tools", {
      description:
        "List WebMCP tools declared by the approved document in the current browser tab.",
      parameters: Schema.Record(Schema.String, Schema.Never),
      success: Schema.Struct({ tools: Schema.Array(McpToolDescriptor) }),
      failure: Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]),
      dependencies: webMcpDependencies,
    }),
  )
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  visibleToThread(
    Tool.make("preview_webmcp_call", {
      description: "Call a tool from preview_webmcp_tools in the current approved browser tab.",
      parameters: Schema.Struct({
        tool: McpConnectorToolName,
        arguments: Schema.optional(McpToolArguments),
      }),
      success: Schema.Struct({ result: Schema.Json }),
      failure: Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]),
      dependencies: webMcpDependencies,
    }),
  )
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true),
);
