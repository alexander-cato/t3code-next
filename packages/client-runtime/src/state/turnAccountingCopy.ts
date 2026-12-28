import type {
  TurnAccountingBy,
  TurnAccountingCount,
  TurnAccountingGroup,
} from "@t3tools/contracts/usage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { msg, part, plural, type M, type Msg } from "gt-i18n";

/** Groups shown before "Show more". */
export const TURN_ACCOUNTING_PREVIEW = 5;

export const TURN_ACCOUNTING_VIEWS = [
  { value: "thread", label: msg("Thread") },
  { value: "project", label: msg("Project") },
  { value: "model", label: msg("Model") },
  { value: "role", label: msg({ context: "what a thread's turns were for" })`Role` },
  { value: "attempt", label: msg({ context: "first try or retry of a turn" })`Attempt` },
] satisfies ReadonlyArray<{ readonly value: TurnAccountingBy; readonly label: unknown }>;

const KEY_LABELS: Record<string, string | Msg> = {
  coordination: msg("Coordination"),
  execution: msg("Task work"),
  review: msg("Pull request review"),
  initial: msg("First try"),
  retry: msg({ context: "a repeated attempt at a turn" })`Retry`,
  steering_restart: msg("Restarted to steer"),
  provider_recovery: msg("Provider recovery"),
  subagent: msg("Subagents"),
};

export function turnAccountingTitle(
  group: TurnAccountingGroup,
  by: TurnAccountingBy,
  resolve: M,
): string {
  if (group.label !== null) return group.label;
  if (group.key === null) {
    if (by === "model") return resolve(msg("Several or unknown models"));
    if (by === "role") return resolve(msg("Other threads"));
    return resolve(msg("Not recorded"));
  }
  const known = KEY_LABELS[group.key];
  return known === undefined ? group.key : resolve(known);
}

/** A lower bound when some of the group's turns did not report the whole count, subagents included. */
export function turnAccountingAmount(
  count: TurnAccountingCount,
  group: TurnAccountingGroup,
  locale: string,
): string {
  if (count.total === null) return "?";
  return count.turns < group.turns
    ? `≥\u00a0${formatTokens(count.total, locale, "down")}`
    : formatTokens(count.total, locale);
}

/** What needs saying beyond the counts. Empty for a group whose turns all finished and reported. */
export function turnAccountingNotes(group: TurnAccountingGroup, resolve: M): string {
  const { retries, turns, unfinished } = group;
  const reported = group.complete + group.partial;
  return [
    reported < turns ? resolve(msg`${{ reported }} of ${{ turns }} turns reported tokens`) : null,
    unfinished > 0 ? resolve(msg`${{ unfinished }} did not finish`) : null,
    retries > 0
      ? resolve(
          msg`${plural({ count: retries }, { one: part`${{ count: retries }} retry`, other: part`${{ count: retries }} retries` })}`,
        )
      : null,
  ]
    .filter((note) => note !== null)
    .join(" · ");
}

export function turnAccountingTurns(group: TurnAccountingGroup, resolve: M): string {
  const { turns } = group;
  return resolve(
    msg`${plural({ count: turns }, { one: part`${{ count: turns }} turn`, other: part`${{ count: turns }} turns` })}`,
  );
}
