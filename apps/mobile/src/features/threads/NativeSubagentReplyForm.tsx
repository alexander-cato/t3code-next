import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  formatNativeSubagentMessageStatus,
  type NativeSubagentReply,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MessageId,
  NATIVE_SUBAGENT_MESSAGE_MAX_LENGTH,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Sends a reply to a running provider-native subagent and shows only what the server reports
 * about the newest one. A finished child keeps its last status but takes no new text.
 */
export function NativeSubagentReplyForm(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reply: NativeSubagentReply;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const send = useAtomCommand(threadEnvironment.sendNativeSubagentMessage, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const { canSend, latest } = props.reply;
  const text = draft.trim();
  const sendDisabled = !canSend || !props.canOperate || sending || text.length === 0;

  const submit = async () => {
    if (sendDisabled) return;
    setSending(true);
    setSendError(null);
    const result = await send({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, messageId: MessageId.make(uuidv4()), text },
    });
    setSending(false);
    if (result._tag === "Success") {
      setDraft((current) => (current.trim() === text ? "" : current));
    } else if (!isAtomCommandInterrupted(result)) {
      setSendError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt("Could not send the message to the subagent."),
      );
    }
  };

  const status =
    sendError ??
    (sending
      ? gt("Sending…")
      : latest === null
        ? null
        : formatNativeSubagentMessageStatus(latest, messages));
  const failed = sendError !== null || (!sending && latest?.status === "failed");

  return (
    <View className="gap-1.5 pt-1.5">
      {status === null ? null : (
        <AppText
          accessibilityLiveRegion="polite"
          className={failed ? "text-xs text-danger" : "text-xs text-foreground-muted"}
        >
          {status}
        </AppText>
      )}
      {canSend && !props.canOperate ? (
        <AppText className="text-xs text-foreground-muted">
          {gt("This connection cannot message subagents.")}
        </AppText>
      ) : null}
      {canSend && props.canOperate ? (
        <>
          <View className="flex-row items-end gap-2">
            <TextInput
              accessibilityLabel={gt("Message the subagent")}
              className="max-h-32 flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
              placeholderTextColorClassName="accent-foreground-muted"
              placeholder={gt("Message the subagent")}
              multiline
              maxLength={NATIVE_SUBAGENT_MESSAGE_MAX_LENGTH}
              value={draft}
              onChangeText={setDraft}
            />
            <IconButton
              accessibilityLabel={gt("Send to subagent")}
              icon="arrow.up"
              variant="primary"
              disabled={sendDisabled}
              onPress={() => void submit()}
            />
          </View>
          {failed && latest !== null && sendError === null && draft.length === 0 ? (
            <AppText
              accessibilityRole="button"
              className="text-xs text-foreground underline"
              onPress={() => setDraft(latest.text)}
            >
              {gt("Edit and resend")}
            </AppText>
          ) : null}
          <AppText className="text-xs text-foreground-muted">
            {gt(
              "If this subagent finishes before it reads your message, Claude resumes the same subagent to answer it.",
            )}
          </AppText>
        </>
      ) : null}
    </View>
  );
}
