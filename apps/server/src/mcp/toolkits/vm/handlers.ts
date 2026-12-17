import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Resources from "../../../orchestrators/OrchestratorResources.ts";
import * as VirtualMachineService from "../../../vm/VirtualMachineService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { requireDeviceAccess } from "../device/handlers.ts";
import { VmControlToolkit, VmStandardToolkit } from "./tools.ts";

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
    useMachine(input.from ?? input.name, (vms) =>
      vms.create(input).pipe(
        Effect.as({
          message:
            input.from === undefined
              ? "VM creation started. device_list reports progress and any failure."
              : `Cloning ${input.from} started. device_list reports progress and any failure.`,
        }),
      ),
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
