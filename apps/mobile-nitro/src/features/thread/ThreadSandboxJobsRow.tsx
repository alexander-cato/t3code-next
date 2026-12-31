import { sandboxJobStatus } from "@t3tools/client-runtime/state/sandbox-jobs";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SandboxJobSummary } from "@t3tools/contracts/sandboxJobs";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

const toneColor = (theme: Theme, tone: ReturnType<typeof sandboxJobStatus>["tone"]) => {
  switch (tone) {
    case "active":
      return theme.working;
    case "passed":
      return theme.online;
    case "failed":
      return theme.danger;
    case "neutral":
      return theme.secondary;
  }
};

/** apps/mobile's ThreadSandboxJobsRow: the chat's CCloud jobs, each opening its details. */
export function ThreadSandboxJobsRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly jobs: ReadonlyArray<SandboxJobSummary>;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: 4,
        paddingBottom: 4,
        paddingLeft: 4,
      }}
    >
      <Text fontSize={12} color={theme.muted}>
        {m(msg("CCloud jobs"))}
      </Text>
      <ScrollView
        showsHorizontalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        layout={{ flex: 1, flexDirection: "row", height: 28 }}
      >
        <ScrollViewContent
          layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: 12 }}
        >
          {props.jobs.map((job) => {
            const status = sandboxJobStatus(job);
            const state = m(status.label);
            return (
              <Pressable
                key={job.id}
                accessibilityTitle={m(msg`Open CCloud job ${{ title: job.title }}, ${{ state }}`)}
                onPress={() =>
                  navigation.push("SandboxJob", {
                    environmentId: props.threadRef.environmentId,
                    threadId: props.threadRef.threadId,
                    jobId: job.id,
                  })
                }
                layout={{
                  maxWidth: 256,
                  height: 26,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingLeft: 10,
                  paddingRight: 10,
                }}
                style={{ background: theme.subtle, cornerRadius: 13 }}
              >
                <View
                  layout={{ width: 6, height: 6 }}
                  style={{ background: toneColor(theme, status.tone), cornerRadius: 3 }}
                />
                <Text
                  fontSize={12}
                  color={theme.foreground}
                  numberOfLines={1}
                  iosRenderer="label"
                  layout={{ flexShrink: 1 }}
                >
                  {job.title}
                </Text>
                <Text fontSize={12} color={theme.muted} iosRenderer="label">
                  {state}
                </Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </View>
  );
}
