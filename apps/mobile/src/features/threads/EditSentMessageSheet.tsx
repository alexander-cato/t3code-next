import { savedQueueEditDescription } from "@t3tools/client-runtime/queued-run-edit";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  useSavedQueueEdit,
  restoreSavedQueueEdit,
  getQueuedRunEdit,
  useQueuedRunEdit,
} from "../../state/queued-run-edit";
import { hasComposerDraftOperations } from "../../state/composerDraftOperations";
import {
  clearComposerDraft,
  useComposerDraft,
  restoreEditDraft,
  waitForComposerDraftsLoaded,
  composerDraftsLoadedAtom,
} from "../../state/use-composer-drafts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editActionDescription,
  editActionLabel,
  editAndResendMessage,
  sentMessageDraft,
  savedEditDescription,
  draftFromRevision,
  editRestoreHint,
  editRestoreLabel,
  type SentMessageEdit,
} from "@t3tools/client-runtime/state/sent-message-edit";
import {
  editedMessageError,
  NO_EDITABLE_MESSAGES,
} from "@t3tools/client-runtime/state/thread-rewind";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react-native";
import { createContext, use, useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import {
  writeComposerContextClipboard,
  restoreHostFiles,
} from "../../lib/composerContextClipboard";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  environmentThreadDetails,
  sentMessageEditor,
  threadEnvironment,
} from "../../state/threads";
import { sentEditRecovery } from "../../state/sentEditRecovery";

const noEditableMessages = Atom.make(NO_EDITABLE_MESSAGES);

/** The thread whose sent messages can be edited now, or null while the screen rules it out. */
export const EditableThreadContext = createContext<ScopedThreadRef | null>(null);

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
    navigation.navigate(
      "EditSentMessage",
      sentMessageEditor.open(target, message.id, message.text),
    );
}

export function EditSentMessageSheet({ route }: StaticScreenProps<SentMessageEdit>) {
  const target = route.params;
  const [actionAtom] = useState(() => sentMessageEditor.actionAtom(target));
  const action = useAtomValue(actionAtom);
  const [draft] = useState(() => sentMessageDraft(target.originalText, target.recoveredText));
  const busy = useRef(false);
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [text, setText] = useState(draft.text);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const disabled = sent || sending || !text.trim() || action.kind === "blocked";
  const close = () => navigation.goBack();

  const send = async (prompt: string) => {
    if (!navigation.isFocused() || busy.current || disabled) return;
    busy.current = true;
    setSending(true);
    setError(null);
    const result = await editAndResendMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      commands: threadEnvironment,
      edit: target,
      actionAtom,
      action,
      creationSource: "mobile",
      text: prompt,
      newCommandId: CommandId.make(uuidv4()),
      newMessageId: MessageId.make(uuidv4()),
      save: sentEditRecovery.save,
    }).catch((resendError: unknown) => ({ resendError }));
    busy.current = false;
    setSending(false);
    if (result.resendError !== undefined) {
      setError(errorDisplayMessage(result.resendError, m) ?? gt`An error occurred.`);
      return;
    }
    setSent(true);
    if (navigation.isFocused()) close();
  };

  const review = () => {
    if (busy.current || disabled) return;
    const prompt = draft.restore(text);
    const invalid = editedMessageError(prompt, m);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    busy.current = true;
    void Dialog.confirm({
      title: m(editActionLabel(action)),
      message: m(editActionDescription(action)),
      confirmText: m(editActionLabel(action)),
      destructive: action.kind === "replace",
      onCancel: () => {
        busy.current = false;
      },
      onConfirm: () => {
        busy.current = false;
        void send(prompt);
      },
    });
  };

  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Edit message`}
          {...(sending || sent ? { onClose: close } : { onCancel: close })}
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
            label={sent ? gt`Edit saved` : m(editActionLabel(action))}
            disabled={disabled}
            loading={sending}
            onPress={review}
          />
        </View>
      }
    >
      <Text className="text-sm text-foreground-muted">
        {sending ? (
          <T>You can close this. Your edit will still be sent.</T>
        ) : (
          m(editActionDescription(action))
        )}
      </Text>
      {target.attachmentNames.length ? (
        <Text className="text-sm text-foreground-muted">{target.attachmentNames.join(" · ")}</Text>
      ) : null}
      <TextInput
        multiline
        autoFocus
        editable={!sending && !sent}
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

export function SavedEditNotice({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const threadKey = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const saved = useSavedQueueEdit(threadKey);
  return (
    <>
      <SavedRevision threadRef={threadRef} />
      {saved ? <SavedQueueEdit key={saved} threadKey={threadKey} draftKey={saved} /> : null}
    </>
  );
}

function SavedQueueEdit({
  threadKey,
  draftKey,
}: {
  readonly threadKey: string;
  readonly draftKey: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const draft = useComposerDraft(draftKey);
  const [failed, setFailed] = useState(false);
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const ready = useAtomValue(composerDraftsLoadedAtom);
  const [restoring, setRestoring] = useState(false);
  const ordinary = useComposerDraft(threadKey);
  const occupied = Boolean(
    ordinary.text || ordinary.attachments.length || ordinary.context?.records.length,
  );
  return (
    <View className="gap-1 rounded-xl bg-subtle px-3 py-2">
      <Text className="text-sm">
        {m(
          failed
            ? editRestoreHint(occupied, true, missing, ready)
            : savedQueueEditDescription(occupied),
        )}
      </Text>
      <Text numberOfLines={2} className="text-sm text-foreground-muted">
        {[
          sentMessageDraft(draft.text).text,
          ...[...(draft.queuedAttachments ?? []), ...draft.attachments].map((file) => file.name),
        ].join(" · ")}
      </Text>
      <View className="flex-row gap-2">
        <Button
          size="compact"
          tone="text"
          label={m(editRestoreLabel(missing))}
          disabled={occupied || restoring}
          onPress={async () => {
            setRestoring(true);
            setMissing([]);
            setFailed(
              !(await restoreSavedQueueEdit(threadKey, draftKey, {
                omitUnavailable: missing,
                onUnavailable: setMissing,
              }).catch(() => false)),
            );
            setRestoring(false);
          }}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Discard`}
          disabled={restoring}
          onPress={() => clearComposerDraft(draftKey)}
        />
      </View>
    </View>
  );
}

function SavedRevision({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Watch durable edits and remote delivery receipts while this thread is mounted.
  useEffect(() => sentMessageEditor.watchRecovery(threadRef), [threadRef]);
  const revision = useAtomValue(sentEditRecovery.pending, (rows) =>
    sentEditRecovery.forThread(rows, threadRef),
  );
  const key = scopedThreadKey(threadRef.environmentId, threadRef.threadId);
  const ordinary = useComposerDraft(key);
  const editing = useQueuedRunEdit(key);
  const [review, setReview] = useState<CommandId>();
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const ready = useAtomValue(composerDraftsLoadedAtom);
  if (!revision) return null;
  const expanded = review === revision.commandId;
  const occupied = Boolean(
    editing || ordinary.text || ordinary.attachments.length || ordinary.context?.records.length,
  );
  const restore = async () => {
    setRestoring(true);
    setMissing([]);
    const restored = await sentEditRecovery.restore(revision, async (current) => {
      await waitForComposerDraftsLoaded();
      if (!current()) return false;
      return restoreHostFiles(
        threadRef.environmentId,
        revision.attachments,
        (attachments, unavailable) =>
          current() &&
          !getQueuedRunEdit(key) &&
          !hasComposerDraftOperations(key) &&
          restoreEditDraft(key, { ...draftFromRevision(revision, unavailable), attachments }),
        { omitUnavailable: missing, onUnavailable: setMissing },
      );
    });
    setRestoring(false);
    setFailed(!restored);
    if (restored) setReview(undefined);
  };
  const text = [
    sentMessageDraft(revision.text).text,
    ...revision.attachments.map((file) => file.name),
  ].join("\n");
  return (
    <View className="gap-1 rounded-xl bg-subtle px-3 py-2">
      <Text className="text-sm">{m(savedEditDescription(revision))}</Text>
      {expanded ? (
        <>
          <ScrollView className="max-h-36">
            <Text selectable className="text-sm text-foreground-muted">
              {text}
            </Text>
          </ScrollView>
          {revision.state !== "awaitingReceipt" ? (
            <>
              <Text className="text-sm">
                {m(editRestoreHint(occupied, failed, missing, ready))}
              </Text>
              <Button
                size="compact"
                tone="text"
                label={m(editRestoreLabel(missing))}
                disabled={occupied || restoring}
                onPress={restore}
              />
            </>
          ) : null}
        </>
      ) : (
        <Text numberOfLines={2} className="text-sm text-foreground-muted">
          {text}
        </Text>
      )}
      <View className="flex-row gap-2">
        <Button
          size="compact"
          tone="text"
          label={expanded ? gt`Close` : gt`Review edit`}
          disabled={restoring}
          onPress={() => {
            setReview(expanded ? undefined : revision.commandId);
            setFailed(false);
            setMissing([]);
          }}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Copy edit`}
          onPress={() => {
            if (revision.context)
              void writeComposerContextClipboard(revision.text, {
                version: 1,
                source: {
                  environmentId: threadRef.environmentId,
                  messageId: revision.guard.sourceMessageId,
                },
                records: revision.context.records,
              });
            else copyTextWithHaptic(revision.text);
          }}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Dismiss`}
          onPress={() => void sentEditRecovery.dismiss(revision).catch(() => {})}
        />
      </View>
    </View>
  );
}
