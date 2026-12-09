import {
  orchestratorChatStatusLabel,
  type orchestratorProjectActivityPreview,
} from "@t3tools/client-runtime/orchestrator-presentation";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useOrchestratorOwnedThreadTitle } from "../../state/orchestrators";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { OrchestratorOwnershipMark, useOrchestratorOwnershipLabel } from "./OrchestratorOwnership";

type Activity = ReturnType<typeof orchestratorProjectActivityPreview>["entries"];

export function OrchestratorActivity({
  environmentId,
  entries,
}: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly entries: Activity;
}) {
  const openThread = useOpenLinkedThread();
  return (
    <View className="border-t border-border">
      {entries.map(({ chat, status }) => (
        <ActivityLink
          key={chat.id}
          thread={{ environmentId, threadId: chat.id }}
          title={chat.title}
          status={status}
          onPress={() => openThread({ environmentId, threadId: chat.id })}
        />
      ))}
    </View>
  );
}

function ActivityLink({
  thread,
  title,
  status,
  onPress,
}: {
  readonly thread: ScopedThreadRef;
  readonly title: string;
  readonly status: Activity[number]["status"];
  readonly onPress: () => void;
}) {
  const messages = useMessages();
  const owner = useOrchestratorOwnedThreadTitle(thread);
  const ownership = useOrchestratorOwnershipLabel(owner);
  const phase = orchestratorChatStatusLabel(status, messages);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[title, phase, ownership].filter(Boolean).join(", ")}
      className="min-h-[44px] flex-row items-center gap-2 py-1 active:opacity-60 android:min-h-[48px]"
      onPress={onPress}
    >
      {owner === null ? null : <OrchestratorOwnershipMark />}
      <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
        {title}
      </Text>
      <Text className="max-w-[50%] text-end text-xs text-foreground-muted" numberOfLines={2}>
        {phase}
      </Text>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}
