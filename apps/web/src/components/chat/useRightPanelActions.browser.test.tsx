import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VirtualMachineState } from "@t3tools/contracts/virtualMachine";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { connectTestEnvironment, liveValue } from "../../../test/testEnvironment";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useDeviceState } from "../../state/device";
import { useEnvironmentQuery } from "../../state/query";
import { virtualMachineEnvironment } from "../../state/virtualMachines";
import { DeviceSetupDialogHost } from "./ChatOverlayHosts";
import { useRightPanelActions } from "./useRightPanelActions";

const deviceState: DeviceServiceState = {
  hosts: [],
  hostStatus: "disabled",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
const machineState: VirtualMachineState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [],
  sessions: [],
  operations: [],
};

async function setup(initialDevices: DeviceServiceState | null) {
  const devices = liveValue(initialDevices);
  const machines = liveValue<VirtualMachineState>(null);
  const environment = await connectTestEnvironment({
    capabilities: { virtualMachines: true },
    answers: {
      [WS_METHODS.subscribeDeviceState]: () => devices.changes,
      [WS_METHODS.subscribeVirtualMachines]: () => machines.changes,
    },
  });
  const threadRef = {
    environmentId: environment.environmentId,
    threadId: ThreadId.make("thread-1"),
  };
  return {
    threadRef,
    devices,
    machines,
    harness: (
      <AppAtomRegistryProvider>
        <Harness threadRef={threadRef} />
      </AppAtomRegistryProvider>
    ),
    [Symbol.asyncDispose]: () => environment[Symbol.asyncDispose](),
  };
}

function Harness({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { environmentId } = threadRef;
  // The app's device surfaces hold these snapshots too, and the hook reads what they loaded.
  const devices = useDeviceState(environmentId);
  const machines = useEnvironmentQuery(
    virtualMachineEnvironment.state({ environmentId, input: {} }),
  );
  const { addDeviceSurfaceStable } = useRightPanelActions({
    activeThreadRef: threadRef,
    activeProject: null,
    activeRightPanelSurface: null,
    serverSettings: { ...DEFAULT_SERVER_SETTINGS, deviceOnboardingCompleted: true },
    pullRequestPanelTarget: null,
    threadPanelPresentation: "inline",
    isServerThread: true,
    embedded: true,
    diffAvailable: false,
    browserAvailable: false,
    canOperatePreview: false,
    diffOpen: false,
    previewPanelOpen: false,
    rightPanelOpen: false,
    canMaximizeRightPanel: false,
    rightPanelMaximized: false,
    supportsPullRequests: false,
    pullRequestsSurfaceAvailable: false,
    subagentsSurfaceAvailable: false,
    gitCwd: null,
    activeProjectCwd: null,
    onDiffPanelOpen: undefined,
  });
  return (
    <>
      <button onClick={addDeviceSurfaceStable}>Devices</button>
      <output>{`devices: ${devices.loaded} machines: ${machines.isSuccess}`}</output>
      <DeviceSetupDialogHost threadKey={scopedThreadKey(threadRef)} threadRef={threadRef} />
    </>
  );
}

const devicePanel = (threadRef: ScopedThreadRef) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);

const expectDevicePanelOpen = (threadRef: ScopedThreadRef) => {
  const state = devicePanel(threadRef);
  const active = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
  expect(state.isOpen).toBe(true);
  expect(active?.kind).toBe("device");
};

describe("addDeviceSurface before the VM snapshot", () => {
  it("opens the device panel instead of setup until VMs are known to be off", async () => {
    await using host = await setup(deviceState);
    await using screen = await render(host.harness);
    await expect.element(screen.getByText("devices: true machines: false")).toBeVisible();
    expect(devicePanel(host.threadRef).isOpen).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Devices" }));
    expectDevicePanelOpen(host.threadRef);

    useRightPanelStore.getState().close(host.threadRef);
    await act(() => host.machines.set(machineState));
    await expect.element(screen.getByText("devices: true machines: true")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Devices" }));
    expectDevicePanelOpen(host.threadRef);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    useRightPanelStore.getState().close(host.threadRef);
    await act(() => host.machines.set({ ...machineState, enabled: false }));
    await userEvent.click(screen.getByRole("button", { name: "Devices" }));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(devicePanel(host.threadRef).isOpen).toBe(false);
  });

  it("opens the device panel while both snapshots are pending", async () => {
    await using host = await setup(null);
    await using screen = await render(host.harness);
    await expect.element(screen.getByText("devices: false machines: false")).toBeVisible();
    expect(devicePanel(host.threadRef).isOpen).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "Devices" }));
    expectDevicePanelOpen(host.threadRef);

    useRightPanelStore.getState().close(host.threadRef);
    await act(() => {
      host.devices.set(deviceState);
      host.machines.set(machineState);
    });
    await expect.element(screen.getByText("devices: true machines: true")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Devices" }));
    expectDevicePanelOpen(host.threadRef);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
