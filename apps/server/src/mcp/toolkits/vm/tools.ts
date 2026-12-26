import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpSchema from "effect/ai/McpSchema";

import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as Resources from "../../../orchestrators/OrchestratorResources.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { DeviceToolUnavailableError } from "@t3tools/contracts/device";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  VirtualMachineControlInput,
  VirtualMachineCreateInput,
  VirtualMachineDownloadInput,
  VirtualMachineError,
  VirtualMachineExecInput,
  VirtualMachineExecResult,
  VirtualMachineJobInput,
  VirtualMachineJobResult,
  VirtualMachineTarget,
  VirtualMachineToolsInput,
  VirtualMachineUploadInput,
} from "@t3tools/contracts/virtualMachine";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  VirtualMachineService.VirtualMachineService,
  Resources.OrchestratorResources,
  ServerSettings.ServerSettingsService,
];
// Agents reach VMs under the same Agent device access consent as simulators.
const failure = Schema.Union([
  VirtualMachineError,
  DeviceToolUnavailableError,
  OrchestratorMcpFailure,
]);
const done = Schema.Struct({ message: Schema.String });

const create = Tool.make("vm_create", {
  description:
    "Request a macOS VM. For copies (from), omit mode for same-thread reuse even for disposable tests. Fully shut down macOS 27 bases. Without from installs Tahoe (~60 GB, kept). Check device_list.",
  parameters: VirtualMachineCreateInput,
  success: done,
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const remove = Tool.make("vm_delete", {
  description:
    "Delete a managed VM and its files only on user request. First device_close with its exact virtualMachine name and shutdown=true.",
  parameters: VirtualMachineTarget,
  success: done,
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const exec = Tool.make("vm_exec", {
  description:
    "Run a guest shell command in a VM opened here with device_open, with access to the logged-in GUI. Use background for long builds or tests. No host mounts: use vm_upload and vm_download.",
  parameters: VirtualMachineExecInput,
  success: VirtualMachineExecResult,
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const job = Tool.make("vm_job", {
  description:
    "Read vm_exec background status, exit code and output tail. Full guest log at logPath. Jobs survive close and suspend but not VM deletion.",
  parameters: VirtualMachineJobInput,
  success: VirtualMachineJobResult,
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const tools = Tool.make("vm_tools", {
  description:
    "Discover Cua tools for guest windows, accessibility and input. Get the needed schemas before vm_control. Prefer element references.",
  parameters: VirtualMachineToolsInput,
  success: Schema.Union([
    Schema.Array(McpSchema.Tool),
    Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) }),
      ),
    }),
  ]),
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const VmControlTool = Tool.make("vm_control", {
  description:
    "Drive this thread's open VM via Cua. Get names and arguments from vm_tools first. Pair element_token with the app pid. Tokens persist per thread and VM. Omit session or use a unique label. On session_ended call start_session. Refresh tokens after that or reopening the VM.",
  parameters: VirtualMachineControlInput,
  success: McpSchema.CallToolResult,
  failure,
  dependencies,
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const upload = Tool.make("vm_upload", {
  description:
    "Copy one workspace file to an absolute guestPath. relativePath must resolve inside the workspace. Archive directories and app bundles first; unpack with vm_exec.",
  parameters: VirtualMachineUploadInput,
  success: done,
  failure,
  dependencies: [...dependencies, ProjectService.ProjectService],
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const download = Tool.make("vm_download", {
  description:
    "Copy one absolute guestPath to a workspace relativePath in an existing directory. Replaces regular files. Archive directories with vm_exec first.",
  parameters: VirtualMachineDownloadInput,
  success: Schema.Struct({ message: Schema.String, bytes: Schema.Number }),
  failure,
  dependencies: [...dependencies, ProjectService.ProjectService],
})
  .annotate(Tool.Readonly, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const VmStandardToolkit = Toolkit.make(create, remove, exec, job, tools, upload, download);
export const VmControlToolkit = Toolkit.make(VmControlTool);
