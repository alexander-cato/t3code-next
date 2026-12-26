import {
  chatTaskStage,
  orchestratorWorkLabel,
  taskStageAccessibleLabel,
  taskStageCompactLabel,
  type OrchestratorWorkItem,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useOrchestratorOwnedThreadTitle, useOrchestratorOwner } from "../../state/orchestrators";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { OrchestratorOwnershipMark, useOrchestratorOwnershipLabel } from "./OrchestratorOwnership";
import { useTaskStagesOf } from "./taskStages";

export function OrchestratorActivity({
  environmentId,
  entries,
}: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly entries: readonly OrchestratorWorkItem[];
}) {
  const openThread = useOpenLinkedThread();
  const stagesOf = useTaskStagesOf(environmentId);
  return (
    <View className="border-t border-border">
      {entries.map((item) => (
        <ActivityLink
          key={item.chat.id}
          thread={{ environmentId, threadId: item.chat.id }}
          title={item.chat.title}
          stage={chatTaskStage(item.chat, stagesOf(item.chat.projectId))}
          item={item}
          onPress={() => openThread({ environmentId, threadId: item.chat.id })}
        />
      ))}
    </View>
  );
}

function ActivityLink({
  thread,
  title,
  stage,
  item,
  onPress,
}: {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly stage: ReturnType<typeof chatTaskStage>;
  readonly item: OrchestratorWorkItem;
  readonly onPress: () => void;
}) {
  const messages = useMessages();
  const owner = useOrchestratorOwnedThreadTitle(thread);
  const ownership = useOrchestratorOwnershipLabel(owner);
  const phase = orchestratorWorkLabel(item, messages);
  // Only chats that work for an orchestrator move through stages.
  const shownStage = useOrchestratorOwner(thread) === null ? null : stage;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[
        title,
        shownStage === null ? null : taskStageAccessibleLabel(shownStage, messages),
        phase,
        ownership,
      ]
        .filter(Boolean)
        .join(", ")}
      className="min-h-[44px] flex-row items-center gap-2 py-1 active:opacity-60 android:min-h-[48px]"
      onPress={onPress}
    >
      {owner === null ? null : <OrchestratorOwnershipMark />}
      <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
        {title}
      </Text>
      <Text className="max-w-[50%] text-end text-xs text-foreground-muted" numberOfLines={2}>
        {shownStage === null ? phase : `${taskStageCompactLabel(shownStage, messages)} · ${phase}`}
      </Text>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
