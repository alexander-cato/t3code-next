import "~/index.css";

import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { ANCHORED_COPY_TOAST_TIMEOUT_MS } from "../ui/anchoredCopyToast";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  canOperate: true,
  approvalsAtom: null as unknown,
  statusAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => state.canOperate,
  useEnvironmentScopes: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/questionInbox", () => ({
  questionInbox: { beginAccessDecision: () => true },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { statusAtom: () => state.statusAtom },
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ApprovalCard, ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.canOperate = true;
  state.statusAtom = Atom.make("live");
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

function setupHandoff() {
  const message = "Compare the routes.\n".repeat(30) + "[Leave unpublished](https://example.org)";
  const thread = setup();
  const requestId = RuntimeRequestId.make("handoff");
  state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Plan trails",
      approval: {
        requestId,
        requestKind: "mcp-elicitation",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
        accessRequest: {
          action: "thread-send",
          scopes: [],
          values: [
            { field: "thread", name: "Trail guide", value: "demo:chat:trail" },
            { field: "runtimeMode", value: "full-access" },
            { field: "message", value: message },
            { field: "tool", value: "t3_thread_send" },
          ],
        },
      },
    },
  ]);
  return { thread, requestId, message };
}

it.each([
  {
    field: "message",
    control: "\r",
    literal: "\\u{000d}",
    code: "U+000D",
    label: "Message from the agent",
  },
  {
    field: "script",
    control: "\u200b",
    literal: "\\u{200b}",
    code: "U+200B",
    label: "Script command",
  },
])(
  "marks the hidden character in place and copies the original $field",
  async ({ field, control, literal, code, label }) => {
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const thread = setup();
    const prefix = field === "message" ? "North" : "echo North";
    const value = prefix + literal + "A" + literal + "B";
    const marker = "⟦Hidden character " + code + "⟧";
    for (const [originalValue, displayed] of [
      [prefix + control + "A" + literal + "B", prefix + marker + "A" + literal + "B"],
      [prefix + literal + "A" + control + "B", prefix + literal + "A" + marker + "B"],
    ] as const) {
      const entry: ChildThreadApproval = {
        thread,
        title: "Trail guide",
        approval: {
          requestId: RuntimeRequestId.make("mixed"),
          requestKind: "mcp-elicitation",
          createdAt: "2026-11-01T00:00:00.000Z",
          responseCapability: "live",
          accessRequest: {
            action: field === "message" ? "thread-send" : "project-update",
            scopes: [],
            values: [{ field, value, originalValue }],
          },
        },
      };
      await using screen = await render(<ApprovalCard entry={entry} />);
      const card = screen.getByRole("group", { name: "One-time permission" });
      await expect.element(card.getByText(displayed, { exact: true })).toBeVisible();
      await card.getByRole("button", { name: "Copy " + label }).click();
      await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith(originalValue));
      expect(state.respond).not.toHaveBeenCalled();
    }
  },
);

it.each(["cached", "synchronizing", "read-only"])(
  "keeps a %s permission readable without offering an active response",
  async (mode) => {
    const { thread } = setupHandoff();
    state.canOperate = mode !== "read-only";
    state.statusAtom = Atom.make(state.canOperate ? mode : "live");
    await using screen = await render(
      <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
    );
    await screen.getByRole("button", { name: "Review full message" }).click();
    const dialog = page.getByRole("dialog", { name: "Send a message?" });
    await expect
      .element(dialog.getByRole("button", { name: "Copy Message from the agent" }))
      .toBeEnabled();
    if (state.canOperate) {
      await expect
        .element(dialog.getByText("Wait for this chat to finish syncing before responding."))
        .toBeVisible();
      await expect.element(dialog.getByRole("button", { name: "Allow once" })).toBeDisabled();
      await expect.element(dialog.getByRole("button", { name: "Decline" })).toBeDisabled();
    } else {
      await expect
        .element(dialog.getByText("This connection cannot respond to approvals."))
        .toBeVisible();
      await expect
        .element(dialog.getByRole("button", { name: "Allow once" }))
        .not.toBeInTheDocument();
      await expect.element(dialog.getByRole("button", { name: "Decline" })).not.toBeInTheDocument();
    }
    await userEvent.keyboard("{Escape}");
    expect(state.respond).not.toHaveBeenCalled();
  },
);

it("clears Copied on retry and shows feedback only for the latest write", async () => {
  const { thread, message } = setupHandoff();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Review full message" }).click();
  const label = "Copy Message from the agent";
  const button = page.getByRole("button", { name: label }).element() as HTMLButtonElement;
  using _timers = fakeTimers();
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  using _fallback = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const click = () => act(() => button.click());

  await click();
  expect(write).toHaveBeenCalledExactlyOnceWith(message);
  expect(button.getAttribute("aria-label")).toBe("Copied");
  const half = ANCHORED_COPY_TOAST_TIMEOUT_MS / 2;
  await act(() => vi.advanceTimersByTime(half));
  const retry = Promise.withResolvers<void>();
  write.mockReturnValueOnce(retry.promise);
  await click();
  expect(button.getAttribute("aria-label")).toBe(label);
  await act(() => retry.reject(new Error("Denied")));
  expect(errors).toHaveBeenCalledOnce();
  expect(button.getAttribute("aria-label")).toBe(label);

  const earlier = Promise.withResolvers<void>();
  write.mockReturnValueOnce(earlier.promise).mockRejectedValueOnce(new Error("Denied"));
  await click();
  await click();
  expect(errors).toHaveBeenCalledTimes(2);
  await act(() => earlier.resolve());
  expect(button.getAttribute("aria-label")).toBe(label);

  const stale = Promise.withResolvers<void>();
  write.mockReturnValueOnce(stale.promise);
  await click();
  await click();
  await act(() => stale.reject(new Error("Superseded")));
  await act(() => vi.advanceTimersByTime(half));
  expect(button.getAttribute("aria-label")).toBe("Copied");
  await act(() => vi.advanceTimersByTime(half));
  expect(button.getAttribute("aria-label")).toBe(label);
  expect(errors).toHaveBeenCalledTimes(2);
  expect(state.respond).not.toHaveBeenCalled();
});

it("reviews a complete one-time message without answering on open, dismissal or repeated input", async () => {
  const { thread, requestId, message } = setupHandoff();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  const review = screen.getByRole("button", { name: "Review full message" });
  await expect.element(screen.getByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  await review.dblClick();
  const dialog = page.getByRole("dialog", { name: "Send a message?" });
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().textContent).toContain("To chat Trail guide");
  expect(dialog.element().textContent).toContain(message);
  await expect.element(dialog.getByRole("link")).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}{Escape}");
  await expect.element(review).toHaveFocus();
  expect(state.respond).not.toHaveBeenCalled();

  const held = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    repeat: true,
  });
  review.element().dispatchEvent(held);
  expect(held.defaultPrevented).toBe(true);
  await userEvent.keyboard("{Enter}");
  await dialog.getByText("Request details").click();
  await expect.element(dialog.getByRole("button", { name: "Copy Chat ID" })).toBeVisible();
  await expect.element(dialog.getByText("demo:chat:trail")).toBeVisible();
  const allow = dialog.getByRole("button", { name: "Allow once" });
  await expect.element(allow).toBeEnabled();
  const viewport = dialog.element().closest('[data-slot="dialog-viewport"]')!;
  await userEvent.click(viewport, { position: { x: 4, y: 4 } });
  await expect.element(review).toHaveFocus();
  expect(state.respond).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await expect.element(allow).toBeEnabled();
  const repeat = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    repeat: true,
  });
  allow.element().dispatchEvent(repeat);
  expect(repeat.defaultPrevented).toBe(true);
  expect(state.respond).not.toHaveBeenCalled();
  await allow.dblClick();
  expect(state.respond).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.threadId, requestId, decision: "accept" },
  });
});
