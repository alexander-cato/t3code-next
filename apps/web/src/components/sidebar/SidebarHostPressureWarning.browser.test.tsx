import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@t3tools/contracts";
import { createContext, use } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

const FixtureSample = createContext(0);
type Machine = { readonly environment: { readonly label: string }; hostPressure: HostPressure };
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => {
    use(FixtureSample);
    return state.configs;
  },
  useThreadShell: () => null,
}));
vi.mock("../chat/ThreadDetailsMachineLoad", () => ({ ThreadDetailsMachineLoad: () => null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: () => <a href="/settings/diagnostics">View diagnostics</a>,
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: true,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(screen.container.textContent).toBe("cups is low on memory · codex 5.59 GB");
  });

  it("says what uses the CPU and offers to stop only agents", async () => {
    const usage = { memoryBytes: null, processCount: 1 };
    setup({
      cups: {
        cpu: "severe",
        heaviestProcesses: [
          { ...usage, kind: "app", name: "Xcode", threadId: null, cpuCores: 9 },
          { ...usage, kind: "agent", name: "cargo", threadId: ThreadId.make("a"), cpuCores: 4 },
          { ...usage, kind: "terminal", name: "node", threadId: ThreadId.make("b"), cpuCores: 1 },
        ],
      },
    });
    await using screen = await render(<SidebarHostPressureWarning />);
    const pill = screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!;
    expect(pill.textContent).toBe("cups is overloaded · Xcode 9 cores");

    await act(() => pill.click());
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="popover-popup"]');
      expect([...popup!.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
        "Xcode9 cores",
        "cargo4 coresForce stop",
        "node1 core",
      ]);
      expect(popup?.textContent).toContain("Quit Xcode to free up the most.");
    });
  });

  it("keeps a dismissed overload quiet on reconnect and shows new warnings collapsed", async () => {
    using _dismissals = {
      [Symbol.dispose]: () => localStorage.removeItem("t3code:host-pressure-dismissals"),
    };
    const machine = "Fixture Mac";
    const view = (sample: number, key = "sidebar") => (
      <FixtureSample value={sample}>
        <SidebarHostPressureWarning key={key} />
      </FixtureSample>
    );
    setup({ [machine]: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(view(0));
    const warning = screen.getByRole("button", { name: /Fixture Mac is overloaded/ });
    await warning.click();
    const untilClear = page.getByRole("button", { name: "Until it clears" });
    await expect.element(untilClear).toBeVisible();
    await expect.element(page.getByRole("link", { name: "View diagnostics" })).toBeVisible();
    await untilClear.click();
    await expect.element(warning).not.toBeInTheDocument();

    setup({ [machine]: { cpu: "severe", severeSince: { cpu: 1_000 } } }, [machine]);
    await screen.rerender(view(1));
    setup({ [machine]: { io: "severe", severeSince: { io: 1_000 } } });
    await screen.rerender(view(2));
    await expect.element(warning).not.toBeInTheDocument();
    await screen.rerender(view(2, "reload"));
    await expect.element(warning).not.toBeInTheDocument();

    setup({ [machine]: { io: "severe", disk: "severe", severeSince: { io: 1_000, disk: 6_000 } } });
    await screen.rerender(view(3, "reload"));
    const disk = screen.getByRole("button", { name: /Fixture Mac is almost out of disk space/ });
    await expect.element(disk).toHaveAttribute("aria-expanded", "false");
    await disk.click();
    await expect.element(page.getByRole("link", { name: "View diagnostics" })).toBeVisible();

    setup({ [machine]: {} });
    await screen.rerender(view(4, "reload"));
    setup({ [machine]: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    await screen.rerender(view(5, "reload"));
    await expect.element(warning).toHaveAttribute("aria-expanded", "false");
  });
});
