import {
  DeviceToolCloseInput,
  DeviceToolError,
  DeviceToolListResult,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolScreenshotResult,
  DeviceToolTargetInput,
} from "@t3tools/contracts/device";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Resources from "../../../orchestrators/OrchestratorResources.ts";
import {
  OrchestratorResourceInput,
  OrchestratorResourceResult,
} from "@t3tools/contracts/orchestratorResources";
import { VirtualMachineError } from "@t3tools/contracts/virtualMachine";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  DeviceService.DeviceService,
  VirtualMachineService.VirtualMachineService,
  ServerSettings.ServerSettingsService,
];

const DeviceToolFailure = Schema.Union([
  DeviceToolError,
  VirtualMachineError,
  OrchestratorMcpFailure,
]);

const ResourceTool = Tool.make("t3_resource", {
  description:
    "Reserve here. Build is for native apps, full test suites and packaged builds, not lint, type checks or focused tests. native false if it compiles no native code. minFreeGiB defaults to 18, stopFreeGiB 13. Queued? End turn. On wake reserve again. Set CCODE_BUILD_OUTPUT and TMPDIR to outputDir. Auto-delete unless keepOutput. Renew hourly. Release by leaseId. Device/VM targets from device_list, hostId for devices. cleanup closes own sessions only.",
  parameters: OrchestratorResourceInput,
  success: OrchestratorResourceResult,
  failure: DeviceToolFailure,
  dependencies: [...dependencies, Resources.OrchestratorResources],
})
  .annotate(Tool.Title, "Coordinate shared resources")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ResourceToolkit = Toolkit.make(ResourceTool);

const DeviceListTool = Tool.make("device_list", {
  description:
    "List iOS simulators, Android emulators, macOS VMs, hosts, owners and Lume slots before device_open.",
  // An empty struct serializes as `anyOf [object, array]`, which some
  // providers reject and then drop every tool on the server with it.
  parameters: Schema.Struct({
    hostId: Schema.optional(Schema.String),
  }),
  success: DeviceToolListResult,
  failure: DeviceToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List devices")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceOpenTool = Tool.make("device_open", {
  description:
    "Open hostId + deviceId or virtualMachine from device_list here. Boots if needed. Returns pinned agent-device or VM controls. Build, test and drive macOS apps in a VM to keep the host free.",
  parameters: DeviceToolOpenInput,
  success: DeviceToolOpenResult,
  failure: DeviceToolFailure,
  dependencies: [
    ...dependencies,
    Resources.OrchestratorResources,
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig.ServerConfig,
    // The thread's project can name the Expo project a cloud device runs under.
    ProjectService.ProjectService,
  ],
})
  .annotate(Tool.Title, "Open device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DeviceScreenshotTool = Tool.make("device_screenshot", {
  description: "Capture an open device or VM as PNG.",
  parameters: DeviceToolTargetInput,
  success: DeviceToolScreenshotResult,
  failure: DeviceToolFailure,
  dependencies: [...dependencies, Resources.OrchestratorResources],
})
  .annotate(Tool.Title, "Screenshot device")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeviceCloseTool = Tool.make("device_close", {
  description:
    "Close here. shutdown stops devices or suspends unshared VMs. For 24h cleanup finish jobs and name the temporary deviceId or virtualMachine with shutdown=true.",
  parameters: DeviceToolCloseInput,
  success: Schema.Record(Schema.String, Schema.Never),
  failure: DeviceToolFailure,
  dependencies: [...dependencies, Resources.OrchestratorResources],
})
  .annotate(Tool.Title, "Close device")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DeviceStandardToolkit = Toolkit.make(DeviceListTool, DeviceOpenTool, DeviceCloseTool);

export const DeviceScreenshotToolkit = Toolkit.make(DeviceScreenshotTool);

export const DeviceToolkit = Toolkit.make(
  DeviceListTool,
  DeviceOpenTool,
  DeviceScreenshotTool,
  DeviceCloseTool,
);
