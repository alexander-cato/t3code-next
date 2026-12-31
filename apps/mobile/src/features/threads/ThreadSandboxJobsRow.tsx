import { useNavigation } from "@react-navigation/native";
import { sandboxJobStatus } from "@t3tools/client-runtime/state/sandbox-jobs";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SandboxJobSummary } from "@t3tools/contracts/sandboxJobs";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";

const DOT_CLASS: Record<ReturnType<typeof sandboxJobStatus>["tone"], string> = {
  active: "bg-adaptive-sky-600-400",
  passed: "bg-adaptive-emerald-600-400",
  failed: "bg-adaptive-rose-600-400",
  neutral: "bg-foreground-muted",
};

/** The chat's CCloud jobs; each opens its log, files and preview. */
export function ThreadSandboxJobsRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly jobs: ReadonlyArray<SandboxJobSummary>;
  readonly onClose?: (() => void) | undefined;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  return (
    <View
      className={cn(
        "flex-row items-center gap-2 bg-thread-canvas",
        props.onClose ? "pl-1" : "py-2 pl-4",
      )}
    >
      {props.onClose ? (
        <Pressable
          accessibilityLabel={gt`Close`}
          accessibilityRole="button"
          className="size-10 items-center justify-center active:opacity-70"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        <T>CCloud jobs</T>
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
        <View className="flex-row gap-1 pr-4">
          {props.jobs.map((job) => {
            const status = sandboxJobStatus(job);
            const state = m(status.label);
            return (
              <Pressable
                key={job.id}
                accessibilityRole="button"
                accessibilityLabel={gt`Open CCloud job ${{ title: job.title }}, ${{ state }}`}
                className="max-w-64 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
                onPress={() =>
                  navigation.navigate("SandboxJob", {
                    environmentId: props.threadRef.environmentId,
                    threadId: props.threadRef.threadId,
                    jobId: job.id,
                  })
                }
              >
                <View className={cn("h-1.5 w-1.5 shrink-0 rounded-full", DOT_CLASS[status.tone])} />
                <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                  {job.title}
                </Text>
                <Text className="shrink-0 text-xs text-foreground-muted">{state}</Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
