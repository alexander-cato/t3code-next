import { useAtomValue } from "@effect/atom-react";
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
  const result = useAtomValue(serverEnvironment.turnAccounting({ environmentId, input: { by } }));
  const usage = result._tag === "Success" ? result.value : null;
  const groups = usage?.groups ?? [];
  const shown = expanded ? groups : groups.slice(0, TURN_ACCOUNTING_PREVIEW);
  const explanation = gt`Main-agent turns only. Subagents and deleted threads are not counted. ≥ means some turns did not report a count, and ? means none did.`;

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
      {usage === null || groups.length === 0 ? (
        <Text className="px-4 py-6 text-center text-sm text-foreground-muted">
          {usage !== null
            ? gt`No turns finished in the last 24 hours.`
            : result._tag === "Failure"
              ? gt`Turn usage is unavailable.`
              : gt`Loading…`}
        </Text>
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
