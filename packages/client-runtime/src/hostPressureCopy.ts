import type { HostPressureProcess } from "@t3tools/contracts";
import { msg, mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function hostPressureProcessName(
  process: HostPressureProcess,
  threadTitle: string | null,
  resolve: MFunctionType = mFallback,
): string {
  if (process.kind === "self") return "CCode";
  // Only servers that did not scan the whole machine list an agent that several threads share.
  if (process.kind === "agent" && process.threadId === null) {
    return resolve(msg("{agent} (shared)", { agent: process.name }));
  }
  return threadTitle ?? process.name;
}

/** What a thread is running, and how many processes a row adds up. */
export function hostPressureProcessDetail(
  process: HostPressureProcess,
  name: string,
  resolve: MFunctionType = mFallback,
): string | null {
  const count = process.processCount;
  const command = process.name;
  if (process.threadId !== null && command !== name) {
    return process.kind === "terminal"
      ? resolve(
          msg(
            "{count, plural, one {Terminal, running {command}} other {Terminal, mostly {command}, {count} processes}}",
            { count, command },
          ),
        )
      : resolve(
          msg(
            "{count, plural, one {Agent, running {command}} other {Agent, mostly {command}, {count} processes}}",
            { count, command },
          ),
        );
  }
  return count > 1
    ? resolve(msg("{count, plural, one {{count} process} other {{count} processes}}", { count }))
    : null;
}

/** What to do about the largest user; null when stopping it is not the answer. */
export function hostPressureAdvice(
  process: HostPressureProcess,
  name: string,
  resolve: MFunctionType = mFallback,
): string | null {
  switch (process.kind) {
    case "agent":
      return process.threadId === null
        ? resolve(msg("Stop threads that use {name} to free up the most.", { name }))
        : resolve(msg('Force stop "{name}" to free up the most. This ends its turn.', { name }));
    case "terminal":
      return resolve(
        msg('Stop what runs in the terminal of "{name}" to free up the most.', { name }),
      );
    case "app":
      return resolve(msg("Quit {name} to free up the most.", { name }));
    case "process":
      return resolve(msg("Let {name} finish, or stop it if it is stuck.", { name }));
    case "self":
      return null;
  }
}
