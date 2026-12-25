import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState, IosSimulatorInput } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render } from "../../../test/render";
import { DevicePanel } from "./DevicePanel";

import "~/index.css";

type CommandResult =
  | { _tag: "Success"; value: { hostId: string; deviceId: string } }
  | { _tag: "Failure"; cause: unknown };
const mocks = vi.hoisted(() => ({
  simulator: vi.fn(),
  open: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  close: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  list: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  shutdown: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  openDevice: vi.fn(),
  closeSurface: vi.fn(),
  virtualMachinesEnabled: false,
  virtualMachinesAvailable: true,
  virtualMachinesPending: false,
  listVirtualMachines: vi.fn(),
  closeStoppedDevice: vi.fn(),
}));
const phone = {
  hostId: "local",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS 19",
  booted: false,
  physical: false,
} as const;
const deviceState: DeviceServiceState = {
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This Mac",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready",
  hostStatuses: { local: { status: "ready" } },
  devices: [phone],
  sessions: [
    {
      threadId: ThreadId.make("thread-1"),
      hostId: "local",
      deviceId: "phone",
      platform: "ios",
      openedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
let currentState = deviceState;
// One probe per environment, however many views mount it; each probe sends one list.
vi.mock("~/state/device", async () => {
  const Effect = await import("effect/Effect");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    deviceEnvironment: {
      iosSimulator: { permissionAtom: () => allowed },
      list: "list",
      open: "open",
      close: "close",
      shutdown: "shutdown",
    },
    deviceHostProbeAtom: Atom.family((environmentId: string) =>
      Atom.make(() => Effect.promise(() => mocks.list({ environmentId, input: {} }))),
    ),
    NO_DEVICE_PROBE_ATOM: Atom.make(AsyncResult.initial<void, never>()),
    useDeviceState: () => ({ state: currentState, loaded: true }),
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string | object) =>
    typeof command === "object"
      ? mocks.simulator
      : command === "vm-list"
        ? mocks.listVirtualMachines
        : command === "open"
          ? mocks.open
          : command === "close"
            ? mocks.close
            : command === "list"
              ? mocks.list
              : command === "shutdown"
                ? mocks.shutdown
                : () => Promise.resolve({ _tag: "Success", value: {} }),
}));
vi.mock("~/state/query", () => ({
  formatEnvironmentQueryError: () => "Device failed",
  useEnvironmentQuery: () =>
    mocks.virtualMachinesPending
      ? { data: null, isPending: true, isSuccess: false, error: null }
      : {
          data: {
            enabled: mocks.virtualMachinesEnabled,
            available: mocks.virtualMachinesAvailable,
          },
          isPending: false,
          isSuccess: true,
          error: null,
        },
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("~/state/virtualMachines", () => ({
  useVirtualMachinesSupported: () => true,
  virtualMachineEnvironment: { state: () => null, list: "vm-list" },
}));
vi.mock("~/components/vm/VirtualMachineDeviceSection", () => ({
  VirtualMachineDeviceSection: () => <h3>macOS virtual machines</h3>,
  VirtualMachineSetup: () => null,
}));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      byThreadKey: {},
      openDevice: mocks.openDevice,
      closeSurface: mocks.closeSurface,
      closeStoppedDevice: mocks.closeStoppedDevice,
    }),
    subscribe: () => () => undefined,
  },
  rightPanelHostRef: (ref: unknown) => ref,
  startPanelOpen: () => (open: () => void) => open(),
  selectThreadRightPanelState: () => ({
    isOpen: true,
    activeSurfaceId: "device",
    surfaces: [picker],
  }),
}));
vi.mock("~/components/preview/agentOpenedPreviews", () => ({
  trackUserDeviceOpen: () => () => undefined,
}));
vi.mock("~/components/device/DeviceHostUpdates", () => ({ DeviceHostUpdates: () => null }));
vi.mock("~/components/device/DeviceWorkspace", () => ({
  DeviceWorkspace: ({ onPowerOff }: { onPowerOff: () => void }) => (
    <button onClick={onPowerOff}>Power off</button>
  ),
}));
vi.mock("~/components/preview/PreviewPanelShell", () => ({
  PreviewPanelShell: ({ children }: { children: ReactNode }) => (
    <div className="flex h-full min-h-0 flex-col">{children}</div>
  ),
}));

const threadA = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
// The panel stays mounted across both kinds of switch.
const switches = [
  ["another thread", { environmentId: threadA.environmentId, threadId: ThreadId.make("thread-2") }],
  [
    "the same thread id in another environment",
    { ...threadA, environmentId: EnvironmentId.make("environment-b") },
  ],
] as const;
const threadB = switches[0][1];
const picker: Extract<RightPanelSurface, { kind: "device" }> = { id: "device", kind: "device" };
const phoneTarget = { hostId: "local", deviceId: "phone", platform: "ios", name: "Phone" };
const opened = { _tag: "Success", value: { hostId: "local", deviceId: "phone" } } as const;
const failed = { _tag: "Failure", cause: new Error("boom") } as const;

const deferred = () => {
  let settle!: (result: CommandResult) => void;
  const promise = new Promise<CommandResult>((resolve) => (settle = resolve));
  return { promise, settle };
};

let container: HTMLDivElement;
// Fixed key and a changing threadRef, as RightPanelSurfaceContent mounts it.
const devicePanel = (threadRef: ScopedThreadRef, surface = picker) => (
  <DevicePanel
    key="device-panel"
    mode="embedded"
    threadRef={threadRef}
    surface={surface}
    visible
    onDismissSetup={() => undefined}
  />
);
const startButton = () => container.querySelector<HTMLButtonElement>('[aria-label="Start Phone"]');
const click = (button: HTMLButtonElement | null) =>
  act(async () => {
    button!.click();
  });
const errors = () => container.querySelectorAll('[role="alert"]');

function setup() {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({ _tag: "Success", value: { hostId: "local", deviceId: "" } });
  currentState = deviceState;
  mocks.virtualMachinesEnabled = false;
  mocks.virtualMachinesAvailable = true;
  mocks.virtualMachinesPending = false;
  mocks.listVirtualMachines.mockResolvedValue({ _tag: "Success", value: {} });
  container = document.createElement("div");
  container.style.width = "480px";
  container.style.height = "800px";
}

describe("DevicePanel discovery", () => {
  it("offers Retry for partial iOS discovery even without a detail message", async () => {
    setup();
    currentState = {
      ...deviceState,
      devices: [],
      sessions: [],
      hostStatuses: { local: { status: "ready", iosDiscoveryIncomplete: true } },
    };
    await using screen = await render(devicePanel(threadA), { container });
    expect(container.textContent).toContain("iOS list on This Mac may be incomplete.");
    expect(container.querySelector('[aria-label="Details for This Mac"]')).toBeNull();
    mocks.list.mockClear();
    await click(container.querySelector('[aria-label="Retry device discovery on This Mac"]'));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    currentState = { ...deviceState, sessions: [] };
    await screen.rerender(devicePanel(threadA));
    expect(container.textContent).not.toContain("may be incomplete");
    expect(startButton()).not.toBeNull();
  });

  it("identifies temporary copies by metadata and clears the label after Keep", async () => {
    setup();
    const owned = {
      ...phone,
      id: "12345678-1111-4111-8111-111111111111",
      name: "CCode Test iPhone-17 A",
    };
    const ordinary = {
      ...phone,
      id: "87654321-2222-4222-8222-222222222222",
      name: "CCode Test iPhone-17 B",
    };
    currentState = {
      ...deviceState,
      sessions: [],
      devices: [{ ...owned, temporary: true }, ordinary],
    };
    await using screen = await render(devicePanel(threadA), { container });
    expect(container.textContent).toContain("Temporary · 12345678");
    expect(container.textContent).not.toContain("Temporary · 87654321");
    currentState = { ...currentState, devices: [owned, ordinary] };
    await screen.rerender(devicePanel(threadA));
    expect(container.textContent).not.toContain("Temporary");
    expect(container.querySelector('[aria-label="Start CCode Test iPhone-17 A"]')).not.toBeNull();
    expect(mocks.open).not.toHaveBeenCalled();
  });
});

describe("DevicePanel thread switches", () => {
  it("keeps the latest pick pending across switches away and back", async () => {
    setup();
    const first = deferred();
    const second = deferred();
    const latest = deferred();
    mocks.open
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(latest.promise);
    await using screen = await render(devicePanel(threadA), { container });
    await click(startButton());
    await screen.rerender(devicePanel(threadB));
    await click(startButton());
    await screen.rerender(devicePanel(threadA));
    await click(startButton());

    await act(async () => first.settle(failed));

    expect(startButton()).toBeNull();
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice).not.toHaveBeenCalled();

    await act(async () => second.settle(opened));

    expect(startButton()).toBeNull();
    expect(mocks.openDevice.mock.calls).toEqual([[threadB, phoneTarget]]);

    await act(async () => latest.settle(opened));

    expect(startButton()?.disabled).toBe(false);
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice.mock.calls).toEqual([
      [threadB, phoneTarget],
      [threadA, phoneTarget],
    ]);
  });
});

describe("DevicePanel macOS virtual machines", () => {
  it("discovers VMs during VM-only onboarding and includes them in Refresh devices", async () => {
    setup();
    mocks.virtualMachinesEnabled = true;
    mocks.virtualMachinesAvailable = false;
    currentState = {
      ...deviceState,
      hostStatus: "disabled",
      devices: [],
      sessions: [],
      onboardingCompleted: false,
    };
    await using screen = await render(devicePanel(threadA), { container });
    await vi.waitFor(() => expect(mocks.listVirtualMachines).toHaveBeenCalledTimes(1));
    mocks.virtualMachinesAvailable = true;
    await screen.rerender(devicePanel(threadA));
    await screen.getByRole("button", { name: "Continue", exact: true }).click();
    await screen.getByRole("button", { name: "Continue", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
    currentState = { ...currentState, onboardingCompleted: true };
    await screen.rerender(devicePanel(threadA));
    await screen.getByRole("button", { name: "Refresh devices", exact: true }).click();
    await vi.waitFor(() => expect(mocks.listVirtualMachines).toHaveBeenCalledTimes(2));
    expect(mocks.list).toHaveBeenCalledWith({ environmentId: threadA.environmentId, input: {} });
  });
  it.each([true, false])(
    "lists VMs with the device hub off only when VMs are on: %s",
    async (virtualMachinesEnabled) => {
      setup();
      mocks.virtualMachinesEnabled = virtualMachinesEnabled;
      currentState = { ...deviceState, hostStatus: "disabled", devices: [], sessions: [] };
      await using _screen = await render(devicePanel(threadA), { container });
      expect(container.textContent?.includes("macOS virtual machines")).toBe(
        virtualMachinesEnabled,
      );
      expect(container.textContent?.includes("Simulators and emulators are off.")).toBe(
        virtualMachinesEnabled,
      );
    },
  );

  it("shows the loading view for a click before the first VM snapshot", async () => {
    setup();
    mocks.virtualMachinesPending = true;
    mocks.virtualMachinesEnabled = true;
    currentState = {
      ...deviceState,
      hostStatus: "disabled",
      devices: [],
      sessions: [],
      onboardingCompleted: true,
    };
    await using screen = await render(devicePanel(threadA), { container });
    await expect.element(screen.getByText("Finding devices…")).toBeVisible();
    expect(container.textContent?.includes("Continue")).toBe(false);

    mocks.virtualMachinesPending = false;
    await screen.rerender(devicePanel(threadA));
    await expect
      .element(screen.getByRole("heading", { name: "macOS virtual machines" }))
      .toBeVisible();
    expect(container.textContent?.includes("Continue")).toBe(false);
  });

  it("finishes setup and allows agent access with only macOS VMs", async () => {
    setup();
    mocks.virtualMachinesEnabled = true;
    currentState = {
      ...deviceState,
      hostStatus: "disabled",
      hostStatuses: {},
      devices: [],
      sessions: [],
      onboardingCompleted: false,
      agentAccessEnabled: false,
    };
    await using screen = await render(devicePanel(threadA), { container });
    await screen.getByRole("button", { name: "Continue", exact: true }).click();
    await screen.getByRole("button", { name: "Continue", exact: true }).click();
    await expect
      .element(screen.getByRole("switch", { name: "Allow agents to control devices" }))
      .toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
  });
});

describe("DevicePanel stopping devices", () => {
  const tablet = { ...phone, id: "tablet", name: "Tablet", booted: true } as const;
  const usbPhone = {
    ...phone,
    id: "usb",
    name: "USB Phone",
    booted: true,
    physical: true,
  } as const;
  const shutdownOf = (device: { readonly id: string }) => [
    {
      environmentId: threadA.environmentId,
      input: { hostId: "local", deviceId: device.id, platform: "ios" },
    },
  ];

  it("stops one running device, and stop all stops every running simulator", async () => {
    setup();
    const runningPhone = { ...phone, booted: true };
    currentState = { ...deviceState, devices: [runningPhone, tablet, usbPhone] };
    mocks.shutdown.mockResolvedValue(opened);
    await using screen = await render(devicePanel(threadA), { container });

    await expect
      .element(screen.getByRole("button", { name: "Stop USB Phone" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Stop Tablet" }).click();
    await vi.waitFor(() => expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(tablet)]));

    mocks.shutdown.mockClear();
    await screen.getByRole("button", { name: "Stop all devices" }).click();
    await vi.waitFor(() =>
      expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(runningPhone), shutdownOf(tablet)]),
    );
  });
});

it("keeps the host Create action available across canceled, dismissed and completed repairs", async () => {
  setup();
  currentState = { ...deviceState, devices: [], sessions: [], supportsIosManagement: true };
  const ids = ["12345678-1111-4111-8111-111111111111", "87654321-2222-4222-8222-222222222222"];
  const repaired: string[] = [];
  mocks.simulator.mockImplementation(async ({ input }: { input: IosSimulatorInput }) => {
    if (input.type === "catalog")
      return {
        _tag: "Success",
        value: [
          {
            id: "ios",
            name: "iOS 27",
            models: [{ id: "phone", name: "iPhone 17" }],
            orphanedReservations: ids.filter((id) => !repaired.includes(id)),
          },
        ],
      };
    if (input.type !== "forgetReservation") throw new Error("Unexpected simulator action");
    expect(input.hostId).toBe("local");
    repaired.push(input.reservation);
    return { _tag: "Success", value: [] };
  });
  await using screen = await render(devicePanel(threadA), { container });
  const create = screen.getByRole("button", { name: "Create iOS simulator · This Mac" });
  for (const action of ["Cancel", "Escape", "Keep", "Keep"]) {
    await create.click();
    const id = ids[repaired.length]!;
    await page.getByRole("button", { name: "Keep · Temporary · " + id.slice(0, 8) }).click();
    await expect.element(page.getByText("Temporary · " + id)).toBeVisible();
    if (action === "Escape") await userEvent.keyboard("{Escape}");
    else await page.getByRole("button", { name: action, exact: true }).click();
    await expect.element(create).toBeVisible();
    if (action !== "Keep") expect(repaired).toEqual([]);
  }
  expect(repaired).toEqual(ids);
});

it("creates a simulator on an empty host and requires confirmation before deleting", async () => {
  setup();
  currentState = { ...deviceState, devices: [], sessions: [], supportsIosManagement: true };
  mocks.simulator
    .mockResolvedValueOnce({
      _tag: "Success",
      value: [{ id: "ios", name: "iOS 27", models: [{ id: "phone", name: "iPhone 17" }] }],
    })
    .mockResolvedValue({ _tag: "Success", value: [] });
  await using screen = await render(devicePanel(threadA), { container });
  const button = (text: string) =>
    Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === text) ??
    null;
  await click(button("Create iOS simulator · This Mac"));
  await click(button("Create"));
  expect(mocks.simulator).toHaveBeenLastCalledWith({
    environmentId: threadA.environmentId,
    input: { type: "create", hostId: "local", runtime: "ios", model: "phone", name: "iPhone 17" },
  });
  currentState = { ...currentState, devices: [phone] };
  await screen.rerender(devicePanel(threadA));
  await click(container.querySelector('[aria-label="Manage Phone"]'));
  await click(button("Delete…"));
  expect(mocks.simulator).toHaveBeenCalledTimes(2);
  await click(button("Delete"));
  expect(mocks.simulator).toHaveBeenLastCalledWith({
    environmentId: threadA.environmentId,
    input: { type: "delete", hostId: "local", deviceId: phone.id },
  });
});
