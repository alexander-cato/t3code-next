import * as Effect from "effect/Effect";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requireDeviceAccess } from "../device/handlers.ts";
import { VmControlToolkit, VmStandardToolkit } from "./tools.ts";

export const layerStandard = McpToolAccess.toLayer(VmStandardToolkit, {
  vm_upload: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      yield* vms.upload(scope.thread.threadId, input);
      return { message: "The file was copied into the VM." };
    }),
  ),
  vm_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      yield* vms.create({ ...input, threadId: scope.thread.threadId });
      const temporary = input.from && input.mode !== "keep";
      return {
        message: `VM creation started. Check device_list for progress and failures. ${
          temporary
            ? `Temporary copy. Export results and confirm jobs finished with vm_job. Then call device_close with virtualMachine: "${input.name}", shutdown: true to allow cleanup after 24 hours. Keep VM in Devices cancels it.`
            : "This VM will be kept."
        }`,
      };
    }),
  ),
  vm_delete: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      yield* vms.remove(input.name, scope.thread.threadId);
      return { message: "The VM and its guest files were deleted." };
    }),
  ),
  vm_exec: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      return yield* vms.exec(scope.thread.threadId, input);
    }),
  ),
  vm_job: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      return yield* vms.job(scope.thread.threadId, input);
    }),
  ),
  vm_download: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      const { bytes } = yield* vms.download(scope.thread.threadId, input);
      return { message: "The file was copied into the workspace.", bytes };
    }),
  ),
  vm_tools: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      const tools = yield* vms.tools(scope.thread.threadId, input.name);
      // Every schema together is over 150 KB, more than an agent can take in one result.
      if (input.tools !== undefined)
        return tools.filter((tool) => input.tools!.includes(tool.name));
      return {
        tools: tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description.slice(0, 240) } : {}),
        })),
      };
    }),
  ),
});

export const layerControl = McpToolAccess.toLayer(VmControlToolkit, {
  vm_control: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireDeviceAccess;
      const vms = yield* VirtualMachineService.VirtualMachineService;
      return yield* vms.control(scope.thread.threadId, input);
    }),
  ),
});
