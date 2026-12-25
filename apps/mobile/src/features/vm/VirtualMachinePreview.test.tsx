import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { createVirtualMachineDiscovery } from "../../state/virtualMachineDiscovery";
import { useVirtualMachineViewer } from "./useVirtualMachineViewer";

it("opens the VM for its thread, expires the lease on the client clock, and reconnects", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  // A client clock far from the server's must not matter.
  vi.setSystemTime(0);
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  const leases = [
    { viewerPath: "/first/#ticket=a", expiresInMs: 15_000 },
    { viewerPath: "/second/#ticket=b", expiresInMs: 60_000 },
  ];
  const opened: unknown[] = [];
  const open = async (target: unknown) => {
    opened.push(target);
    return AsyncResult.success(leases[opened.length - 1]!);
  };
  const resumeListeners = new Set<() => void>();
  const onResume = (listener: () => void) => {
    resumeListeners.add(listener);
    return () => void resumeListeners.delete(listener);
  };
  const target = {
    environmentId: EnvironmentId.make("vm-env"),
    threadId: ThreadId.make("vm-thread"),
    name: "mac-one",
  };
  function Viewer() {
    const { viewer, error, reconnect } = useVirtualMachineViewer(target, { open, onResume });
    return <button onClick={reconnect}>{error ?? viewer?.viewerPath}</button>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(<Viewer />));
  expect(opened).toEqual([
    { environmentId: "vm-env", input: { name: "mac-one", threadId: "vm-thread" } },
  ]);
  await act(async () => vi.advanceTimersByTimeAsync(14_999));
  expect(container.textContent).toBe("/first/#ticket=a");
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(container.textContent).toBe("The VM view expired. Reconnect to continue.");
  await act(async () => container.querySelector("button")!.click());
  expect(opened).toHaveLength(2);
  expect(container.textContent).toBe("/second/#ticket=b");
  // The clock moves while the timer is paused in the background.
  vi.setSystemTime(Date.now() + 60_000);
  await act(async () => resumeListeners.forEach((listener) => listener()));
  expect(container.textContent).toBe("The VM view expired. Reconnect to continue.");
});

it("discovers cold mobile inventories once per permitted session", () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const first = EnvironmentId.make("first-vm-environment");
  const second = EnvironmentId.make("second-vm-environment");
  const supported = Atom.family((_id: EnvironmentId) => Atom.make(false));
  const permitted = Atom.family((_id: EnvironmentId) => Atom.make(false));
  const generation = Atom.family((_id: EnvironmentId) => Atom.make(0));
  const listed: EnvironmentId[] = [];
  const discover = createVirtualMachineDiscovery({
    supported,
    sessionGeneration: generation,
    list: {
      label: "list",
      permissionAtom: permitted,
      run: (_registry, target) => Effect.sync(() => listed.push(target.environmentId)),
    },
  });
  registry.mount(discover(first));
  registry.mount(discover(first));
  registry.set(generation(first), 1);
  registry.set(permitted(first), true);
  expect(registry.get(discover(first))).toBe(false);
  expect(listed).toEqual([]);
  registry.set(supported(first), true);
  expect(registry.get(discover(first))).toBe(true);
  expect(listed).toEqual([first]);
  registry.set(generation(first), 2);
  expect(listed).toEqual([first, first]);

  registry.set(supported(second), true);
  registry.set(permitted(second), true);
  registry.mount(discover(second));
  expect(listed).toEqual([first, first]);
  registry.set(generation(second), 1);
  expect(listed).toEqual([first, first, second]);
  registry.set(permitted(second), false);
  registry.set(generation(second), 2);
  expect(listed).toEqual([first, first, second]);
  registry.set(permitted(second), true);
  expect(listed).toEqual([first, first, second, second]);
});
