import "~/index.css";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  ThreadId,
  VirtualMachineError,
  type VirtualMachineState,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { VirtualMachineDeviceSection, VirtualMachineSetup } from "./VirtualMachineDeviceSection";
import { takeVirtualMachineOpen } from "./virtualMachinePanelSession";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  removeExternal: vi.fn(),
  setPolicy: vi.fn(),
  configure: vi.fn(),
  stop: vi.fn(),
  canConfigure: true,
  state: undefined as VirtualMachineState | undefined,
}));
const state: VirtualMachineState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [],
  sessions: [],
  operations: [],
};
vi.mock("~/state/virtualMachines", async () => {
  const { Atom } = await import("effect/reactivity");
  const permission = Atom.make(true);
  const denied = Atom.make(false);
  const command = (label: string) => ({
    label,
    permissionAtom: () => (label === "configure" && !mocks.canConfigure ? denied : permission),
  });
  return {
    useVirtualMachinesSupported: () => true,
    virtualMachineEnvironment: {
      state: () => null,
      list: command("list"),
      configure: command("configure"),
      create: command("create"),
      open: command("open"),
      stop: command("stop"),
      remove: command("remove"),
      removeExternal: command("removeExternal"),
      setPolicy: command("setPolicy"),
      dismiss: command("dismiss"),
    },
  };
});
vi.mock("~/state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/query")>()),
  useEnvironmentQuery: () => ({ data: mocks.state, error: null, refresh: () => {} }),
  formatEnvironmentQueryError: () => "VM command failed",
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) => (input: unknown) => {
    if (command.label === "list") return mocks.list(input);
    if (command.label === "create") return mocks.create(input);
    if (command.label === "removeExternal") return mocks.removeExternal(input);
    if (command.label === "setPolicy") return mocks.setPolicy(input);
    if (command.label === "configure") return mocks.configure(input);
    if (command.label === "stop") return mocks.stop(input);
    return Promise.resolve({ _tag: "Success", value: {} });
  },
}));

const threadRef = {
  environmentId: EnvironmentId.make("vm-section-env"),
  threadId: ThreadId.make("vm-section-thread"),
};

function setup(next: Partial<VirtualMachineState> = {}) {
  useRightPanelStore.setState({ byThreadKey: {} });
  mocks.canConfigure = true;
  mocks.state = { ...state, ...next };
  mocks.list.mockReset().mockResolvedValue({ _tag: "Success", value: state });
  mocks.create.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.removeExternal.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.setPolicy.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  mocks.configure.mockReset().mockResolvedValue({ _tag: "Success", value: state });
  mocks.stop.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
}

it("blocks an existing VM name before creation even when the form is submitted directly", async () => {
  setup({ machines: [{ name: "native-tile", status: "stopped" }] });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("native-tile");
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeDisabled();
  await act(() => document.querySelector("form")!.requestSubmit());
  expect(mocks.create).not.toHaveBeenCalled();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("another-mac");
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeEnabled();
});

const base = {
  name: "prepared-base",
  identity: "a".repeat(64),
  location: "home",
  power: "stopped",
  canCopy: true,
  canSchedule: false,
  canDelete: false,
  template: true,
};
const ordinary = {
  ...base,
  name: "ordinary-vm",
  identity: "b".repeat(64),
  template: false,
  canSchedule: true,
  canDelete: true,
};

async function chooseSource(mode: "template" | "clone", name: string) {
  await page
    .getByText(mode === "template" ? "Create from template" : "Clone an existing VM", {
      exact: true,
    })
    .click();
  await page
    .getByRole("combobox", { name: mode === "template" ? "Template" : "Source VM" })
    .click();
  await page.getByRole("option", { name, exact: true }).click();
}

it("limits template selection to explicit designations and sends the selected identity", async () => {
  setup({ inventory: [base, ordinary] });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByText("Create from template", { exact: true }).click();
  await page.getByRole("combobox", { name: "Template" }).click();
  await expect.element(page.getByRole("option", { name: ordinary.name })).not.toBeInTheDocument();
  await page.getByRole("option", { name: base.name }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  await page.getByRole("button", { name: "Create VM", exact: true }).click();
  expect(mocks.create).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: {
      name: "tile-27-3",
      threadId: threadRef.threadId,
      cpu: 4,
      memoryGb: 8,
      source: { name: base.name, identity: base.identity, kind: "template" },
    },
  });
});

it.each(["Reuse VM", "Create clean copy"])(
  "offers the verified guest and waits for the user to choose %s",
  async (choice) => {
    const reusable = {
      name: ordinary.name,
      identity: ordinary.identity,
      reuseIdentity: "c".repeat(64),
    };
    setup({
      hostName: "Test Mac",
      inventory: [
        base,
        {
          ...ordinary,
          canCopy: false,
          canSchedule: false,
          canDelete: false,
          cleanupAfter: 2_000_000_000_000,
        },
      ],
      machines: [{ name: ordinary.name, status: "stopped" }],
      policies: [{ ...reusable, policy: "temporary", cleanupAfter: 2_000_000_000_000 }],
    });
    mocks.create.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new VirtualMachineError({ operation: "create", reason: "reuse-available", reusable }),
      ),
    });
    await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
    await screen.getByRole("button", { name: "Create VM", exact: true }).click();
    await chooseSource("template", base.name);
    await page.getByRole("textbox", { name: "Virtual machine name" }).fill("isolation");
    await page.getByRole("button", { name: "Create VM", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Reuse VM" })).toBeVisible();
    expect(takeVirtualMachineOpen(threadRef, ordinary.name)).toBeUndefined();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await page.getByRole("button", { name: choice }).click();
    if (choice === "Reuse VM") {
      expect(takeVirtualMachineOpen(threadRef, ordinary.name)).toEqual({
        reuseIdentity: reusable.reuseIdentity,
      });
      expect(mocks.create).toHaveBeenCalledTimes(1);
      return;
    }
    expect(mocks.create.mock.lastCall?.[0].input).toMatchObject({
      mode: "clean",
      name: "isolation",
      threadId: threadRef.threadId,
    });
  },
);

it("keeps a chosen base that starts running instead of falling back to a Tahoe download", async () => {
  setup({ inventory: [base] });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await chooseSource("template", base.name);
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  mocks.state = {
    ...mocks.state!,
    inventory: [{ ...base, power: "running", canCopy: false }],
  };
  await screen.rerender(<VirtualMachineDeviceSection threadRef={{ ...threadRef }} />);
  await expect.element(page.getByText(/selected source is unavailable/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeDisabled();
  await act(() => document.querySelector("form")!.requestSubmit());
  expect(mocks.create).not.toHaveBeenCalled();
  await page.getByText("Fresh macOS install").click();
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeEnabled();
});

it("retries a failed clone from its own base after a later Tahoe create", async () => {
  setup({ inventory: [ordinary] });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await chooseSource("clone", ordinary.name);
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  await page.getByRole("button", { name: "Clone VM", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tahoe-later");
  await page.getByRole("button", { name: "Create VM", exact: true }).click();
  expect(mocks.create).toHaveBeenLastCalledWith({
    environmentId: threadRef.environmentId,
    input: { name: "tahoe-later", cpu: 4, memoryGb: 8 },
  });
  mocks.state = {
    ...mocks.state!,
    operations: [{ name: "tile-27-3", status: "failed", error: "Clone failed" }],
  };
  await screen.rerender(<VirtualMachineDeviceSection threadRef={{ ...threadRef }} />);
  await userEvent.click(screen.getByRole("button", { name: "Retry setup", exact: true }));
  await expect
    .element(page.getByRole("combobox", { name: "Source VM" }))
    .toHaveTextContent(ordinary.name);
});

it("shows one VM while creation finishes, then replaces its progress with Open", async () => {
  setup({
    machines: [{ name: "native-tile-tests", status: "running" }],
    operations: [{ name: "native-tile-tests", status: "creating", error: null }],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await expect.element(screen.getByText("Preparing desktop and input…")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open native-tile-tests", exact: true }))
    .not.toBeInTheDocument();
  mocks.state = { ...mocks.state!, operations: [] };
  await screen.rerender(<VirtualMachineDeviceSection threadRef={{ ...threadRef }} />);
  await expect
    .element(screen.getByRole("button", { name: "Open native-tile-tests", exact: true }))
    .toBeVisible();
});

it("retries creation with the same name when no guest was registered", async () => {
  setup({
    operations: [{ name: "missing-guest", status: "failed", error: "Image download failed" }],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await userEvent.click(screen.getByRole("button", { name: "Retry setup", exact: true }));
  await expect
    .element(page.getByRole("textbox", { name: "Virtual machine name" }))
    .toHaveValue("missing-guest");
});

it("opens a VM from the list in its own device tab and asks that tab to start it", async () => {
  setup({ machines: [{ name: "stopped-mac", status: "stopped" }] });
  useRightPanelStore.getState().open(threadRef, "device");
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Start stopped-mac", exact: true }).click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toEqual({ id: "device:@vm:stopped-mac", kind: "device", virtualMachine: "stopped-mac" });
  expect(takeVirtualMachineOpen(threadRef, "stopped-mac")).toEqual({});
});

it("releases only the verified temporary guest in the current thread", async () => {
  setup({
    machines: [{ name: ordinary.name, status: "running" }],
    hostName: "Test Mac",
    inventory: [
      {
        ...ordinary,
        power: "running",
        canCopy: false,
        canSchedule: false,
        canDelete: false,
        cleanupAfter: 2_000_000_000_000,
      },
    ],
    sessions: [{ name: ordinary.name, threadId: threadRef.threadId }],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: `Actions for ${ordinary.name}` }).click();
  await expect.element(page.getByRole("menuitem", { name: "Keep VM" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "Release for cleanup" }).click();
  expect(mocks.stop).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: {
      name: ordinary.name,
      release: { threadId: threadRef.threadId, identity: ordinary.identity },
    },
  });
});

it("suspends a running VM from its row, like stopping a simulator", async () => {
  setup({
    machines: [
      { name: "running-mac", status: "running" },
      { name: "stopped-mac", status: "stopped" },
    ],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await expect
    .element(screen.getByRole("button", { name: "Suspend stopped-mac", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Suspend running-mac", exact: true }).click();
  expect(mocks.stop).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: { name: "running-mac" },
  });
});

it("turns VM support on from the device list", async () => {
  setup({ enabled: false });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await screen.getByRole("button", { name: "Turn on", exact: true }).click();
  expect(mocks.configure).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: { enabled: true },
  });
});

it("discovers saved VM support during setup and retries a failed initial probe", async () => {
  setup({ available: false, unavailableReason: null });
  mocks.canConfigure = false;
  let failDiscovery!: (result: { _tag: "Failure"; cause: object }) => void;
  const discovery = new Promise<{ _tag: "Failure"; cause: object }>((resolve) => {
    failDiscovery = resolve;
  });
  mocks.list.mockReturnValueOnce(discovery);
  await using screen = await render(
    <VirtualMachineSetup environmentId={threadRef.environmentId} />,
  );
  await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
  await expect.element(screen.getByText("Checking Lume and Cua…")).toBeVisible();
  await expect.element(screen.getByText("Lume is not available yet.")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("switch", { name: "Use macOS virtual machines" }))
    .toBeDisabled();
  await act(async () => {
    failDiscovery({ _tag: "Failure", cause: {} });
    await discovery;
  });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("VM command failed");
  mocks.list.mockImplementationOnce(() => {
    mocks.state = state;
    return Promise.resolve({ _tag: "Success", value: state });
  });
  await screen.getByRole("button", { name: "Retry VM discovery" }).click();
  await expect
    .element(screen.getByText("Lume and Cua are available.", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(mocks.list).toHaveBeenCalledTimes(2);
  expect(mocks.configure).not.toHaveBeenCalled();
});

it("names the host and original Lume target before sending a permanent deletion", async () => {
  setup({
    hostName: "fixture-mac",
    external: [{ name: ordinary.name, status: "stopped" }],
    inventory: [ordinary],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await expect.element(screen.getByText(/Origin unknown/)).toBeVisible();
  await screen.getByRole("button", { name: `Actions for ${ordinary.name}` }).click();
  await page.getByRole("menuitem", { name: "Delete from Lume" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect.element(confirmation).toBeVisible();
  expect(confirmation.element().textContent).toContain("fixture-mac");
  expect(confirmation.element().textContent).toContain(ordinary.name);
  expect(mocks.removeExternal).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Permanently delete VM" }).click();
  expect(mocks.removeExternal).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: { name: ordinary.name, identity: ordinary.identity },
  });
});

it("cancels a saved cleanup even when the inventory target is ambiguous", async () => {
  setup({
    hostName: "fixture-mac",
    external: [{ name: ordinary.name, status: "ambiguous" }],
    policies: [
      { name: ordinary.name, identity: ordinary.identity, policy: "temporary", cleanupAfter: 1 },
    ],
  });
  await using screen = await render(<VirtualMachineDeviceSection threadRef={threadRef} />);
  await expect.element(screen.getByText(/Name matches multiple VMs/)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: `Open ${ordinary.name} in CCode` }))
    .toBeDisabled();
  await screen.getByRole("button", { name: "Keep VM" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Keep VM" }).click();
  expect(mocks.setPolicy).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: { name: ordinary.name, identity: ordinary.identity, policy: "keep" },
  });
});
