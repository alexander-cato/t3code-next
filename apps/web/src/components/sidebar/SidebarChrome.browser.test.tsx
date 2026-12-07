import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarDestinations } from "./SidebarChrome";

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));

it("keeps every destination in the sidebar and selects the open one", async () => {
  await using screen = await render(
    <SidebarProvider>
      <SidebarDestinations onNewThread={() => {}} newThreadDisabled={false} />
      <SidebarChromeFooter />
    </SidebarProvider>,
  );
  const labels = () =>
    screen
      .getByRole("button")
      .elements()
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
  const initialLabels = labels();

  for (const [name, path] of [
    ["Kanban", "/kanban"],
    ["Pull requests", "/pull-requests"],
    ["Issues", "/issues"],
    ["Inbox", "/inbox"],
    ["Scheduled tasks", "/scheduled-tasks"],
  ] as const) {
    const destination = screen.getByRole("button", { name, exact: true });
    await destination.click();
    await expect.element(destination).toHaveAttribute("aria-current", "page");
    expect(screen.router?.state.location.pathname).toBe(path);
    expect(screen.container.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(labels()).toEqual(initialLabels);
  }
});
