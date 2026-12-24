import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editAndResendMessage,
  editedMessageError,
  NO_EDITABLE_MESSAGES,
  readLastFinishedRunId,
} from "@t3tools/client-runtime/state/thread-rewind";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react-native";
import { createContext, use, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import {
  composerDraftsAtom,
  flushComposerDrafts,
  holdInFlightDraft,
} from "../../state/use-composer-drafts";

type ThreadTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

const noEditableMessages = Atom.make(NO_EDITABLE_MESSAGES);

/** The thread whose sent messages can be edited now, or null while the screen rules it out. */
export const EditableThreadContext = createContext<ThreadTarget | null>(null);

/** Opens the editor for a sent message, or null when that message cannot be edited. */
export function useEditSentMessage(
  message: { readonly id: MessageId; readonly text: string } | null,
) {
  const target = use(EditableThreadContext);
  const navigation = useNavigation();
  const editable = useAtomValue(
    target === null || message === null
      ? noEditableMessages
      : environmentThreadDetails.editableMessagesAtom(target),
    (turnCounts) => message !== null && turnCounts[message.id] !== undefined,
  );
  if (target === null || message === null || !editable) return null;
  return () =>
    navigation.navigate("EditSentMessage", {
      environmentId: target.environmentId,
      threadId: target.threadId,
      messageId: message.id,
      text: message.text,
      lastFinishedRunId: readLastFinishedRunId(
        appAtomRegistry,
        environmentThreadDetails.stateAtom(target),
      ),
    });
}

export function EditSentMessageSheet({
  route,
}: StaticScreenProps<
  ThreadTarget & {
    readonly messageId: MessageId;
    readonly text: string;
    readonly lastFinishedRunId: RunId | null;
  }
>) {
  const { environmentId, threadId, messageId, lastFinishedRunId } = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [text, setText] = useState(route.params.text);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompt = text.trim();
  const close = () => navigation.goBack();

  const send = async () => {
    const invalid = editedMessageError(prompt, m);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    const draftKey = scopedThreadKey(environmentId, threadId);
    const edit = { text: prompt, attachments: [] };
    setSending(true);
    setError(null);
    // The rewind removes the message, so the edit is on disk first in case the app stops before the resend.
    const held = holdInFlightDraft(draftKey, environmentId, edit);
    // Closing the sheet does not stop a rewind, so a late failure keeps the text in the composer.
    const keepInComposer = async (failure: unknown) => {
      await held.restore(edit);
      Dialog.alert(
        errorDisplayMessage(failure, m) ?? gt`An error occurred.`,
        gt`Your unsaved edit was kept in the composer.`,
      );
    };
    const result = await editAndResendMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      commands: threadEnvironment,
      threadRef: { environmentId, threadId },
      messageId,
      lastFinishedRunId,
      text: prompt,
      runtimeMode: appAtomRegistry.get(composerDraftsAtom)[draftKey]?.runtimeMode,
      newCommandId: CommandId.make(uuidv4()),
      newMessageId: MessageId.make(uuidv4()),
      save: () =>
        flushComposerDrafts().catch(() => {
          throw new Error(gt`Could not save your edit, so it was not sent.`);
        }),
    }).catch((rewindError: unknown) => ({ rewindError }));
    const open = navigation.isFocused();
    setSending(false);
    if ("rewindError" in result) {
      if (open) {
        held.release();
        setError(errorDisplayMessage(result.rewindError, m) ?? gt`An error occurred.`);
      } else await keepInComposer(result.rewindError);
      return;
    }
    if (open) close();
    if (result.resendError !== undefined) {
      await keepInComposer(result.resendError);
      return;
    }
    held.release();
    // A failed write is tried again with the next save.
    await flushComposerDrafts().catch(() => undefined);
  };

  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Edit message`}
          {...(sending ? { onClose: close } : { onCancel: close })}
        />
      }
      footer={
        <View className="gap-3">
          {error === null ? null : (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {error}
            </Text>
          )}
          <Button
            fullWidth
            tone="primary"
            label={gt`Edit and resend`}
            disabled={prompt.length === 0}
            loading={sending}
            onPress={() => void send()}
          />
        </View>
      }
    >
      <Text className="text-sm text-foreground-muted">
        {sending ? (
          <T>You can close this. Your edit will still be sent.</T>
        ) : (
          <T>
            This replaces the message and removes later messages from the conversation. Your files
            stay unchanged.
          </T>
        )}
      </Text>
      <TextInput
        multiline
        autoFocus
        editable={!sending}
        accessibilityLabel={gt`Edit message`}
        value={text}
        scrollEnabled={false}
        textAlignVertical="top"
        className="min-h-32 rounded-xl bg-subtle px-4 py-3 text-base"
        onChangeText={(value) => {
          setText(value);
          setError(null);
        }}
      />
    </FitSheet>
  );
}
