import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserInputAttachments } from "@t3tools/contracts/providerPolicy";
import { Image } from "expo-image";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { usePinnedAssetUri } from "../../lib/usePinnedAssetUri";
import { isPinnedTlsAddress } from "../../native/pinnedTlsAddress";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { isPdfFile } from "../../lib/filePreview";
import { useAssetUrl } from "../../state/assets";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  const image = usePinnedAssetUri(props.attachment.type === "image" ? url : null);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  return (
    <>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={props.attachment.name}
        disabled={!url}
        onPress={() => {
          if (!url) return;
          if (!isPinnedTlsAddress(url)) {
            void tryOpenExternalUrl(url);
            return;
          }
          const kind =
            props.attachment.type === "image"
              ? "image"
              : isPdfFile({ name: props.attachment.name })
                ? "pdf"
                : "document";
          setPreview({
            kind,
            environmentId: props.environmentId,
            resource,
            name: props.attachment.name,
          });
        }}
        className="gap-1"
      >
        {image.uri ? (
          <Image
            source={assetImageSource(props.environmentId, resource, image.uri)}
            cachePolicy="memory-disk"
            style={{ width: 160, height: 96 }}
            contentFit="contain"
          />
        ) : null}
        <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
      </Pressable>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  return (
    <View className="ms-8 gap-2 pt-1.5">
      {props.entries.map(({ id, question, text, attachments }) => (
        <View key={id} className="gap-1">
          {question ? <Text className="text-sm text-foreground-muted">{question}</Text> : null}
          {text ? <Text className="ms-3 text-sm text-foreground">{text}</Text> : null}
          {attachments.map((attachment) => (
            <AnswerFile
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
