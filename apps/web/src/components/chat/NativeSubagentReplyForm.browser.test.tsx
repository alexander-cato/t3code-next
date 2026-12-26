import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { connectTestEnvironment, type RpcAnswer } from "../../../test/testEnvironment";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { NativeSubagentReplyForm } from "./NativeSubagentReplyForm";

const threadId = ThreadId.make("native-child");
const queued = {
  id: MessageId.make("sent"),
  text: "Check the flaky test too",
  status: "queued" as const,
  error: null,
  createdAt: DateTime.makeUnsafe("2026-11-29T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-11-29T00:00:01.000Z"),
};

async function setup() {
  const dispatch = vi.fn<RpcAnswer<typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand>>(() =>
    Effect.succeed({ sequence: 1 }),
  );
  const environment = await connectTestEnvironment({
    answers: { [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: dispatch },
  });
  return {
    dispatch,
    form: (props: Pick<ComponentProps<typeof NativeSubagentReplyForm>, "reply" | "canOperate">) => (
      <AppAtomRegistryProvider>
        <NativeSubagentReplyForm
          environmentId={environment.environmentId}
          threadId={threadId}
          {...props}
        />
      </AppAtomRegistryProvider>
    ),
    [Symbol.asyncDispose]: () => environment[Symbol.asyncDispose](),
  };
}

it("sends to an addressable child, discloses resume, and reports queued, not delivered", async () => {
  await using server = await setup();
  await using screen = await render(
    server.form({ reply: { canSend: true, latest: queued }, canOperate: true }),
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Queued for this subagent. It reads it at its next step.");
  await expect.element(screen.getByText(/Claude resumes the same subagent/)).toBeInTheDocument();
  await screen.getByRole("textbox", { name: "Message the subagent" }).fill("  Also run lint  ");
  await screen.getByRole("button", { name: "Send to subagent" }).click();
  await vi.waitFor(() =>
    expect(server.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "thread.native-subagent-message.send",
        threadId,
        text: "Also run lint",
      }),
    ),
  );
  await expect.element(screen.getByRole("textbox")).toHaveValue("");
});

it("shows the server's failure for a finished child without offering a composer", async () => {
  await using server = await setup();
  await using screen = await render(
    server.form({
      reply: {
        canSend: false,
        latest: { ...queued, status: "failed", error: "The subagent finished first." },
      },
      canOperate: true,
    }),
  );
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Not delivered: The subagent finished first.");
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("keeps the draft and shows the error when the server refuses the send", async () => {
  await using server = await setup();
  server.dispatch.mockImplementation((command) =>
    Effect.fail(
      new OrchestrationV2DispatchCommandError({
        commandId: command.commandId,
        commandType: command.type,
        message: "Subagent is not addressable.",
      }),
    ),
  );
  await using screen = await render(
    server.form({ reply: { canSend: true, latest: null }, canOperate: true }),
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
  await using server = await setup();
  await using screen = await render(
    server.form({ reply: { canSend: true, latest: null }, canOperate: false }),
  );
  await expect
    .element(screen.getByText("This connection cannot message subagents."))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});
