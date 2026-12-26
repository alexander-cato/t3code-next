import * as Effect from "effect/Effect";
import * as Resources from "../../../orchestrators/OrchestratorResources.ts";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requireDeviceAccess } from "../device/handlers.ts";
import { VmControlToolkit, VmStandardToolkit } from "./tools.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const useMachine = Effect.fn("handlers.useMachine")(function* <A, E, R>(
  name: string,
  use: (
    vms: VirtualMachineService.VirtualMachineService["Service"],
    threadId: ThreadId,
  ) => Effect.Effect<A, E, R>,
) {
  const { thread } = yield* requireDeviceAccess;
  const vms = yield* VirtualMachineService.VirtualMachineService;
  const resources = yield* Resources.OrchestratorResources;
  return yield* resources.withVirtualMachine(thread.threadId, name, () =>
    use(vms, thread.threadId),
  );
});

export const layerStandard = McpToolAccess.toLayer(VmStandardToolkit, {
  vm_upload: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) =>
      vms.upload(threadId, input).pipe(Effect.as({ message: "The file was copied into the VM." })),
    ),
  ),
  vm_create: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.from ?? input.name, (vms, threadId) =>
      Effect.gen(function* () {
        yield* vms.create({ ...input, threadId });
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
  ),
  vm_delete: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) =>
      vms
        .remove(input.name, { forThread: threadId })
        .pipe(Effect.as({ message: "The VM and its guest files were deleted." })),
    ),
  ),
  vm_exec: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) => vms.exec(threadId, input)),
  ),
  vm_job: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) => vms.job(threadId, input)),
  ),
  vm_download: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) =>
      vms.download(threadId, input).pipe(
        Effect.map(({ bytes }) => ({
          message: "The file was copied into the workspace.",
          bytes,
        })),
      ),
    ),
  ),
  vm_tools: McpToolAccess.readsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) =>
      Effect.gen(function* () {
        const tools = yield* vms.tools(threadId, input.name);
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
  ),
});

export const layerControl = McpToolAccess.toLayer(VmControlToolkit, {
  vm_control: McpToolAccess.actsAsCaller((input) =>
    useMachine(input.name, (vms, threadId) => vms.control(threadId, input)),
  ),
});
