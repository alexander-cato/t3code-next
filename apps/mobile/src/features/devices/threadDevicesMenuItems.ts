import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isVirtualMachineMissing,
  type VirtualMachineState,
} from "@t3tools/contracts/virtualMachine";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

import { threadDevicePreviews, virtualMachinePreviewKey } from "./threadDevicePreviews";

export interface ThreadDevicesMenuItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: "iphone" | "desktopcomputer";
  readonly disabled: boolean;
  /** The device preview key to open. */
  readonly deviceKey: string;
}

/** What is open in the thread, then the macOS VMs this connection can open there. */
export function threadDevicesMenuItems(
  input: {
    readonly threadId: ThreadId;
    readonly devices: DeviceServiceState | null;
    readonly virtualMachines: VirtualMachineState | null | undefined;
    readonly canOpenVirtualMachines: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ThreadDevicesMenuItem> {
  const previews = threadDevicePreviews(
    input.devices,
    input.threadId,
    input.virtualMachines,
    undefined,
    resolve,
  );
  const open = new Set(previews.map((preview) => preview.key));
  const virtualMachines = input.virtualMachines;
  return [
    ...previews.map((preview) => ({
      id: preview.key,
      title: preview.name,
      subtitle: preview.description,
      icon: preview.kind === "vm" ? ("desktopcomputer" as const) : ("iphone" as const),
      disabled: false,
      deviceKey: preview.key,
    })),
    ...(virtualMachines?.enabled && virtualMachines.available
      ? virtualMachines.machines
          .filter(
            (machine) =>
              !open.has(virtualMachinePreviewKey(machine.name)) &&
              !isVirtualMachineMissing(virtualMachines, machine.name) &&
              !virtualMachines.operations.some(
                (operation) => operation.name === machine.name && operation.status === "creating",
              ),
          )
          .map((machine) => {
            const running = machine.status === "running" || machine.status === "ready";
            return {
              id: `open:${machine.name}`,
              title: running
                ? resolve(msg`Open ${{ name: machine.name }}`)
                : resolve(msg`Start ${{ name: machine.name }}`),
              subtitle:
                virtualMachines.lumeRefused && !running
                  ? resolve(msg("Lume refused Cua's request. Updating Cua Spaces may fix it."))
                  : resolve(msg("macOS virtual machine")),
              icon: "desktopcomputer" as const,
              disabled: !input.canOpenVirtualMachines,
              deviceKey: virtualMachinePreviewKey(machine.name),
            };
          })
      : []),
  ];
}
