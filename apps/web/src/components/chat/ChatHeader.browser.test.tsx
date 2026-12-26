import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { orchestratorEnvironment } from "../../state/orchestrators";
import { ChatHeader } from "./ChatHeader";
import type { ProjectTaskPage } from "@t3tools/contracts/orchestrators";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

vi.mock(import("../../state/orchestrators"), async (original) => ({
  ...(await original()),
  useCanReadProjectTasks: () => true,
}));
vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: () => "live" as const,
}));

import ProjectTasksPanel from "../orchestrator/ProjectTasksPanel";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("keeps project tasks scoped when searching, filtering or paging past the chat cache", async () => {
  const projectId = ProjectId.make("project");
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const threadId = ThreadId.make("release");
  const updatedAt = "2026-01-01T12:00:00.000Z";
  const base = { projectId, threadId, updatedAt, ownerThreadId: threadId };
  const taskPage = (result: ProjectTaskPage) => Atom.make(AsyncResult.success(result));
  const latest = taskPage({
    items: [
      { ...base, title: "Release client", state: "working", userStarted: true },
      {
        ...base,
        threadId: ThreadId.make("next"),
        title: "Update docs",
        state: "queued",
        ownerThreadId: ThreadId.make("lead"),
        queuedLaunch: true,
      },
    ],
    nextCursor: { threadId, updatedAt },
  });
  const older = taskPage({
    items: [
      {
        ...base,
        threadId: ThreadId.make("abandoned"),
        title: "Abandoned release",
        state: "stopped",
      },
    ],
    nextCursor: null,
  });
  const archived = taskPage({
    items: [{ ...base, title: "Release candidate", state: "archived", archived: true }],
    nextCursor: null,
  });
  const other = taskPage({
    items: [{ ...base, title: "Fix notifications", state: "ready" }],
    nextCursor: null,
  });
  const empty = taskPage({ items: [], nextCursor: null });
  using _query = vi
    .spyOn(orchestratorEnvironment, "projectTasks")
    .mockImplementation(({ environmentId, input }) => {
      if (input.projectId !== projectId) return empty;
      if (environmentId === remote)
        return input.query || input.state || input.cursor ? empty : other;
      if (input.cursor)
        return input.cursor.threadId === threadId && !input.state && !input.query ? older : empty;
      if (input.query === "candidate")
        return input.state === undefined || input.state === "archived" ? archived : empty;
      return input.state || input.query ? empty : latest;
    });
  await using screen = await render(
    <ProjectTasksPanel projectRef={{ environmentId: local, projectId }} />,
  );
  await expect.element(screen.getByText("Working")).toBeVisible();
  const waiting = screen.getByRole("region", { name: "Waiting" });
  await waiting.getByRole("button", { name: /Waiting/ }).click();
  await waiting.getByRole("button", { name: /Update docs/ }).click();
  await expect
    .element(waiting.getByRole("link", { name: "Open chat" }))
    .toHaveAttribute("href", "/local/lead");
  const finished = screen.getByRole("region", { name: "Finished" });
  await finished.getByRole("button", { name: /Finished/ }).click();
  await finished.getByRole("button", { name: "Next page" }).click();
  await expect.element(finished.getByText("Stopped")).toBeVisible();
  await finished.getByRole("button", { name: "Previous page" }).click();
  await expect.element(finished.getByText("Stopped")).not.toBeInTheDocument();
  await finished.getByRole("button", { name: "Next page" }).click();
  await screen.getByRole("button", { name: "Search tasks" }).click();
  await screen.getByRole("searchbox", { name: "Search tasks" }).fill("candidate");
  await finished.getByRole("button", { name: /^(?!Unarchive).*Release candidate/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "Unarchive Release candidate" }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Task status" }).click();
  await page.getByRole("menuitemradio", { name: "Working" }).click();
  await expect.element(screen.getByText("No results found.")).toBeVisible();
  await screen.rerender(<ProjectTasksPanel projectRef={{ environmentId: remote, projectId }} />);
  await waiting.getByRole("button", { name: /Waiting/ }).click();
  await waiting.getByRole("button", { name: /Fix notifications/ }).click();
  await expect
    .element(waiting.getByRole("link", { name: "Open chat" }))
    .toHaveAttribute("href", "/remote/release");
  await expect
    .element(screen.getByRole("searchbox", { name: "Search tasks" }))
    .not.toBeInTheDocument();
});

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});
