import { savedQueueEditDescription } from "@t3tools/client-runtime/queued-run-edit";
import {
  useSavedQueueEdit,
  settleSavedQueueEdit,
  restoreSavedRevision,
  useQueuedRunEdit,
} from "../../state/threadRun.ts";
import {
  composerDraftsAtom,
  composerDraftsReadyAtom,
  isEmptyComposerDraft,
} from "../../state/composerDrafts.ts";
import { useDraftAttachments, useDraftImportsPending } from "../../state/composerAttachments.ts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editActionDescription,
  editActionLabel,
  editAndResendMessage,
  sentMessageDraft,
  savedEditDescription,
  editRestoreHint,
  editRestoreLabel,
  type SentMessageEdit,
} from "@t3tools/client-runtime/state/sent-message-edit";
import { editedMessageError } from "@t3tools/client-runtime/state/thread-rewind";
import { CommandId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import {
  renderRoot,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  View,
  ViewController,
} from "nitro-ui-renderer";
import { useEffect, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sentEditRecovery } from "../../state/sentEditRecovery.ts";
import {
  sentMessageEditor,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";

interface SheetTarget extends SentMessageEdit {
  readonly session: number;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());
const isOpen = (session: number) => appAtomRegistry.get(sheetTargetAtom)?.session === session;

export function invalidateQueueEditTap() {
  sessions++;
}

/** Opening another editor invalidates an earlier tap, even if that editor has since closed. */
export function pendingQueueEditor() {
  const session = ++sessions;
  return () => session === sessions && appAtomRegistry.get(sheetTargetAtom) === null;
}

export function openEditSentMessageSheet(input: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly queuedRunId?: RunId;
  readonly text: string;
}): void {
  const target = {
    ...sentMessageEditor.open(input.threadRef, input.messageId, input.text, input.queuedRunId),
    session: ++sessions,
  };
  appAtomRegistry.set(sheetTargetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Edit message")),
    "",
    true,
    () => {},
    () => {
      if (isOpen(target.session)) appAtomRegistry.set(sheetTargetAtom, null);
    },
  );
}

function SheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <SheetContent key={target.session} target={target} />;
}

function SheetContent({ target }: { readonly target: SheetTarget }) {
  const { session } = target;
  const [actionAtom] = useState(() => sentMessageEditor.actionAtom(target));
  const action = useAtomValue(actionAtom);
  const [draft] = useState(() => sentMessageDraft(target.originalText, target.recoveredText));
  const busy = useRef(false);
  const theme = useTheme();
  const m = useMessages();
  const [text, setText] = useState(draft.text);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const disabled = sent || sending || !text.trim() || action.kind === "blocked";

  const close = () => {
    if (!isOpen(session)) return;
    appAtomRegistry.set(sheetTargetAtom, null);
    uikit().dismissSheet();
  };
  const send = async () => {
    if (!isOpen(session) || busy.current || disabled) return;
    const prompt = draft.restore(text);
    const invalid = editedMessageError(prompt, m);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    busy.current = true;
    if (
      !(await confirmAlert({
        title: m(editActionLabel(action)),
        message: m(editActionDescription(action)),
        confirmTitle: m(editActionLabel(action)),
        destructive: action.kind === "replace",
      })) ||
      !isOpen(session)
    ) {
      busy.current = false;
      return;
    }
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
      newCommandId: CommandId.make(randomUUID()),
      newMessageId: MessageId.make(randomUUID()),
      save: sentEditRecovery.save,
    }).catch((resendError: unknown) => ({ resendError }));
    busy.current = false;
    if (!isOpen(session)) return;
    setSending(false);
    if (result.resendError !== undefined) {
      setError(errorDisplayMessage(result.resendError, m) ?? m(msg("An error occurred.")));
    } else {
      // UIKit dismisses the top sheet, which may now be the command palette.
      setSent(true);
    }
  };

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.muted}>
        {m(
          sent
            ? msg("Edit saved")
            : sending
              ? msg("You can close this. Your edit will still be sent.")
              : editActionDescription(action),
        )}
      </Text>
      {target.attachmentNames.length ? (
        <Text fontSize={14} color={theme.muted}>
          {target.attachmentNames.join(" · ")}
        </Text>
      ) : null}
      <TextInput
        multiline
        defaultValue={draft.text}
        placeholder={m(msg("Edit message"))}
        onBeforeTextChange={(edit) => (sending || sent ? edit.text : edit.proposedText)}
        onTextChanged={(change) => {
          setText(change.text);
          setError(null);
        }}
        layout={{
          minHeight: 128,
          height: undefined,
          paddingTop: 12,
          paddingBottom: 12,
          paddingLeft: 14,
          paddingRight: 14,
          borderWidth: 1,
        }}
        style={{
          background: theme.inputBackground,
          cornerRadius: 16,
          borderColor: theme.inputBorder,
        }}
      />
      {error === null ? null : (
        <Text fontSize={14} lineHeight={20} color={theme.danger}>
          {error}
        </Text>
      )}
      {sent ? null : (
        <Button
          label={m(editActionLabel(action))}
          tone="primary"
          fullWidth
          loading={sending}
          disabled={disabled}
          onPress={() => void send()}
        />
      )}
      <Button
        label={sending || sent ? m(msg("Close")) : m(msg("Cancel"))}
        tone="text"
        fullWidth
        onPress={close}
      />
    </ScrollPage>
  );
}

export function SavedEditNotice({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const saved = useSavedQueueEdit(threadRef);
  return (
    <>
      <SavedRevision threadRef={threadRef} />
      {saved ? <SavedQueueEdit key={saved} threadRef={threadRef} draftKey={saved} /> : null}
    </>
  );
}

function SavedQueueEdit({
  threadRef,
  draftKey,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draftKey: string;
}) {
  const key = `${threadRef.environmentId}:${threadRef.threadId}`;
  const theme = useTheme();
  const m = useMessages();
  const text = useAtomValue(composerDraftsAtom, (drafts) => drafts[draftKey]?.text ?? "");
  const files = useDraftAttachments(draftKey);
  const busy = useDraftImportsPending(key);
  const ordinary = useDraftAttachments(key);
  const empty = useAtomValue(composerDraftsAtom, (drafts) => isEmptyComposerDraft(drafts[key]));
  const occupied = !empty || busy || ordinary.length > 0;
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = useAtomValue(composerDraftsReadyAtom);
  return (
    <View layout={{ gap: 4, padding: 8 }} style={{ background: theme.sheet, cornerRadius: 12 }}>
      <Text fontSize={14} color={theme.muted}>
        {m(
          failed
            ? editRestoreHint(occupied, true, missing, ready)
            : savedQueueEditDescription(occupied),
        )}
      </Text>
      <Text numberOfLines={2} fontSize={14} color={theme.muted}>
        {[sentMessageDraft(text).text, ...files.map((file) => file.name)].join(" · ")}
      </Text>
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Button
          tone="text"
          label={m(editRestoreLabel(missing))}
          disabled={occupied || restoring}
          onPress={async () => {
            setRestoring(true);
            setMissing([]);
            const restored = await settleSavedQueueEdit(threadRef, draftKey, "restore", {
              omitUnavailable: missing,
              onUnavailable: setMissing,
            }).catch(() => false);
            setFailed(!restored);
            setRestoring(false);
          }}
        />
        <Button
          tone="text"
          label={m(msg("Discard"))}
          disabled={restoring}
          onPress={() => void settleSavedQueueEdit(threadRef, draftKey, "discard")}
        />
      </View>
    </View>
  );
}

function SavedRevision({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  useEffect(() => sentMessageEditor.watchRecovery(threadRef), [threadRef]);
  const revision = useAtomValue(sentEditRecovery.pending, (rows) =>
    sentEditRecovery.forThread(rows, threadRef),
  );
  const key = `${threadRef.environmentId}:${threadRef.threadId}`;
  const empty = useAtomValue(composerDraftsAtom, (drafts) => isEmptyComposerDraft(drafts[key]));
  const editing = useQueuedRunEdit(threadRef);
  const pending = useDraftImportsPending(key);
  const files = useDraftAttachments(key);
  const [review, setReview] = useState<CommandId>();
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  const [missing, setMissing] = useState<readonly ChatAttachment[]>([]);
  const ready = useAtomValue(composerDraftsReadyAtom);
  if (!revision) return null;
  const expanded = review === revision.commandId;
  const occupied = !empty || pending || Boolean(editing) || files.length > 0;
  const text = [
    sentMessageDraft(revision.text).text,
    ...revision.attachments.map((file) => file.name),
  ].join("\n");
  return (
    <View layout={{ gap: 4, padding: 8 }} style={{ background: theme.sheet, cornerRadius: 12 }}>
      <Text fontSize={14} color={theme.muted}>
        {m(savedEditDescription(revision))}
      </Text>
      {expanded ? (
        <>
          <ScrollView layout={{ height: 108, flex: undefined }}>
            <ScrollViewContent>
              <Text fontSize={14}>{text}</Text>
            </ScrollViewContent>
          </ScrollView>
          {revision.state !== "awaitingReceipt" ? (
            <>
              <Text fontSize={14} color={theme.muted}>
                {m(editRestoreHint(occupied, failed, missing, ready))}
              </Text>
              <Button
                label={m(editRestoreLabel(missing))}
                tone="text"
                disabled={occupied || restoring}
                onPress={async () => {
                  setRestoring(true);
                  setMissing([]);
                  const restored = await restoreSavedRevision(revision, {
                    omitUnavailable: missing,
                    onUnavailable: setMissing,
                  });
                  setRestoring(false);
                  setFailed(!restored);
                  if (restored) setReview(undefined);
                }}
              />
            </>
          ) : null}
        </>
      ) : (
        <Text fontSize={14} numberOfLines={2} color={theme.muted}>
          {text}
        </Text>
      )}
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <Button
          label={m(expanded ? msg("Close") : msg("Review edit"))}
          tone="text"
          disabled={restoring}
          onPress={() => {
            setReview(expanded ? undefined : revision.commandId);
            setFailed(false);
            setMissing([]);
          }}
        />
        <Button label={m(msg("Copy edit"))} tone="text" onPress={() => copyText(text)} />
        <Button
          label={m(msg("Dismiss"))}
          tone="text"
          onPress={() => void sentEditRecovery.dismiss(revision).catch(() => {})}
        />
      </View>
    </View>
  );
}
