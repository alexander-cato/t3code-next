import {
  ComputerToolActInput,
  ComputerToolError,
  ComputerToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as HostComputerUse from "../../../computerUse/HostComputerUse.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const failure = Schema.Union([ComputerToolError, OrchestratorMcpFailure]);

export const ComputerScreenshotTool = Tool.make("computer_screenshot", {
  description:
    "See the Mac app window the user shared with this thread in Settings → Computer use. Fails unless one is shared.",
  parameters: Schema.Record(Schema.String, Schema.Never),
  success: ComputerToolResult,
  failure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HostComputerUse.HostComputerUse,
  ],
})
  .annotate(Tool.Title, "Screenshot shared window")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ComputerActTool = Tool.make("computer_act", {
  description:
    "Act in the shared window and get a new screenshot. x and y are pixels in the latest one. kind: click (x, y), type or paste (text), key (key, modifiers), scroll (x, y, dx, dy: lines, positive is right/down) or menu (path). If the window is not frontmost, ask the user to bring it forward.",
  parameters: ComputerToolActInput,
  success: ComputerToolResult,
  failure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HostComputerUse.HostComputerUse,
  ],
})
  .annotate(Tool.Title, "Act in shared window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ComputerScreenshotToolkit = Toolkit.make(ComputerScreenshotTool);
export const ComputerActToolkit = Toolkit.make(ComputerActTool);
