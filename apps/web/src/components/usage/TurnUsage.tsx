import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  TURN_ACCOUNTING_PREVIEW,
  TURN_ACCOUNTING_VIEWS,
  turnAccountingAmount,
  turnAccountingNotes,
  turnAccountingTitle,
} from "@t3tools/client-runtime/state/turn-accounting-copy";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TurnAccountingBy } from "@t3tools/contracts/usage";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopes } from "../../state/session";
import { openThread } from "../../workspaceActions";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Who used the tokens. `label` names the environment when several are shown. */
export function TurnUsage(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const allowed = useEnvironmentScopes(props.environmentId, [
    AuthDiagnosticsReadScope,
    AuthOrchestrationReadScope,
  ]);
  const offered = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.turnAccounting === true,
  );
  return allowed && offered ? <TurnUsageSection {...props} /> : null;
}

function TurnUsageSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const router = useRouter();
  const [by, setBy] = useState<TurnAccountingBy>("thread");
  const [expanded, setExpanded] = useState(false);
  const query = serverEnvironment.turnAccounting({ environmentId, input: { by } });
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const usage = selectEnvironmentQueryData(result);
  const failed = result._tag === "Failure";
  const groups = usage?.groups ?? [];
  const shown = expanded ? groups : groups.slice(0, TURN_ACCOUNTING_PREVIEW);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">
          {label === null
            ? gt`Turns in the last 24 hours`
            : gt`Turns in the last 24 hours · ${{ environment: label }}`}
        </h2>
        <ToggleGroup
          aria-label={gt`Group turns by`}
          variant="segmented"
          value={[by]}
          onValueChange={(next) => {
            const view = TURN_ACCOUNTING_VIEWS.find((option) => option.value === next[0]);
            if (!view) return;
            setBy(view.value);
            setExpanded(false);
          }}
        >
          {TURN_ACCOUNTING_VIEWS.map((option) => (
            <Toggle key={option.value} value={option.value}>
              {m(option.label)}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {failed ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 text-sm text-warning-foreground"
        >
          {usage === null
            ? gt`Turn usage is unavailable.`
            : gt`Could not refresh. These counts are out of date.`}
          <Button size="xs" variant="outline" disabled={result.waiting} onClick={retry}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}
      {usage === null || groups.length === 0 ? (
        failed && usage === null ? null : (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {usage === null ? gt`Loading…` : gt`No turns finished in the last 24 hours.`}
          </p>
        )
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
                  <th className="w-full py-2 pl-2 text-left font-normal">
                    {m(TURN_ACCOUNTING_VIEWS.find((option) => option.value === by)!.label)}
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T>Turns</T>
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T context="input tokens">Input</T>
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T>Uncached input</T>
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T>Cached input</T>
                  </th>
                  <th className="py-2 pr-2 pl-6 font-normal">
                    <T context="output tokens">Output</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((group) => {
                  const title = turnAccountingTitle(group, by, m);
                  const notes = turnAccountingNotes(group, m);
                  return (
                    <tr
                      key={group.key ?? ""}
                      className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                    >
                      <td className="min-w-40 py-2.5 pl-2 text-left whitespace-normal">
                        <Tooltip disabled={by === "thread"}>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                onClick={() =>
                                  openThread(router, { environmentId, threadId: group.threadId })
                                }
                                className="text-left text-foreground outline-none after:absolute after:inset-0"
                              />
                            }
                          >
                            <span className="line-clamp-2 wrap-anywhere">{title}</span>
                          </TooltipTrigger>
                          <TooltipPopup>
                            <T>Open the most recent thread</T>
                          </TooltipPopup>
                        </Tooltip>
                        {notes ? <p className="mt-0.5 text-xs">{notes}</p> : null}
                      </td>
                      <td className="py-2.5 pl-6">{group.turns.toLocaleString(locale)}</td>
                      <td className="py-2.5 pl-6 text-foreground">
                        {turnAccountingAmount(group.input, group, locale)}
                      </td>
                      <td className="py-2.5 pl-6">
                        {turnAccountingAmount(group.uncached, group, locale)}
                      </td>
                      <td className="py-2.5 pl-6">
                        {turnAccountingAmount(group.cached, group, locale)}
                      </td>
                      <td className="py-2.5 pr-2 pl-6">
                        {turnAccountingAmount(group.output, group, locale)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
            <p>
              <T>
                Tokens that providers reported for finished turns, including subagents. Hidden
                providers are counted, and deleted threads are not. ≥ means some tokens were not
                reported, and ? means none were.
              </T>
              {expanded && usage.hasMore ? (
                <>
                  {" "}
                  <T>Only the largest groups are listed.</T>
                </>
              ) : null}
            </p>
            {groups.length > TURN_ACCOUNTING_PREVIEW ? (
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? gt`Show less` : gt`Show more`}
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
