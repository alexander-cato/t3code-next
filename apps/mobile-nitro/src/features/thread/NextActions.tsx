import { useAtomValue } from "@effect/atom-react";
import { orchestratorCatchUpLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  AuthOrchestrationReadScope,
  isOrchestratorThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { dismissUserInput, submitUserInput } from "../../state/threadRequests.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { Card } from "./RequestCards.tsx";

export function NextActions({
  threadRef,
  decisions,
  shell,
  previousVisit,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decisions: ReadonlyArray<ThreadPendingUserInput>;
  readonly shell: EnvironmentThreadShell | null;
  readonly previousVisit: string | null | undefined;
  readonly canOperate: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const isHost = isOrchestratorThreadId(threadRef.threadId);
  if (!isHost && decisions.length === 0) return null;
  return (
    <View layout={{ gap: 4 }}>
      {isHost && shell ? <CatchUp shell={shell} previousVisit={previousVisit} /> : null}
      {decisions.length > 0 ? (
        <>
          <Text color={theme.secondary} fontSize={12} fontWeight="medium">
            {m(msg("Next actions"))}
          </Text>
          <ScrollView layout={{ flex: undefined, maxHeight: 250 }}>
            <ScrollViewContent layout={{ gap: 6 }}>
              {decisions.map((request) => (
                <Decision
                  key={request.requestId}
                  threadRef={threadRef}
                  request={request}
                  canOperate={canOperate}
                />
              ))}
            </ScrollViewContent>
          </ScrollView>
        </>
      ) : null}
    </View>
  );
}

function CatchUp({
  shell,
  previousVisit,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly previousVisit: string | null | undefined;
}) {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { ownerByThreadKey } = useAtomValue(orchestrators.arrangementAtom);
  const m = useMessages();
  const theme = useTheme();
  const read = useEnvironmentScope(shell.environmentId, AuthOrchestrationReadScope);
  if (!read) return null;
  const label = orchestratorCatchUpLabel(shell, threads, ownerByThreadKey, previousVisit, m);
  return label ? (
    <Text color={theme.secondary} fontSize={12}>
      {label}
    </Text>
  ) : null;
}

function Decision({
  threadRef,
  request,
  canOperate,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [custom, setCustom] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const question = request.questions[0];
  const card = request.decisionCard;
  if (!question || !card) return null;
  const send = async (answer?: string) => {
    if (!canOperate || sending) return;
    setSending(true);
    const result =
      answer === undefined
        ? await dismissUserInput(threadRef, request)
        : await submitUserInput(threadRef, request, { [question.id]: answer });
    if (result?._tag !== "Success") setSending(false);
  };
  const disabled = sending || !canOperate;
  return (
    <Card>
      <Text fontWeight="medium" color={theme.foreground}>
        {question.question}
      </Text>
      {card.links?.map(({ label, url }) => (
        <MessageMarkdown
          key={url}
          threadRef={threadRef}
          text={`[${label.replace(/[[\]\\]/g, "\\$&")}](<${url.replace(/[<>]/g, encodeURIComponent)}>)`}
        />
      ))}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
        {question.options.map(({ label }) => (
          <Button
            key={label}
            compact
            tone={label === card.recommended ? "primary" : "secondary"}
            label={label === card.recommended ? m(msg`${{ option: label }} (recommended)`) : label}
            disabled={disabled}
            onPress={() => void send(label)}
          />
        ))}
        <Button
          compact
          tone="text"
          disabled={disabled}
          onPress={() => setCustom(custom === null ? "" : null)}
          label={m(msg("Other…"))}
        />
        <Button
          compact
          tone="text"
          disabled={disabled}
          onPress={() => void send()}
          label={m(msg("Dismiss"))}
        />
      </View>
      {custom !== null ? (
        <>
          <TextInput
            defaultValue={custom}
            placeholder={m(msg("Custom answer"))}
            onTextChanged={(change) => setCustom(change.text)}
            layout={{ height: 44, borderWidth: 1, paddingLeft: 8, paddingRight: 8 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 8,
            }}
          />
          <Button
            compact
            disabled={disabled || !custom.trim()}
            onPress={() => void send(custom.trim())}
            label={m(msg("Send answer"))}
          />
        </>
      ) : null}
    </Card>
  );
}
