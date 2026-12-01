import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.send,
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { sendNativeSubagentMessage: {} } }));

import { NativeSubagentReplyForm } from "./NativeSubagentReplyForm";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("native-child");
const queued = {
  id: MessageId.make("sent"),
  text: "Check the flaky test too",
  status: "queued" as const,
  error: null,
  createdAt: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-11-29T00:00:01.000Z"),
};

it("sends to an addressable child, discloses resume, and reports queued, not delivered", async () => {
  state.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(
    <NativeSubagentReplyForm
      environmentId={environmentId}
      threadId={threadId}
      reply={{ canSend: true, latest: queued }}
      canOperate
    />,
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Queued for this subagent. It reads it at its next step.");
  await expect.element(screen.getByText(/Claude resumes the same subagent/)).toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Message the subagent" }).fill("  Also run lint  ");
  await screen.getByRole("button", { name: "Send to subagent" }).click();
  expect(state.send).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({ threadId, text: "Also run lint" }),
  });
  await expect.element(screen.getByRole("textbox")).toHaveValue("");
});

it("shows the server's failure for a finished child without offering a composer", async () => {
  await using screen = await render(
    <NativeSubagentReplyForm
      environmentId={environmentId}
      threadId={threadId}
      reply={{
        canSend: false,
        latest: { ...queued, status: "failed", error: "The subagent finished first." },
      }}
      canOperate
    />,
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Not delivered: The subagent finished first.");
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("keeps the draft and shows the error when the server refuses the send", async () => {
  state.send
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Subagent is not addressable."))));
  await using screen = await render(
    <NativeSubagentReplyForm
      environmentId={environmentId}
      threadId={threadId}
      reply={{ canSend: true, latest: null }}
      canOperate
    />,
  );
  await screen.getByRole("textbox", { name: "Message the subagent" }).fill("Stop after tests");
  await screen.getByRole("textbox", { name: "Message the subagent" }).click();
  await screen.getByRole("button", { name: "Send to subagent" }).click();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Subagent is not addressable.");
  await expect.element(screen.getByRole("textbox")).toHaveValue("Stop after tests");
});

it("explains a connection without permission instead of offering a disabled box", async () => {
  await using screen = await render(
    <NativeSubagentReplyForm
      environmentId={environmentId}
      threadId={threadId}
      reply={{ canSend: true, latest: null }}
      canOperate={false}
    />,
  );
  await expect
    .element(screen.getByText("This connection cannot message subagents."))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});
