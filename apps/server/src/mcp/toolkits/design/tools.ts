import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Designs from "../../../design/Designs.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  Design,
  DesignId,
  DesignLibrary,
  DesignName,
  DesignUpdateInput,
} from "@t3tools/contracts/design";
import { NonNegativeInt, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Designs.Designs,
  ],
};

const ProjectTarget = Schema.optionalKey(
  ProjectId.annotate({ description: "Defaults to your thread's project." }),
);

const DesignReadTool = Tool.make("t3_design_read", {
  ...shared,
  description:
    "Read the project's designs: static canvases the user sees in the Design panel beside chat. Without `designId`, lists them.",
  parameters: Schema.Struct({ projectId: ProjectTarget, designId: Schema.optionalKey(DesignId) }),
  success: Schema.Struct({
    library: Schema.optionalKey(DesignLibrary),
    design: Schema.optionalKey(Design),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const DesignWriteTool = Tool.make("t3_design_write", {
  ...shared,
  description:
    "Create a design (omit `designId`, give `name`) or revise one. Layers are a flat list painted in order: frame, rect, ellipse, text. Each `layers` entry adds or changes the layer with its `id`, keeping omitted fields; `remove: true` deletes it and its children. A child's `parentId` is a frame; its x/y are relative to it. Colors are CSS colors; text paints in `color`. The user edits designs too: read one before revising it.",
  parameters: Schema.Struct({
    projectId: ProjectTarget,
    designId: Schema.optionalKey(DesignId),
    name: Schema.optionalKey(DesignName),
    layers: DesignUpdateInput.fields.layers,
  }),
  success: Schema.Struct({
    designId: DesignId,
    name: Schema.String,
    revision: NonNegativeInt,
    layerCount: NonNegativeInt,
  }),
}).annotate(Tool.Destructive, true);

export const DesignToolkit = Toolkit.make(DesignReadTool, DesignWriteTool);
