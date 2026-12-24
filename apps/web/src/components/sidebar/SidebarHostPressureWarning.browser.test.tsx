import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { createContext, use } from "react";

import "~/index.css";

const FixtureSample = createContext(0);
type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  shell: null as object | null,
  openHandoff: vi.fn(),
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
  useQuietThreadShell: () => state.shell,
}));
vi.mock("../chat/ThreadDetailsMachineLoad", () => ({ ThreadDetailsMachineLoad: () => null }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: () => <a href="/settings/diagnostics">View diagnostics</a>,
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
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
        environment: { label, capabilities: { threadHandoffBlocked: true } },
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

const warning = (
  <SidebarMenu>
    <SidebarHostPressureWarning />
  </SidebarMenu>
);

const idleShell = {
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
};

describe("SidebarHostPressureWarning", () => {
  it("names the strained machine on the icon and in the details", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups is low on memory · codex 5.59 GB" });
    expect(trigger.element().textContent).toBe("");
    await trigger.click();
    await expect
      .element(page.getByRole("heading", { name: "cups is low on memory" }))
      .toBeVisible();
    await expect.element(page.getByRole("group", { name: "Dismiss notice" })).toBeVisible();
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
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is overloaded · Xcode 9 cores" }).click();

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
        <SidebarProvider key={key}>
          <SidebarMenu>
            <SidebarHostPressureWarning />
          </SidebarMenu>
        </SidebarProvider>
      </FixtureSample>
    );
    setup({ [machine]: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(view(0));
    const overload = screen.getByRole("button", { name: /Fixture Mac is overloaded/ });
    await overload.click();
    const untilClear = page.getByRole("button", { name: "Until it clears" });
    await expect.element(untilClear).toBeVisible();
    await expect.element(page.getByRole("link", { name: "View diagnostics" })).toBeVisible();
    await untilClear.click();
    await expect.element(overload).not.toBeInTheDocument();

    setup({ [machine]: { cpu: "severe", severeSince: { cpu: 1_000 } } }, [machine]);
    await screen.rerender(view(1));
    setup({ [machine]: { io: "severe", severeSince: { io: 1_000 } } });
    await screen.rerender(view(2));
    await expect.element(overload).not.toBeInTheDocument();
    await screen.rerender(view(2, "reload"));
    await expect.element(overload).not.toBeInTheDocument();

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
    await expect.element(overload).toHaveAttribute("aria-expanded", "false");
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: /^cups is low on memory/ }).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }, true],
    [
      "a subagent still works after the turn",
      { source: {}, pendingBackgroundTasks: [{ kind: "subagent" }] },
      true,
    ],
    // An older host hides a held follow-up and never sends `handoffBlocked`.
    ["the host does not report what blocks a move", { source: {} }, false],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked, reports) => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, ...blocked };
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: { threadHandoffBlocked: reports } },
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: /^cups is low on memory/ }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Move", exact: true }))
      .not.toBeInTheDocument();
  });
});
