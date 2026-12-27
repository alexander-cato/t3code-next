// oxlint-disable effecttsgo/node-builtin-import -- Owns one bounded native subprocess for a session.
import type * as NodeChildProcess from "node:child_process";
import { HostComputerUseActOutcome } from "@t3tools/contracts/hostComputerUse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MissingPermissionError, type NativeTarget } from "./HostComputerUse.ts";

const Reply = Schema.Struct({
  controls: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(HostComputerUseActOutcome),
  error: Schema.optionalKey(Schema.String),
  missingPermission: Schema.optionalKey(Schema.Boolean),
});
type Reply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

const TIMEOUT_MS = 10_000;
const MAX_REPLY_LENGTH = 1024 * 1024;

export type WindowElementsRequest =
  | { readonly operation: "look" }
  | { readonly operation: "press" | "submit"; readonly element: string }
  | { readonly operation: "adjust"; readonly element: string; readonly value: number }
  | { readonly operation: "set"; readonly element: string; readonly text: string };

export interface WindowElementsHelper {
  /** One request at a time. Aborting kills the process, but an app can still finish what it already received. */
  readonly request: (input: WindowElementsRequest, signal: AbortSignal) => Promise<Reply>;
  /** Ends the process and with it every reference it gave out. The next request starts another. */
  readonly close: () => void;
}

/**
 * Keeps one process for the session, because only the process that read a control can act on that
 * same control. A new process knows none of the earlier references and refuses them.
 */
export function openWindowElements(
  spawn: () => NodeChildProcess.ChildProcessWithoutNullStreams,
  target: NativeTarget,
  lifetime: AbortSignal,
): WindowElementsHelper {
  let child: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  const kill = () => {
    child?.kill("SIGKILL");
    child = null;
  };
  lifetime.addEventListener("abort", kill, { once: true });

  const start = () => {
    const started = spawn();
    // A killed process can report a broken pipe once no request is listening for it.
    started.on("error", () => undefined);
    started.stdin.on("error", () => undefined);
    started.once("close", () => {
      if (child === started) child = null;
    });
    return started;
  };

  return {
    close: kill,
    async request(input, signal) {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      const process = (child ??= start());
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      let received = "";
      const onData = (chunk: string) => {
        received += chunk;
        const end = received.indexOf("\n");
        if (end >= 0) resolve(received.slice(0, end));
        else if (received.length > MAX_REPLY_LENGTH)
          reject(new Error("The window has too much in it."));
      };
      const onEnd = () => reject(new Error("The macOS computer use helper stopped."));
      const onAbort = () => reject(signal.reason);
      // oxlint-disable-next-line effecttsgo/global-timers -- A plain Node process deadline, with no Effect runtime here.
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              "The app did not answer in time, so the action may have happened. Look before you try again.",
            ),
          ),
        TIMEOUT_MS,
      );
      process.stdout.setEncoding("utf8");
      process.stdout.on("data", onData);
      process.once("error", onEnd);
      process.once("close", onEnd);
      process.stdin.once("error", onEnd);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        process.stdin.write(JSON.stringify({ target, ...input }) + "\n");
        const reply = decodeReply(await promise);
        if (Option.isNone(reply))
          throw new Error("The macOS computer use helper could not be read.");
        if (reply.value.missingPermission)
          throw new MissingPermissionError({ message: reply.value.error ?? "" });
        return reply.value;
      } catch (error) {
        // Its late answer must never be taken for the next request's.
        if (child === process) kill();
        else process.kill("SIGKILL");
        throw error;
      } finally {
        clearTimeout(timer);
        process.stdout.off("data", onData);
        process.off("error", onEnd);
        process.off("close", onEnd);
        process.stdin.off("error", onEnd);
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
