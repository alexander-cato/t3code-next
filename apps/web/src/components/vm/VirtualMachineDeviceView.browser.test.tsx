import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  VirtualMachineError,
  type VirtualMachineState,
  type VirtualMachineViewer,
} from "@t3tools/contracts/virtualMachine";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { type ReactNode, StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import {
  connectTestEnvironment,
  liveValue,
  pendingAnswer,
  type RpcAnswer,
} from "../../../test/testEnvironment";
import { toastManager } from "~/components/ui/toast";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { reopenClosedView } from "~/reopenClosedView";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { VirtualMachineDeviceView } from "./VirtualMachineDeviceView";
import { requestVirtualMachineOpen } from "./virtualMachinePanelSession";
import { VirtualMachineTabs } from "./VirtualMachineTabs";

const threadId = ThreadId.make("vm-view-thread");
const state: VirtualMachineState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  machines: [],
  sessions: [],
  operations: [],
};
const failure = new VirtualMachineError({ operation: "open", reason: "command-failed" });

/** Connects a host with `next` as its VMs, or with none reported yet when null. */
async function setup(
  next: Partial<VirtualMachineState> | null = {},
  scopes?: ReadonlyArray<AuthEnvironmentScope>,
) {
  useRightPanelStore.setState({ byThreadKey: {} });
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  const machines = liveValue<VirtualMachineState>(next === null ? null : { ...state, ...next });
  const list = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineList>>(() => Effect.succeed(state));
  const open = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineOpen>>(() => Effect.never);
  const close = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineClose>>(() => Effect.void);
  const stop = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineStop>>(() => Effect.void);
  const dismiss = vi.fn<RpcAnswer<typeof WS_METHODS.virtualMachineDismiss>>(() => Effect.void);
  const environment = await connectTestEnvironment({
    capabilities: { virtualMachines: true },
    ...(scopes === undefined ? {} : { scopes }),
    answers: {
      [WS_METHODS.subscribeVirtualMachines]: () => machines.changes,
      [WS_METHODS.virtualMachineList]: list,
      [WS_METHODS.virtualMachineOpen]: open,
      [WS_METHODS.virtualMachineClose]: close,
      [WS_METHODS.virtualMachineStop]: stop,
      [WS_METHODS.virtualMachineDismiss]: dismiss,
    },
  });
  return {
    threadRef: { environmentId: environment.environmentId, threadId },
    list,
    open,
    close,
    stop,
    dismiss,
    publish: (change: Partial<VirtualMachineState>) =>
      act(() => machines.set({ ...(machines.get() ?? state), ...change })),
    [Symbol.asyncDispose]: () => environment[Symbol.asyncDispose](),
  };
}

const viewer = (viewerPath: string, name = "selected-mac"): VirtualMachineViewer => ({
  name,
  viewerPath,
  // Ten minutes is the shortest lease with the full five-minute renewal margin.
  expiresInMs: 600_000,
});
const opens = (viewerPath: string, name?: string) => Effect.succeed(viewer(viewerPath, name));

function pendingReply<A>() {
  const { answer, settle } = pendingAnswer<A, VirtualMachineError>();
  return {
    answer,
    succeed: (value: A) => act(() => settle(Effect.succeed(value))),
    fail: () => act(() => settle(Effect.fail(failure))),
  };
}

const connected = (ui: ReactNode) => <AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>;

/** Renders the thread's active tab the way the right panel does. */
function ActiveTab({
  threadRef,
  visible = true,
}: {
  threadRef: ScopedThreadRef;
  visible?: boolean;
}) {
  const surface = useRightPanelStore((store) =>
    selectActiveRightPanelSurface(store.byThreadKey, threadRef),
  );
  if (surface?.kind !== "device") return <div>no device tab</div>;
  if (surface.virtualMachine === undefined) return <div>device list</div>;
  return (
    <VirtualMachineDeviceView
      key={`${scopedThreadKey(threadRef)}:${surface.id}`}
      threadRef={threadRef}
      placement={{ kind: "tab", surfaceId: surface.id }}
      name={surface.virtualMachine}
      visible={visible}
    />
  );
}

const iframe = (screen: { container: HTMLElement }) => screen.container.querySelector("iframe");

it("closes the tab before server cleanup settles and reports cleanup failure", async () => {
  await using vm = await setup({ machines: [{ name: "selected-mac", status: "running" }] });
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/viewer"));
  const cleanup = pendingReply<void>();
  vm.close.mockReturnValue(cleanup.answer);
  requestVirtualMachineOpen(threadRef, "selected-mac");
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  using notify = vi.spyOn(toastManager, "add").mockReturnValue("vm-cleanup-error");
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await screen.getByRole("button", { name: "More VM actions", exact: true }).click();
  await screen.getByRole("menuitem", { name: "Close VM view" }).click();
  await expect.element(screen.getByText("no device tab")).toBeVisible();
  await cleanup.fail();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
});

it("waits for a cold query before consuming the requested VM open", async () => {
  await using vm = await setup(null);
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/cold-viewer"));
  requestVirtualMachineOpen(threadRef, "selected-mac", "b".repeat(64));
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("device list", { exact: true })).not.toBeInTheDocument();
  expect(vm.open).not.toHaveBeenCalled();
  await vm.publish({ machines: [{ name: "selected-mac", status: "stopped" }] });
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  expect(vm.open.mock.lastCall?.[0].reuseIdentity).toBe("b".repeat(64));
});

it("retires a started viewer after a later stopped inventory without a close marker", async () => {
  await using vm = await setup({ machines: [{ name: "selected-mac", status: "stopped" }] });
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/started-viewer"));
  requestVirtualMachineOpen(threadRef, "selected-mac");
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vm.publish({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  await vm.publish({ machines: [{ name: "selected-mac", status: "stopped" }] });
  await expect.element(screen.getByText("device list", { exact: true })).toBeVisible();
  expect(iframe(screen)).toBeNull();
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
});

it("returns to the device list instead of waiting when this connection cannot operate VMs", async () => {
  await using vm = await setup(
    {
      machines: [{ name: "selected-mac", status: "running" }],
      sessions: [{ name: "selected-mac", threadId }],
    },
    [AuthOrchestrationReadScope],
  );
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("device list")).toBeVisible();
  expect(vm.open).not.toHaveBeenCalled();
});

it("restores the desktop after a tab remount", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  const opened = pendingReply<VirtualMachineViewer>();
  vm.open.mockReturnValue(opened.answer);
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("Connecting to desktop…", { exact: true })).toBeVisible();
  await opened.succeed(viewer("/viewer"));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await screen.rerender(<div>Other panel tab</div>);
  vm.open.mockReturnValue(opens("/renewed-viewer"));
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)?.getAttribute("src")).toContain("/renewed-viewer"));
});

it("restores the desktop through StrictMode effect replay without opening it twice", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  const opened = pendingReply<VirtualMachineViewer>();
  vm.open.mockReturnValue(opened.answer);
  await using screen = await render(
    <StrictMode>{connected(<ActiveTab threadRef={threadRef} />)}</StrictMode>,
    // StrictMode must wrap the root to replay initial effects as the app does.
    { router: false },
  );
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  await opened.succeed(viewer("/strict-viewer"));
  await vi.waitFor(() => expect(iframe(screen)?.getAttribute("src")).toContain("/strict-viewer"));
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
});

it("keeps the VM tab after a StrictMode restore failure and lets the user reconnect", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  vm.open.mockReturnValue(Effect.fail(failure));
  await using screen = await render(
    <StrictMode>{connected(<ActiveTab threadRef={threadRef} />)}</StrictMode>,
    // StrictMode must wrap the root to replay initial effects as the app does.
    { router: false },
  );
  await expect
    .element(screen.getByRole("button", { name: "Retry connection", exact: true }))
    .toBeVisible();
  vm.open.mockReturnValue(opens("/reconnected-viewer"));
  await userEvent.click(screen.getByRole("button", { name: "Retry connection", exact: true }));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it.each([
  ["stopped", "Starting macOS and preparing desktop input…"],
  ["running", "Connecting to desktop…"],
])(
  "opens a %s guest left by a failed creation, then clears the failure",
  async (status, message) => {
    await using vm = await setup({
      machines: [{ name: "registered-guest", status }],
      operations: [{ name: "registered-guest", status: "failed", error: "macOS VM limit reached" }],
    });
    const { threadRef } = vm;
    const opened = pendingReply<VirtualMachineViewer>();
    vm.open.mockReturnValue(opened.answer);
    requestVirtualMachineOpen(threadRef, "registered-guest");
    useRightPanelStore.getState().openVirtualMachine(threadRef, "registered-guest");
    await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
    await expect.element(screen.getByText(message, { exact: true })).toBeVisible();
    expect(vm.dismiss).not.toHaveBeenCalled();
    await opened.succeed(viewer("/viewer", "registered-guest"));
    await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
    await vi.waitFor(() => expect(vm.dismiss).toHaveBeenCalledWith({ name: "registered-guest" }));
  },
);

it("renews a lease before it expires, on the client clock, and keeps renewing while hidden", async () => {
  await using vm = await setup({ sessions: [{ name: "selected-mac", threadId }] });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  const opened = pendingReply<VirtualMachineViewer>();
  vm.open.mockReturnValue(opened.answer);
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  using _timers = fakeTimers();
  // A client clock far behind the server's must not matter.
  vi.setSystemTime(0);
  await opened.succeed(viewer("/viewer"));
  expect(iframe(screen)?.getAttribute("src")).toContain("/viewer");
  vm.open.mockReturnValue(opens("/renewed"));
  await act(() => vi.advanceTimersByTimeAsync(299_999));
  expect(vm.open).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(vm.open).toHaveBeenCalledTimes(2);
  expect(vm.open.mock.calls.map(([request]) => request.renew)).toEqual([true, true]);
  expect(iframe(screen)?.getAttribute("src")).toContain("/renewed");
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} visible={false} />));
  expect(iframe(screen)?.getAttribute("src")).toContain("/renewed");
  vm.open.mockReturnValue(opens("/renewed-hidden"));
  await act(() => vi.advanceTimersByTimeAsync(300_000));
  expect(vm.open).toHaveBeenCalledTimes(3);
  expect(iframe(screen)?.getAttribute("src")).toContain("/renewed-hidden");
});

/** Renders the thread's VM tabs the way the right panel does. */
function PanelTabs({ threadRef }: { threadRef: ScopedThreadRef }) {
  const surfaces = useRightPanelStore(
    (store) => selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces,
  );
  const activeSurfaceId = useRightPanelStore(
    (store) => selectThreadRightPanelState(store.byThreadKey, threadRef).activeSurfaceId,
  );
  return (
    <VirtualMachineTabs
      threadRef={threadRef}
      surfaces={surfaces}
      activeSurfaceId={activeSurfaceId}
      visible
    />
  );
}

it("keeps each VM tab's desktop connected across tab switches and tab moves", async () => {
  await using vm = await setup({
    machines: [
      { name: "selected-mac", status: "running" },
      { name: "other-mac", status: "running" },
    ],
  });
  const { threadRef } = vm;
  vm.open.mockImplementation(({ name }) => opens(`/viewer-${name}`, name));
  const panels = useRightPanelStore.getState();
  panels.openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<PanelTabs threadRef={threadRef} />));
  const desktop = (name: string) =>
    screen.container.querySelector<HTMLIFrameElement>(`iframe[src*="/viewer-${name}"]`);
  await vi.waitFor(() => expect(desktop("selected-mac")).not.toBeNull());
  const selectedId = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  )!.id;
  // A moved or remounted iframe gets a new window and reconnects its stream.
  const selectedWindow = desktop("selected-mac")!.contentWindow;

  panels.openVirtualMachine(threadRef, "other-mac");
  await vi.waitFor(() => expect(desktop("other-mac")).not.toBeNull());
  const otherWindow = desktop("other-mac")!.contentWindow;
  expect(desktop("selected-mac")!.checkVisibility()).toBe(false);

  panels.moveSurface(threadRef, selectedId, 1);
  panels.activateSurface(threadRef, selectedId);
  await vi.waitFor(() => expect(desktop("selected-mac")!.checkVisibility()).toBe(true));
  expect(desktop("other-mac")!.checkVisibility()).toBe(false);
  expect(desktop("selected-mac")!.contentWindow).toBe(selectedWindow);
  expect(desktop("other-mac")!.contentWindow).toBe(otherWindow);
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(2));
});

it("does not reopen automatically after a requested open fails and publishes its session", async () => {
  await using vm = await setup({ machines: [{ name: "selected-mac", status: "running" }] });
  const { threadRef } = vm;
  const opened = pendingReply<VirtualMachineViewer>();
  vm.open.mockReturnValueOnce(opened.answer);
  vm.open.mockReturnValue(Effect.fail(failure));
  requestVirtualMachineOpen(threadRef, "selected-mac");
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vm.publish({
    sessions: [{ name: "selected-mac", threadId }],
  });
  await opened.fail();
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  await screen.getByRole("button", { name: "Suspend selected-mac", exact: true }).click();
  await vi.waitFor(() => expect(vm.stop).toHaveBeenCalledWith({ name: "selected-mac" }));
  await expect.element(screen.getByText("device list")).toBeVisible();
});

it("keeps a failed viewer reconnect in the same bounded recovery attempt", async () => {
  await using vm = await setup({ sessions: [{ name: "selected-mac", threadId }] });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  vm.open.mockReturnValueOnce(opens("/viewer")).mockReturnValue(Effect.fail(failure));
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  const frame = iframe(screen);
  await screen.getByRole("button", { name: "More VM actions", exact: true }).click();
  const reconnect = screen.getByRole("menuitem", { name: "Reconnect VM viewer" });
  await expect.element(reconnect).toBeVisible();
  using _timers = fakeTimers();
  await reconnect.click();
  for (let retry = 0; retry < 3; retry++) {
    await act(() => vi.advanceTimersByTimeAsync(2_000));
  }
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(5));
  expect(iframe(screen)).toBe(frame);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(5));
  await expect
    .element(screen.getByRole("button", { name: "Retry connection", exact: true }))
    .toBeVisible();
});

it("discards an open reply that arrives after switching environments", async () => {
  const machines = [{ name: "selected-mac", status: "running" }];
  await using vm = await setup({ machines });
  await using other = await setup({ machines });
  const { threadRef } = vm;
  const otherRef = other.threadRef;
  const opened = pendingReply<VirtualMachineViewer>();
  vm.open.mockReturnValueOnce(opened.answer);
  requestVirtualMachineOpen(threadRef, "selected-mac");
  for (const ref of [threadRef, otherRef])
    useRightPanelStore.getState().openVirtualMachine(ref, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  await screen.rerender(connected(<ActiveTab threadRef={otherRef} />));
  await opened.succeed(viewer("/wrong-environment"));
  expect(iframe(screen)).toBeNull();
});

it("restores a running VM after server sessions are lost on restart", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  vm.open.mockReturnValue(opens("/viewer"));
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await screen.rerender(<div>Other tab</div>);
  await vm.publish({ machines: [], sessions: [] });
  const discovered = { ...state, machines: [{ name: "selected-mac", status: "running" }] };
  const discovery = pendingReply<VirtualMachineState>();
  vm.list.mockReturnValue(discovery.answer);
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("device list", { exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  await discovery.succeed(discovered);
  await expect.element(screen.getByText("device list", { exact: true })).not.toBeInTheDocument();
  await vm.publish(discovered);
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(2));
  await screen.rerender(<div>Other tab</div>);
  await vm.publish({ machines: [], sessions: [] });
  vm.list.mockReturnValue(Effect.succeed(state));
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("device list", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(2));
});

it.each([false, true])(
  "does not restart a suspended VM with a retained session: %s",
  async (retainedSession) => {
    await using vm = await setup({
      machines: [{ name: "selected-mac", status: "stopped" }],
      sessions: retainedSession ? [{ name: "selected-mac", threadId }] : [],
    });
    const { threadRef } = vm;
    useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
    await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
    await expect.element(screen.getByText("device list")).toBeVisible();
    expect(vm.open).not.toHaveBeenCalled();
  },
);

it("keeps an externally closed session closed across remounts and permits an explicit reopen", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  vm.open.mockReturnValue(opens("/viewer"));
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vm.publish({
    sessions: [],
    closedSessions: [{ name: "selected-mac", threadId, id: "close-1" }],
  });
  await expect.element(screen.getByText("device list")).toBeVisible();
  // A later remount of the same VM's tab, as after a reload, stays closed.
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} />));
  await expect.element(screen.getByText("device list")).toBeVisible();
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(1));
  requestVirtualMachineOpen(threadRef, "selected-mac");
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await screen.rerender(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledTimes(2));
  await vm.publish({
    closedSessions: [{ name: "selected-mac", threadId, id: "close-2" }],
  });
  await expect.element(screen.getByText("device list")).toBeVisible();
});

it("reopens the VM when its closed tab is restored", async () => {
  await using vm = await setup({
    machines: [{ name: "mac-one", status: "running" }],
    closedSessions: [{ name: "mac-one", threadId, id: "tab-close" }],
  });
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/viewer", "mac-one"));
  await reopenClosedView(
    {
      kind: "panel-tab",
      threadRef,
      surface: { id: "device:@vm:mac-one", kind: "device", virtualMachine: "mac-one" },
    },
    {
      workspaceAvailable: true,
      openPreview: () => {
        throw new Error("A VM tab must not open a browser");
      },
    },
  );
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vi.waitFor(() => expect(vm.open).toHaveBeenCalledWith({ name: "mac-one", threadId }));
});

it("returns the environment's VM tabs to the device list when VM support is turned off", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  const otherThread = { ...threadRef, threadId: ThreadId.make("disable-other") };
  for (const ref of [threadRef, otherThread])
    useRightPanelStore.getState().openVirtualMachine(ref, "selected-mac");
  vm.open.mockReturnValue(opens("/viewer"));
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vm.publish({ enabled: false });
  await expect.element(screen.getByText("device list")).toBeVisible();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, otherThread),
  ).toEqual({ id: "device", kind: "device" });
});

it("suspends the VM from the rail without opening a menu", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/viewer"));
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await screen.getByRole("button", { name: "Suspend VM", exact: true }).click();
  await vi.waitFor(() => expect(vm.stop).toHaveBeenCalledWith({ name: "selected-mac" }));
});

it("floats the VM over chat, keeping control, and closes it there when the session ends", async () => {
  await using vm = await setup({
    machines: [{ name: "selected-mac", status: "running" }],
    sessions: [{ name: "selected-mac", threadId }],
  });
  const { threadRef } = vm;
  vm.open.mockReturnValue(opens("/viewer"));
  useRightPanelStore.getState().openVirtualMachine(threadRef, "selected-mac");
  await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await screen.getByRole("button", { name: "More VM actions", exact: true }).click();
  await screen.getByRole("menuitem", { name: "Float VM over chat" }).click();
  expect(
    usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.source,
  ).toEqual({ kind: "vm", name: "selected-mac" });
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.isOpen).toBe(false);

  await screen.rerender(
    connected(
      <VirtualMachineDeviceView
        threadRef={threadRef}
        placement={{ kind: "floating" }}
        name="selected-mac"
        visible
      />,
    ),
  );
  await vi.waitFor(() => expect(iframe(screen)).not.toBeNull());
  await vm.publish({
    sessions: [],
    closedSessions: [{ name: "selected-mac", threadId, id: "agent-close" }],
  });
  expect(
    usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(threadRef)],
  ).toBeUndefined();
  expect(vm.close).not.toHaveBeenCalled();
});

it.each(["suspension", "closing the view"])(
  "discards a pending viewer after %s",
  async (reason) => {
    await using vm = await setup({ machines: [{ name: "mac-one", status: "running" }] });
    const { threadRef } = vm;
    const opened = pendingReply<VirtualMachineViewer>();
    vm.open.mockReturnValue(opened.answer);
    requestVirtualMachineOpen(threadRef, "mac-one");
    useRightPanelStore.getState().openVirtualMachine(threadRef, "mac-one");
    await using screen = await render(connected(<ActiveTab threadRef={threadRef} />));
    if (reason === "suspension")
      await act(() =>
        useRightPanelStore.getState().releaseVirtualMachineTabs(threadRef.environmentId, "mac-one"),
      );
    else await screen.getByRole("button", { name: "Close view", exact: true }).click();
    const expected = reason === "suspension" ? "device list" : "no device tab";
    await expect.element(screen.getByText(expected)).toBeVisible();
    await opened.succeed(viewer("/stale", "mac-one"));
    expect(iframe(screen)).toBeNull();
    await expect.element(screen.getByText(expected)).toBeVisible();
  },
);
