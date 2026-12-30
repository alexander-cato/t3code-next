import "~/index.css";
import { AuthOrchestrationReadScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VirtualMachineError, type VirtualMachineState } from "@t3tools/contracts/virtualMachine";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  connectTestEnvironment,
  liveValue,
  pendingAnswer,
  type RpcAnswer,
} from "../../../test/testEnvironment";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { VirtualMachineDeviceSection, VirtualMachineSetup } from "./VirtualMachineDeviceSection";
import { takeVirtualMachineOpen } from "./virtualMachinePanelSession";

const threadId = ThreadId.make("vm-section-thread");
const state: VirtualMachineState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [],
  sessions: [],
  operations: [],
};

async function setup(
  next: Partial<VirtualMachineState> = {},
  scopes?: ReadonlyArray<AuthEnvironmentScope>,
) {
  useRightPanelStore.setState({ byThreadKey: {} });
  const machines = liveValue<VirtualMachineState>({ ...state, ...next });
  const current = () => Effect.sync(() => machines.get() ?? state);
  const list = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineList>>(current);
  const configure = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineConfigure>>(current);
  const create = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineCreate>>(() => Effect.void);
  const stop = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineStop>>(() => Effect.void);
  const removeExternal = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineDeleteExternal>>(
    () => Effect.void,
  );
  const setPolicy = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineSetPolicy>>(() => Effect.void);
  const environment = await connectTestEnvironment({
    capabilities: { virtualMachines: true },
    ...(scopes === undefined ? {} : { scopes }),
    answers: {
      [WS_METHODS.subscribeVirtualMachines]: () => machines.changes,
      [WS_METHODS.virtualMachineList]: list,
      [WS_METHODS.virtualMachineConfigure]: configure,
      [WS_METHODS.virtualMachineCreate]: create,
      [WS_METHODS.virtualMachineStop]: stop,
      [WS_METHODS.virtualMachineDeleteExternal]: removeExternal,
      [WS_METHODS.virtualMachineSetPolicy]: setPolicy,
    },
  });
  const threadRef = { environmentId: environment.environmentId, threadId };
  return {
    threadRef,
    list,
    configure,
    create,
    stop,
    removeExternal,
    setPolicy,
    publish: (change: Partial<VirtualMachineState>) =>
      act(() => machines.set({ ...(machines.get() ?? state), ...change })),
    section: (
      <AppAtomRegistryProvider>
        <VirtualMachineDeviceSection threadRef={threadRef} />
      </AppAtomRegistryProvider>
    ),
    [Symbol.asyncDispose]: () => environment[Symbol.asyncDispose](),
  };
}

it("blocks an existing VM name before creation even when the form is submitted directly", async () => {
  await using vm = await setup({ machines: [{ name: "native-tile", status: "stopped" }] });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("native-tile");
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeDisabled();
  await act(() => document.querySelector("form")!.requestSubmit());
  expect(vm.create).not.toHaveBeenCalled();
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
  await using vm = await setup({ inventory: [base, ordinary] });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByText("Create from template", { exact: true }).click();
  await page.getByRole("combobox", { name: "Template" }).click();
  await expect.element(page.getByRole("option", { name: ordinary.name })).not.toBeInTheDocument();
  await page.getByRole("option", { name: base.name }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  await page.getByRole("button", { name: "Create VM", exact: true }).click();
  await vi.waitFor(() =>
    expect(vm.create).toHaveBeenCalledWith({
      name: "tile-27-3",
      threadId: threadId,
      cpu: 4,
      memoryGb: 8,
      source: { name: base.name, identity: base.identity, kind: "template" },
    }),
  );
});

it.each(["Reuse VM", "Create clean copy"])(
  "offers the verified guest and waits for the user to choose %s",
  async (choice) => {
    const reusable = {
      name: ordinary.name,
      identity: ordinary.identity,
      reuseIdentity: "c".repeat(64),
    };
    await using vm = await setup({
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
    vm.create.mockReturnValueOnce(
      Effect.fail(
        new VirtualMachineError({ operation: "create", reason: "reuse-available", reusable }),
      ),
    );
    await using screen = await render(vm.section);
    await screen.getByRole("button", { name: "Create VM", exact: true }).click();
    await chooseSource("template", base.name);
    await page.getByRole("textbox", { name: "Virtual machine name" }).fill("isolation");
    await page.getByRole("button", { name: "Create VM", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Reuse VM" })).toBeVisible();
    expect(takeVirtualMachineOpen(vm.threadRef, ordinary.name)).toBeUndefined();
    await vi.waitFor(() => expect(vm.create).toHaveBeenCalledTimes(1));
    await page.getByRole("button", { name: choice }).click();
    if (choice === "Reuse VM") {
      expect(takeVirtualMachineOpen(vm.threadRef, ordinary.name)).toEqual({
        reuseIdentity: reusable.reuseIdentity,
      });
      await vi.waitFor(() => expect(vm.create).toHaveBeenCalledTimes(1));
      return;
    }
    expect(vm.create.mock.lastCall?.[0]).toMatchObject({
      mode: "clean",
      name: "isolation",
      threadId: threadId,
    });
  },
);

it("keeps a chosen base that starts running instead of falling back to a Tahoe download", async () => {
  await using vm = await setup({ inventory: [base] });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await chooseSource("template", base.name);
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  await vm.publish({
    inventory: [{ ...base, power: "running", canCopy: false }],
  });
  await expect.element(page.getByText(/selected source is unavailable/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeDisabled();
  await act(() => document.querySelector("form")!.requestSubmit());
  expect(vm.create).not.toHaveBeenCalled();
  await page.getByText("Fresh macOS install").click();
  await expect.element(page.getByRole("button", { name: "Create VM", exact: true })).toBeEnabled();
});

it("retries a failed clone from its own base after a later Tahoe create", async () => {
  await using vm = await setup({ inventory: [ordinary] });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await chooseSource("clone", ordinary.name);
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tile-27-3");
  await page.getByRole("button", { name: "Clone VM", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("tahoe-later");
  await page.getByRole("button", { name: "Create VM", exact: true }).click();
  await vi.waitFor(() =>
    expect(vm.create).toHaveBeenLastCalledWith({ name: "tahoe-later", cpu: 4, memoryGb: 8 }),
  );
  await vm.publish({
    operations: [{ name: "tile-27-3", status: "failed", error: "Clone failed" }],
  });
  await userEvent.click(screen.getByRole("button", { name: "Retry setup", exact: true }));
  await expect
    .element(page.getByRole("combobox", { name: "Source VM" }))
    .toHaveTextContent(ordinary.name);
});

it("shows one VM while creation finishes, then replaces its progress with Open", async () => {
  await using vm = await setup({
    machines: [{ name: "native-tile-tests", status: "running" }],
    operations: [{ name: "native-tile-tests", status: "creating", error: null }],
  });
  await using screen = await render(vm.section);
  await expect.element(screen.getByText("Preparing desktop and input…")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open native-tile-tests", exact: true }))
    .not.toBeInTheDocument();
  await vm.publish({ operations: [] });
  await expect
    .element(screen.getByRole("button", { name: "Open native-tile-tests", exact: true }))
    .toBeVisible();
});

it("retries creation with the same name when no guest was registered", async () => {
  await using vm = await setup({
    operations: [{ name: "missing-guest", status: "failed", error: "Image download failed" }],
  });
  await using screen = await render(vm.section);
  await userEvent.click(screen.getByRole("button", { name: "Retry setup", exact: true }));
  await expect
    .element(page.getByRole("textbox", { name: "Virtual machine name" }))
    .toHaveValue("missing-guest");
});

it("opens a VM from the list in its own device tab and asks that tab to start it", async () => {
  await using vm = await setup({ machines: [{ name: "stopped-mac", status: "stopped" }] });
  useRightPanelStore.getState().open(vm.threadRef, "device");
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Start stopped-mac", exact: true }).click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, vm.threadRef),
  ).toEqual({ id: "device:@vm:stopped-mac", kind: "device", virtualMachine: "stopped-mac" });
  expect(takeVirtualMachineOpen(vm.threadRef, "stopped-mac")).toEqual({});
});

it("releases only the verified temporary guest in the current thread", async () => {
  await using vm = await setup({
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
    sessions: [{ name: ordinary.name, threadId: threadId }],
  });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: `Actions for ${ordinary.name}` }).click();
  await expect.element(page.getByRole("menuitem", { name: "Keep VM" })).toBeEnabled();
  await page.getByRole("menuitem", { name: "Release for cleanup" }).click();
  await vi.waitFor(() =>
    expect(vm.stop).toHaveBeenCalledWith({
      name: ordinary.name,
      release: { threadId: threadId, identity: ordinary.identity },
    }),
  );
});

it("suspends a running VM from its row, like stopping a simulator", async () => {
  await using vm = await setup({
    machines: [
      { name: "running-mac", status: "running" },
      { name: "stopped-mac", status: "stopped" },
    ],
  });
  await using screen = await render(vm.section);
  await expect
    .element(screen.getByRole("button", { name: "Suspend stopped-mac", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Suspend running-mac", exact: true }).click();
  await vi.waitFor(() => expect(vm.stop).toHaveBeenCalledWith({ name: "running-mac" }));
});

it("turns VM support on from the device list", async () => {
  await using vm = await setup({ enabled: false });
  await using screen = await render(vm.section);
  await screen.getByRole("button", { name: "Turn on", exact: true }).click();
  await vi.waitFor(() => expect(vm.configure).toHaveBeenCalledWith({ enabled: true }));
});

it("discovers saved VM support during setup and retries a failed initial probe", async () => {
  await using vm = await setup({ available: false, unavailableReason: null }, [
    AuthOrchestrationReadScope,
  ]);
  const discovery = pendingAnswer<VirtualMachineState, VirtualMachineError>();
  vm.list.mockReturnValueOnce(discovery.answer);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <VirtualMachineSetup environmentId={vm.threadRef.environmentId} />
    </AppAtomRegistryProvider>,
  );
  await vi.waitFor(() => expect(vm.list).toHaveBeenCalledTimes(1));
  await expect.element(screen.getByText("Checking Lume and Cua…")).toBeVisible();
  await expect.element(screen.getByText("Lume is not available yet.")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("switch", { name: "Use macOS virtual machines" }))
    .toBeDisabled();
  await act(() =>
    discovery.settle(
      Effect.fail(new VirtualMachineError({ operation: "list", reason: "unavailable" })),
    ),
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Virtual machines require an Apple silicon Mac with Lume and Cua installed.",
    );
  vm.list.mockImplementationOnce(() =>
    Effect.promise(async () => {
      await vm.publish({ available: true });
      return state;
    }),
  );
  await screen.getByRole("button", { name: "Retry VM discovery" }).click();
  await expect
    .element(screen.getByText("Lume and Cua are available.", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(vm.list).toHaveBeenCalledTimes(2));
  expect(vm.configure).not.toHaveBeenCalled();
});

it("names the host and original Lume target before sending a permanent deletion", async () => {
  await using vm = await setup({
    hostName: "fixture-mac",
    external: [{ name: ordinary.name, status: "stopped" }],
    inventory: [ordinary],
  });
  await using screen = await render(vm.section);
  await expect.element(screen.getByText(/Origin unknown/)).toBeVisible();
  await screen.getByRole("button", { name: `Actions for ${ordinary.name}` }).click();
  await page.getByRole("menuitem", { name: "Delete from Lume" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect.element(confirmation).toBeVisible();
  expect(confirmation.element().textContent).toContain("fixture-mac");
  expect(confirmation.element().textContent).toContain(ordinary.name);
  expect(vm.removeExternal).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Permanently delete VM" }).click();
  await vi.waitFor(() =>
    expect(vm.removeExternal).toHaveBeenCalledWith({
      name: ordinary.name,
      identity: ordinary.identity,
    }),
  );
});

it("cancels a saved cleanup even when the inventory target is ambiguous", async () => {
  await using vm = await setup({
    hostName: "fixture-mac",
    external: [{ name: ordinary.name, status: "ambiguous" }],
    policies: [
      { name: ordinary.name, identity: ordinary.identity, policy: "temporary", cleanupAfter: 1 },
    ],
  });
  await using screen = await render(vm.section);
  await expect.element(screen.getByText(/Name matches multiple VMs/)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: `Open ${ordinary.name} in CCode` }))
    .toBeDisabled();
  await screen.getByRole("button", { name: "Keep VM" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Keep VM" }).click();
  await vi.waitFor(() =>
    expect(vm.setPolicy).toHaveBeenCalledWith({
      name: ordinary.name,
      identity: ordinary.identity,
      policy: "keep",
    }),
  );
});

it("offers what resolves a leftover or unverified VM, and Start only where it works", async () => {
  const gone = { name: "deleted-mac", identity: "c".repeat(64) };
  const unverified = { name: "moved-mac", identity: "d".repeat(64) };
  const template = { name: "base-mac", identity: "e".repeat(64) };
  const unchecked = { name: "unchecked-mac", identity: "f".repeat(64) };
  await using vm = await setup({
    hostName: "fixture-mac",
    machines: [gone, unverified, template, unchecked].map(({ name }) => ({
      name,
      status: "stopped",
    })),
    inventory: [{ ...ordinary, name: unverified.name }],
    policies: [
      { ...gone, policy: "temporary", cleanupAfter: 1, issue: "gone" },
      { ...unverified, policy: "temporary", cleanupAfter: 1, issue: "unverified" },
      { ...template, policy: "template", issue: "unverified" },
      { ...unchecked, policy: "temporary", cleanupAfter: 1 },
    ],
  });
  await using screen = await render(vm.section);
  await expect.element(screen.getByText("Needs attention")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Remove template designation" }))
    .toBeEnabled();
  for (const { name } of [template, unchecked])
    await expect.element(screen.getByRole("button", { name: `Start ${name}` })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Keep VM" })).toBeEnabled();
  for (const { name } of [gone, unverified]) {
    await expect.element(screen.getByText(name, { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: `Start ${name}` }))
      .not.toBeInTheDocument();
  }
  await screen.getByRole("button", { name: "Remove record" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect.element(confirmation).toBeVisible();
  expect(confirmation.element().textContent).toContain("This deletes no files.");
  await confirmation.getByRole("button", { name: "Remove record" }).click();
  await vi.waitFor(() =>
    expect(vm.setPolicy).toHaveBeenCalledWith({ ...gone, policy: "keep", filesMissing: true }),
  );
});

it("says what to do while Lume refuses Cua, and clears once it is accepted", async () => {
  await using vm = await setup({
    lumeRefused: true,
    machines: [{ name: "native-tile", status: "stopped" }],
  });
  await using screen = await render(vm.section);
  const message = screen.getByText(/^Lume refused Cua's request/);
  await expect.element(message).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start native-tile" })).toBeEnabled();
  vm.create.mockReturnValueOnce(
    Effect.fail(
      new VirtualMachineError({
        operation: "create",
        reason: "command-failed",
        failure: "local-service",
        lumeRefused: true,
      }),
    ),
  );
  await screen.getByRole("button", { name: "Create VM", exact: true }).click();
  await page.getByRole("textbox", { name: "Virtual machine name" }).fill("new-mac");
  await page.getByRole("button", { name: "Create VM", exact: true }).click();
  await vi.waitFor(() => expect(vm.create).toHaveBeenCalled());
  await expect.element(page.getByText(/Ask the user/)).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Cancel" }).click();
  await screen.getByRole("button", { name: "Dismiss virtual machine error" }).click();
  await expect.element(message).toBeVisible();
  await vm.publish({ lumeRefused: false });
  await expect.element(message).not.toBeInTheDocument();
});
