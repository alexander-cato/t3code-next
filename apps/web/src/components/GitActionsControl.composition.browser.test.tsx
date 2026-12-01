import {
  EnvironmentId,
  SourceControlProviderKind,
  ThreadId,
  type VcsStatusResult,
} from "@t3tools/contracts";
import type { RunVcsStackedActionInput } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { GitActionsControl, PublishRepositoryDialog } from "./GitActionsControl";
import { requestThreadCommitPush } from "./gitActionBus";
import { toastManager } from "./ui/toast";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const commit = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      ...commit.status,
      sources: [],
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: SourceControlProviderKind.make("github"),
          label: "GitHub",
          status: "available",
          version: Option.none(),
          installHint: "Install gh",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        },
      ],
    },
  }),
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  commit.status = undefined;
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();
  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );
  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });
    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps edits to a retry selection when branch status arrives after the failure", async () => {
  const status: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: ["include.txt", "later.txt", "also-later.txt"].map((path) => ({
        path,
        insertions: 1,
        deletions: 0,
      })),
      insertions: 3,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  commit.status = status;
  commit.run.mockReset();
  commit.run.mockImplementation(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
    onProgress?.({
      actionId,
      cwd: "/repo",
      action: "commit",
      kind: "action_failed",
      phase: "commit",
      message: "Commit rejected",
      createdBranch: "feature/retry",
    });
    return AsyncResult.failure(Cause.fail(new Error("Commit rejected")));
  });
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  };
  await openCommit();
  await page.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await act(() => {
    page
      .getByRole("button", { name: "Commit on new branch", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();

  await openCommit();
  await page.getByRole("checkbox", { name: "Include also-later.txt" }).click();
  commit.status = { ...status, refName: "feature/retry", isDefaultRef: false };
  await screen.rerender(ui());

  await expect
    .element(page.getByRole("checkbox", { name: "Include later.txt", exact: true }))
    .not.toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Include also-later.txt" }))
    .not.toBeChecked();
});

const shortcutThreadRef = {
  environmentId: EnvironmentId.make("test"),
  threadId: ThreadId.make("shortcut"),
};
const shortcutThreadKey = "test:shortcut";

function changedStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/shortcut",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "changed.txt", insertions: 1, deletions: 0 }],
      insertions: 1,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

function shortcutControl() {
  return (
    <GitActionsControl
      threadRef={shortcutThreadRef}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
      handlesCommitPushShortcut
    />
  );
}

it("runs Commit & push with a generated message when the shortcut asks", async () => {
  commit.status = changedStatus();
  commit.run.mockReset();
  commit.run.mockReturnValue(new Promise(() => {}));
  await using _screen = await render(shortcutControl());

  await act(() => expect(requestThreadCommitPush(shortcutThreadKey)).toBe(true));

  expect(commit.run).toHaveBeenCalledOnce();
  expect(commit.run.mock.calls[0]?.[0]).toMatchObject({ action: "commit_push" });
  expect(commit.run.mock.calls[0]?.[0]).not.toHaveProperty("commitMessage");
});

it("asks before the shortcut commits and pushes on the default ref", async () => {
  commit.status = changedStatus({ refName: "main", isDefaultRef: true });
  commit.run.mockReset();
  commit.run.mockReturnValue(new Promise(() => {}));
  await using _screen = await render(shortcutControl());

  await act(() => requestThreadCommitPush(shortcutThreadKey));

  await expect.element(page.getByText("Commit & push to default ref?")).toBeVisible();
  expect(commit.run).not.toHaveBeenCalled();
  await act(() => {
    page
      .getByRole("button", { name: "Commit & push to main" })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();
  expect(commit.run.mock.calls[0]?.[0]).toMatchObject({ action: "commit_push" });
});

it("takes a shortcut request made before the thread's git controls mounted", async () => {
  commit.status = changedStatus();
  commit.run.mockReset();
  commit.run.mockReturnValue(new Promise(() => {}));
  expect(requestThreadCommitPush(shortcutThreadKey)).toBe(false);

  await using _screen = await render(shortcutControl());

  expect(commit.run).toHaveBeenCalledOnce();
  expect(commit.run.mock.calls[0]?.[0]).toMatchObject({ action: "commit_push" });
});

it("explains instead of committing when the worktree is clean", async () => {
  commit.status = changedStatus({
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
  });
  commit.run.mockReset();
  const addToast = vi.spyOn(toastManager, "add");
  try {
    await using _screen = await render(shortcutControl());

    await act(() => requestThreadCommitPush(shortcutThreadKey));

    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Commit & push",
        description: "Worktree is clean. Make changes before committing.",
      }),
    );
    expect(commit.run).not.toHaveBeenCalled();
  } finally {
    addToast.mockRestore();
  }
});
