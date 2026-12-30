import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  editAndResendMessage,
  editedMessageError,
  readLastFinishedRunId,
} from "@t3tools/client-runtime/state/thread-rewind";
import { CommandId, MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { renderRoot, Text, TextInput, ViewController } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { flushComposerDrafts, saveUnsentMessage } from "../../state/composerDrafts.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { recoverComposerText } from "./Composer.tsx";

interface SheetTarget {
  readonly session: number;
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
  readonly text: string;
  readonly lastFinishedRunId: RunId | null;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());
const isOpen = (session: number) => appAtomRegistry.get(sheetTargetAtom)?.session === session;

/** apps/mobile's EditSentMessageSheet: replaces a sent message and what came after it. */
export function openEditSentMessageSheet(
  input: Omit<SheetTarget, "session" | "lastFinishedRunId">,
): void {
  const target = {
    ...input,
    session: ++sessions,
    lastFinishedRunId: readLastFinishedRunId(
      appAtomRegistry,
      environmentThreadDetails.stateAtom(input.threadRef),
    ),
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
  const { messageId, session, threadRef } = target;
  const theme = useTheme();
  const m = useMessages();
  const [text, setText] = useState(target.text);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prompt = text.trim();

  const close = () => {
    if (!isOpen(session)) return;
    appAtomRegistry.set(sheetTargetAtom, null);
    uikit().dismissSheet();
  };
  const send = async () => {
    const invalid = editedMessageError(prompt, m);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    // Closing the sheet does not stop a rewind, so a late failure keeps the text in the composer.
    const keepInComposer = (failure: unknown) => {
      recoverComposerText(threadRef, prompt);
      return showAlert(
        errorDisplayMessage(failure, m) ?? m(msg("An error occurred.")),
        m(msg("Your unsaved edit was kept in the composer.")),
      );
    };
    const fail = (failure: unknown) => {
      if (isOpen(session))
        setError(errorDisplayMessage(failure, m) ?? m(msg("An error occurred.")));
      else void keepInComposer(failure);
    };
    setSending(true);
    setError(null);
    // The rewind removes the message, so the edit is on disk first in case the app stops before the resend.
    let release = () => {};
    const result = await editAndResendMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      commands: threadEnvironment,
      threadRef,
      messageId,
      lastFinishedRunId: target.lastFinishedRunId,
      text: prompt,
      runtimeMode: appAtomRegistry.get(composerSettingsAtom(threadRef)).runtimeMode,
      newCommandId: CommandId.make(randomUUID()),
      newMessageId: MessageId.make(randomUUID()),
      save: async () => {
        const saved = await saveUnsentMessage(
          `${threadRef.environmentId}:${threadRef.threadId}`,
          prompt,
        );
        if (saved === null)
          throw new Error(m(msg("Could not save your edit, so it was not sent.")));
        release = saved;
      },
    }).catch((rewindError: unknown) => ({ rewindError }));
    setSending(false);
    if ("rewindError" in result) {
      fail(result.rewindError);
    } else if (result.resendError === undefined) {
      close();
    } else {
      // UIKit drops an alert shown while the sheet closes, so the sheet closes after it.
      void keepInComposer(result.resendError).then(close);
    }
    release();
    await flushComposerDrafts();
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
          sending
            ? msg("You can close this. Your edit will still be sent.")
            : msg(
                "This replaces the message and removes later messages from the conversation. Your files stay unchanged.",
              ),
        )}
      </Text>
      <TextInput
        multiline
        defaultValue={target.text}
        placeholder={m(msg("Edit message"))}
        onBeforeTextChange={(edit) => (sending ? edit.text : edit.proposedText)}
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
      <Button
        label={m(msg("Edit and resend"))}
        tone="primary"
        fullWidth
        loading={sending}
        disabled={prompt.length === 0}
        onPress={() => void send()}
      />
      <Button
        label={sending ? m(msg("Close")) : m(msg("Cancel"))}
        tone="text"
        fullWidth
        onPress={close}
      />
    </ScrollPage>
  );
}
