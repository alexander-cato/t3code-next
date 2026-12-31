import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type VirtualMachineState } from "@t3tools/contracts/virtualMachine";
import { expect, it } from "vite-plus/test";

import { virtualMachinePreviewKey } from "./threadDevicePreviews";
import { threadDevicesMenuItems } from "./threadDevicesMenuItems";

const threadId = ThreadId.make("thread");
const virtualMachines: VirtualMachineState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [
    { name: "open-mac", status: "ready" },
    { name: "stopped-mac", status: "stopped" },
    { name: "new-mac", status: "running" },
    { name: "deleted-mac", status: "stopped" },
  ],
  policies: [{ name: "deleted-mac", identity: "a".repeat(64), policy: "temporary", issue: "gone" }],
  sessions: [{ name: "open-mac", threadId }],
  operations: [{ name: "new-mac", status: "creating", error: null }],
};

it("lists the thread's open VM, then the VMs it can start, skipping ones still being created or deleted from Lume", () => {
  const items = threadDevicesMenuItems({
    threadId,
    devices: null,
    virtualMachines,
    canOpenVirtualMachines: false,
  });
  expect(items.map((item) => [item.title, item.disabled, item.deviceKey])).toEqual([
    ["open-mac", false, virtualMachinePreviewKey("open-mac")],
    ["Start stopped-mac", true, virtualMachinePreviewKey("stopped-mac")],
  ]);
  expect(
    threadDevicesMenuItems({
      threadId,
      devices: null,
      virtualMachines: { ...virtualMachines, lumeRefused: true },
      canOpenVirtualMachines: true,
    }).at(-1),
  ).toMatchObject({
    subtitle: "Lume refused Cua's request. Updating Cua Spaces may fix it.",
    disabled: false,
  });
  expect(
    threadDevicesMenuItems({
      threadId,
      devices: null,
      virtualMachines: { ...virtualMachines, enabled: false },
      canOpenVirtualMachines: true,
    }),
  ).toEqual([]);
});
