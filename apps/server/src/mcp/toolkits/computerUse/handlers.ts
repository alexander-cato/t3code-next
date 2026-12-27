import * as Effect from "effect/Effect";

import * as HostComputerUse from "../../../computerUse/HostComputerUse.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerActToolkit, ComputerScreenshotToolkit } from "./tools.ts";

const callerThreadId = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Computer use")),
  Effect.map((scope) => scope.thread.threadId),
);

export const layerScreenshot = McpToolAccess.toLayer(ComputerScreenshotToolkit, {
  // Not `readsAsCaller`: seeing the window also needs a live run in an unarchived thread.
  computer_screenshot: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const computer = yield* HostComputerUse.HostComputerUse;
      return yield* computer.screenshot(yield* callerThreadId, input);
    }),
  ),
});

export const layerAct = McpToolAccess.toLayer(ComputerActToolkit, {
  computer_act: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const computer = yield* HostComputerUse.HostComputerUse;
      return yield* computer.act(yield* callerThreadId, input);
    }),
  ),
});
