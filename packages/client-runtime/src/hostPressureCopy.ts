import type { HostPressureProcess } from "@t3tools/contracts";
import { msg, mFallback, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function hostPressureProcessName(
  process: HostPressureProcess,
  threadTitle: string | null,
  resolve: M = mFallback,
): string {
  if (process.kind === "self") return "CCode";
  // Only servers that did not scan the whole machine list an agent that several threads share.
  if (process.kind === "agent" && process.threadId === null) {
    return resolve(msg`${{ agent: process.name }} (shared)`);
  }
  return threadTitle ?? process.name;
}

/** What a thread is running, and how many processes a row adds up. */
export function hostPressureProcessDetail(
  process: HostPressureProcess,
  name: string,
  resolve: M = mFallback,
): string | null {
  const count = process.processCount;
  const command = process.name;
  if (process.threadId !== null && command !== name) {
    return process.kind === "terminal"
      ? resolve(
          msg`${plural({ count }, { one: part`Terminal, running ${{ command }}`, other: part`Terminal, mostly ${{ command }}, ${{ count }} processes` })}`,
        )
      : resolve(
          msg`${plural({ count }, { one: part`Agent, running ${{ command }}`, other: part`Agent, mostly ${{ command }}, ${{ count }} processes` })}`,
        );
  }
  return count > 1
    ? resolve(
        msg`${plural({ count }, { one: part`${{ count }} process`, other: part`${{ count }} processes` })}`,
      )
    : null;
}

/** What to do about the largest user; null when stopping it is not the answer. */
export function hostPressureAdvice(
  process: HostPressureProcess,
  name: string,
  resolve: M = mFallback,
): string | null {
  switch (process.kind) {
    case "agent":
      return process.threadId === null
        ? resolve(msg`Stop threads that use ${{ name }} to free up the most.`)
        : resolve(msg`Force stop "${{ name }}" to free up the most. This ends its turn.`);
    case "terminal":
      return resolve(msg`Stop what runs in the terminal of "${{ name }}" to free up the most.`);
    case "app":
      return resolve(msg`Quit ${{ name }} to free up the most.`);
    case "process":
      return resolve(msg`Let ${{ name }} finish, or stop it if it is stuck.`);
    case "self":
      return null;
  }
}
