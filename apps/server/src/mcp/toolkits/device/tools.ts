import {
  OrchestratorMcpFailure,
  OrchestratorResourceInput,
  OrchestratorResourceResult,
  DeviceToolCloseInput,
  DeviceToolError,
  DeviceToolListResult,
  DeviceToolOpenInput,
  DeviceToolOpenResult,
  DeviceToolScreenshotResult,
  DeviceToolTargetInput,
  VirtualMachineError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as Resources from "../../../orchestrators/OrchestratorResources.ts";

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
    "Reserve in the working thread across projects. Renew hourly or release by leaseId. Build and display each have one slot. Set targets to compatible device IDs or managed VM names from device_list. Pass hostId for devices. Open the selected target with device_open. If busy wait or choose another. Authorized cleanup closes only sessions opened under this lease and stops exclusively agent-booted local iOS simulators. Never deletes a VM.",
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
    hostId: Schema.optional(
      Schema.String.annotate({ description: "Limit to one device host. Defaults to all hosts." }),
    ),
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
  description: "Capture an open device or VM as PNG. Interact via agent-device or vm_control.",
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
    "Close here. shutdown=true stops devices or suspends unshared VMs. For 24h cleanup, finish jobs and name the temporary virtualMachine with shutdown=true.",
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
