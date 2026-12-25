import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  RouterProvider,
} from "@tanstack/react-router";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { connectTestEnvironment, threadShell } from "../../../test/testEnvironment";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarDestinationRail, useLastThreadsHref } from "./SidebarChrome";

it("keeps every destination in the rail and selects the open one", async () => {
  await using _environment = await connectTestEnvironment({ capabilities: { issues: true } });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SidebarDestinationRail />
        <SidebarChromeFooter />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  const labels = () =>
    screen
      .getByRole("button")
      .elements()
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
  const initialLabels = labels();

  await expect
    .element(screen.getByRole("button", { name: "Threads", exact: true }))
    .toHaveAttribute("aria-current", "page");

  for (const [name, path] of [
    ["Inbox", "/inbox"],
    ["Kanban", "/kanban"],
    ["Pull requests", "/pull-requests"],
    ["Issues", "/issues"],
    ["Scheduled tasks", "/scheduled-tasks"],
    ["Usage", "/usage"],
    ["Settings", "/settings"],
    ["Threads", "/"],
  ] as const) {
    const destination = screen.getByRole("button", { name, exact: true });
    await destination.click();
    await expect.element(destination).toHaveAttribute("aria-current", "page");
    expect(screen.router?.state.location.pathname).toBe(path);
    expect(screen.container.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(labels()).toEqual(initialLabels);
  }
});

it("shows the live attention count badge on Inbox when threads need the user", async () => {
  const projectId = ProjectId.make("app");
  const waiting = (id: string, kind: "command" | "user_input") =>
    threadShell({
      id: ThreadId.make(id),
      projectId,
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`request-${id}`),
        kind,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      },
    });
  await using _environment = await connectTestEnvironment({
    threads: [
      waiting("waiting-1", "command"),
      waiting("waiting-2", "user_input"),
      threadShell({ id: ThreadId.make("idle"), projectId }),
    ],
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SidebarDestinationRail />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("sidebar-rail-inbox-badge")).toHaveTextContent("2");
});

function testThreadRail(path: string) {
  const root = createRootRoute({
    component: function TestSidebar() {
      const lastThreadsHref = useLastThreadsHref();
      return (
        <SidebarProvider>
          <SidebarDestinationRail lastThreadsHref={lastThreadsHref} />
          <Link to="/workflows">Open workflows</Link>
        </SidebarProvider>
      );
    },
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const router = createRouter({
    routeTree: root.addChildren([
      chat.addChildren(
        [
          "$environmentId/$threadId",
          "draft/$draftId",
          "linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          "inbox",
          "workflows",
        ].map((path) => createRoute({ getParentRoute: () => chat, path })),
      ),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    disableGlobalCatchBoundary: true,
  });

  return {
    router,
    ui: (
      <AppAtomRegistryProvider>
        <RouterProvider router={router} />
      </AppAtomRegistryProvider>
    ),
  };
}

it.each(["/remote/thread", "/draft/draft", "/linked/via/remote/agent%3Athread"])(
  "returns to %s after visiting Inbox",
  async (path) => {
    const { router, ui } = testThreadRail(path);

    await using screen = await render(ui, { router: false });
    await screen.getByRole("button", { name: "Inbox", exact: true }).click();
    expect(router.state.location.pathname).toBe("/inbox");
    const threads = screen.getByRole("button", { name: "Threads", exact: true });
    await threads.click();
    expect(router.state.location.pathname).toBe(path);
    await expect.element(threads).toHaveAttribute("aria-current", "page");
  },
);

it("returns to the linked chat after opening Workflows and visiting Inbox", async () => {
  const path = "/linked/via/remote/agent%3Athread";
  const { router, ui } = testThreadRail(path);
  await using screen = await render(ui, { router: false });

  const threads = screen.getByRole("button", { name: "Threads", exact: true });
  await screen.getByRole("link", { name: "Open workflows" }).click();
  expect(router.state.location.pathname).toBe("/workflows");
  await expect.element(threads).toHaveAttribute("aria-current", "page");

  await screen.getByRole("button", { name: "Inbox", exact: true }).click();
  expect(router.state.location.pathname).toBe("/inbox");
  await threads.click();

  expect(router.state.location.pathname).toBe(path);
  await expect.element(threads).toHaveAttribute("aria-current", "page");
});
