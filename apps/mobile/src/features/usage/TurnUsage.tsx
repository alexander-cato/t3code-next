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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopes } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useOpenThread } from "../threads/thread-inspector-navigation";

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
  const locale = useFormattingLocale();
  const openThread = useOpenThread();
  const [by, setBy] = useState<TurnAccountingBy>("thread");
  const [expanded, setExpanded] = useState(false);
  const query = serverEnvironment.turnAccounting({ environmentId, input: { by } });
  const result = useAtomValue(query);
  const retry = useAtomRefresh(query);
  const usage = selectEnvironmentQueryData(result);
  const failed = result._tag === "Failure";
  const groups = usage?.groups ?? [];
  const shown = expanded ? groups : groups.slice(0, TURN_ACCOUNTING_PREVIEW);
  const explanation = gt`Tokens that providers reported for finished turns, including subagents. Hidden providers are counted, and deleted threads are not. ≥ means some tokens were not reported, and ? means none were.`;

  return (
    <SettingsSection
      title={
        label === null
          ? gt`Turns in the last 24 hours`
          : gt`Turns in the last 24 hours · ${{ environment: label }}`
      }
      footer={
        expanded && usage?.hasMore === true
          ? `${explanation} ${gt`Only the largest groups are listed.`}`
          : explanation
      }
    >
      <View className="px-4 pt-4">
        <SegmentedControl
          options={TURN_ACCOUNTING_VIEWS.map((view) => ({ ...view, label: m(view.label) }))}
          selected={by}
          onSelect={(next) => {
            setBy(next);
            setExpanded(false);
          }}
          size="compact"
        />
      </View>
      {failed ? (
        <View className="flex-row flex-wrap items-center gap-x-3 px-4 pt-4">
          <Text className="shrink text-sm text-warning-foreground">
            {usage === null
              ? gt`Turn usage is unavailable.`
              : gt`Could not refresh. These counts are out of date.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: result.waiting }}
            className="py-2 active:opacity-70 disabled:opacity-50"
            disabled={result.waiting}
            hitSlop={8}
            onPress={retry}
          >
            <Text className="text-sm font-t3-medium text-primary">{gt`Try again`}</Text>
          </Pressable>
        </View>
      ) : null}
      {usage === null || groups.length === 0 ? (
        failed && usage === null ? (
          <View className="h-4" />
        ) : (
          <Text className="px-4 py-6 text-center text-sm text-foreground-muted">
            {usage === null ? gt`Loading…` : gt`No turns finished in the last 24 hours.`}
          </Text>
        )
      ) : (
        <View className="py-2">
          {shown.map((group) => {
            const notes = turnAccountingNotes(group, m);
            return (
              <Pressable
                key={group.key ?? ""}
                accessibilityRole="button"
                accessibilityHint={
                  by === "thread" ? gt`Opens the thread` : gt`Opens the most recent thread`
                }
                className="gap-0.5 px-4 py-2 active:opacity-70"
                onPress={() => openThread({ environmentId, threadId: group.threadId })}
              >
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text className="shrink text-base text-foreground" numberOfLines={2}>
                    {turnAccountingTitle(group, by, m)}
                  </Text>
                  <Text className="text-sm tabular-nums text-foreground-muted">
                    {turnAccountingTurns(group, m)}
                  </Text>
                </View>
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {gt`${{ input: turnAccountingAmount(group.input, group, locale) }} input · ${{ uncached: turnAccountingAmount(group.uncached, group, locale) }} uncached · ${{ cached: turnAccountingAmount(group.cached, group, locale) }} cached · ${{ output: turnAccountingAmount(group.output, group, locale) }} output`}
                </Text>
                {notes ? <Text className="text-xs text-foreground-tertiary">{notes}</Text> : null}
              </Pressable>
            );
          })}
          {groups.length > TURN_ACCOUNTING_PREVIEW ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              className="items-center px-4 py-3 active:opacity-70"
              onPress={() => setExpanded(!expanded)}
            >
              <Text className="text-sm font-t3-medium text-primary">
                {expanded ? gt`Show less` : gt`Show more`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </SettingsSection>
  );
}
