import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  TURN_ACCOUNTING_PREVIEW,
  TURN_ACCOUNTING_VIEWS,
  turnAccountingAmount,
  turnAccountingNotes,
  turnAccountingTitle,
  turnAccountingTurns,
} from "@t3tools/client-runtime/state/turn-accounting-copy";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TurnAccountingBy } from "@t3tools/contracts/usage";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { serverEnvironment, useEnvironmentScopes } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";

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
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [by, setBy] = useState<TurnAccountingBy>("thread");
  const [expanded, setExpanded] = useState(false);
  const query = serverEnvironment.turnAccounting({ environmentId, input: { by } });
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const usage = selectEnvironmentQueryData(result);
  const failed = result._tag === "Failure";
  const groups = usage?.groups ?? [];
  const shown = expanded ? groups : groups.slice(0, TURN_ACCOUNTING_PREVIEW);
  const explanation = m(
    msg(
      "Tokens that providers reported for finished turns, including subagents. Hidden providers are counted, and deleted threads are not. ≥ means some tokens were not reported, and ? means none were.",
    ),
  );

  return (
    <View layout={{ gap: 8, paddingTop: 12 }}>
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={0}
        layout={{ paddingLeft: 20, paddingRight: 20 }}
      >
        {label === null
          ? m(msg("Turns in the last 24 hours"))
          : m(msg`Turns in the last 24 hours · ${{ environment: label }}`)}
      </Text>
      <View
        layout={{ paddingTop: 16, paddingBottom: 8 }}
        style={{ background: theme.groupedCard, cornerRadius: 24, cornerCurve: "continuous" }}
      >
        <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
          <SegmentedControl
            options={TURN_ACCOUNTING_VIEWS.map((view) => ({ ...view, label: m(view.label) }))}
            selected={by}
            onSelect={(next) => {
              setBy(next);
              setExpanded(false);
            }}
            compact
          />
        </View>
        {failed ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 8,
            }}
          >
            <Text fontSize={14} color={theme.warning} numberOfLines={0} layout={{ flex: 1 }}>
              {usage === null
                ? m(msg("Turn usage is unavailable."))
                : m(msg("Could not refresh. These counts are out of date."))}
            </Text>
            <Button
              label={m(msg("Try again"))}
              tone="secondary"
              disabled={result.waiting}
              onPress={retry}
            />
          </View>
        ) : null}
        {failed && usage === null ? null : usage === null || groups.length === 0 ? (
          <Text
            fontSize={14}
            color={theme.secondary}
            textAlign="center"
            numberOfLines={0}
            layout={{ padding: 24 }}
          >
            {usage === null
              ? m(msg("Loading…"))
              : m(msg("No turns finished in the last 24 hours."))}
          </Text>
        ) : (
          <View layout={{ paddingTop: 8 }}>
            {shown.map((group) => {
              const notes = turnAccountingNotes(group, m);
              return (
                <Pressable
                  key={group.key ?? ""}
                  layout={{
                    gap: 2,
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 8,
                    paddingBottom: 8,
                  }}
                  onPress={() =>
                    openAppLink({ kind: "thread", environmentId, threadId: group.threadId })
                  }
                >
                  <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 12 }}>
                    <Text
                      fontSize={15}
                      color={theme.foreground}
                      numberOfLines={2}
                      layout={{ flex: 1 }}
                    >
                      {turnAccountingTitle(group, by, m)}
                    </Text>
                    <Text fontSize={14} color={theme.secondary}>
                      {turnAccountingTurns(group, m)}
                    </Text>
                  </View>
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {m(
                      msg`${{ input: turnAccountingAmount(group.input, group, locale) }} input · ${{ uncached: turnAccountingAmount(group.uncached, group, locale) }} uncached · ${{ cached: turnAccountingAmount(group.cached, group, locale) }} cached · ${{ output: turnAccountingAmount(group.output, group, locale) }} output`,
                    )}
                  </Text>
                  {notes ? (
                    <Text fontSize={12} color={theme.tertiary} numberOfLines={0}>
                      {notes}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
            {groups.length > TURN_ACCOUNTING_PREVIEW ? (
              <Pressable
                layout={{ alignItems: "center", padding: 12 }}
                onPress={() => setExpanded(!expanded)}
              >
                <Text fontSize={14} fontWeight="medium" color={theme.primary}>
                  {expanded ? m(msg("Show less")) : m(msg("Show more"))}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>
      <Text
        fontSize={12}
        color={theme.tertiary}
        numberOfLines={0}
        layout={{ paddingLeft: 20, paddingRight: 20 }}
      >
        {expanded && usage?.hasMore === true
          ? `${explanation} ${m(msg("Only the largest groups are listed."))}`
          : explanation}
      </Text>
    </View>
  );
}
