import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  presentProviderGoal,
  providerGoalControls,
} from "@t3tools/client-runtime/state/thread-execution";
import type { OrchestrationV2ProviderGoal } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { readThreadCanSteer } from "../../state/threadRun.ts";
import { sendMessage } from "../../state/threads.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

/**
 * apps/mobile's goal status and sheet in one row above the composer: a tap shows the whole
 * objective and the agent's last report.
 */
export function ThreadGoalRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly goal: OrchestrationV2ProviderGoal;
  readonly driver: ProviderDriverKind | undefined;
  readonly busy: boolean;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const { goal, thread } = props;
  const presentation = presentProviderGoal(goal, props.busy, m, locale);
  const controls = providerGoalControls({ goal, driver: props.driver, busy: props.busy });

  const run = async (command: "/goal resume" | "/goal pause" | "/goal clear") => {
    if (pending || !props.canOperate) return;
    setPending(true);
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    const result = await sendMessage({
      ...ref,
      text: command,
      canSteer: readThreadCanSteer(ref),
      // The goal belongs to the thread, not to the model picked for the next message.
      modelSelection: thread.modelSelection,
    });
    setPending(false);
    if (result?._tag === "Success") return;
    if (result !== null && isAtomCommandInterrupted(result)) return;
    void showAlert(
      mNow(msg("Could not update goal")),
      (result === null ? null : errorDisplayMessage(squashAtomCommandFailure(result), mNow)) ??
        mNow(msg("Try again.")),
    );
  };

  return (
    <GlassSurface cornerRadius={22} layout={{ paddingTop: 12, paddingLeft: 14, paddingRight: 14 }}>
      <Pressable
        onPress={() => setExpanded(!expanded)}
        layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}
      >
        <View layout={{ paddingTop: 2 }}>
          <Icon
            name={goal.status === "complete" ? "checkmark.circle" : "target"}
            size={14}
            color={theme.muted}
          />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {presentation.usage === null
              ? presentation.title
              : `${presentation.title} · ${presentation.usage}`}
          </Text>
          <Text fontSize={13} color={theme.secondary} numberOfLines={expanded ? 0 : 1}>
            {presentation.objective}
          </Text>
          {expanded && presentation.note !== null ? (
            <Text fontSize={13} color={theme.muted} layout={{ paddingTop: 4 }}>
              {presentation.note}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <View layout={{ flexDirection: "row", columnGap: 20, paddingLeft: 22 }}>
        {controls.canResume ? (
          <GoalAction
            label={m(msg("Resume goal"))}
            disabled={pending || !props.canOperate}
            onPress={() => void run("/goal resume")}
          />
        ) : null}
        {controls.canPause ? (
          <GoalAction
            label={m(msg("Pause goal"))}
            disabled={pending || !props.canOperate}
            onPress={() => void run("/goal pause")}
          />
        ) : null}
        {controls.canClear ? (
          <GoalAction
            label={m(msg("Clear goal"))}
            disabled={pending || !props.canOperate}
            onPress={() => void run("/goal clear")}
          />
        ) : (
          <View layout={{ height: 12 }} />
        )}
      </View>
    </GlassSurface>
  );
}

function GoalAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{ minHeight: 44, justifyContent: "center" }}
    >
      <Text fontSize={14} fontWeight="medium" color={props.disabled ? theme.muted : theme.primary}>
        {props.label}
      </Text>
    </Pressable>
  );
}
