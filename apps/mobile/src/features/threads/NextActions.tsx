import { useAtomValue } from "@effect/atom-react";
import { orchestratorCatchUpLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { useEnvironmentScope } from "../../state/session";
import {
  AuthOrchestrationReadScope,
  isOrchestratorThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, TextInput, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useOrchestratorArrangement } from "../../state/orchestrators";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function NextActions({
  threadRef,
  shell,
  previousVisit,
  canOperate,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly shell: EnvironmentThreadShell;
  readonly previousVisit: string | null | undefined;
  readonly canOperate: boolean;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const decisions = pending?.userInputs.filter((request) => request.decisionCard);
  const isHost = isOrchestratorThreadId(threadRef.threadId);
  if (!isHost && !decisions?.length) return null;
  return (
    <View className="shrink-0 gap-1 px-4 pb-2">
      {isHost ? <CatchUp shell={shell} previousVisit={previousVisit} /> : null}
      {decisions?.length ? (
        <>
          <AppText className="font-t3-medium text-foreground-muted text-xs">{gt`Next actions`}</AppText>
          <ScrollView
            style={{ maxHeight: 250 }}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            contentContainerClassName="gap-2"
          >
            {decisions.map((request) => (
              <Decision
                key={request.requestId}
                threadRef={threadRef}
                request={request}
                canOperate={canOperate}
                onInputFocusChange={onInputFocusChange}
              />
            ))}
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
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const messages = useMessages();
  const read = useEnvironmentScope(shell.environmentId, AuthOrchestrationReadScope);
  if (!read) return null;
  const label = orchestratorCatchUpLabel(shell, threads, ownerByThreadKey, previousVisit, messages);
  return label ? <AppText className="text-foreground-muted text-xs">{label}</AppText> : null;
}

function Decision({
  threadRef,
  request,
  canOperate,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const [custom, setCustom] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput);
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput);
  const openThread = useOpenLinkedThread();
  const question = request.questions[0];
  const card = request.decisionCard;
  if (!question || !card) return null;
  const target = {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, requestId: request.requestId },
  };
  const send = async (answer?: string) => {
    if (!canOperate || sending) return;
    setSending(true);
    const result =
      answer === undefined
        ? await dismiss(target)
        : await respond({
            ...target,
            input: { ...target.input, answers: { [question.id]: answer } },
          });
    if (result._tag === "Failure") setSending(false);
  };
  const disabled = sending || !canOperate;
  return (
    <View className="gap-1 rounded-xl border border-border bg-card p-2">
      <AppText className="font-t3-medium text-foreground">{question.question}</AppText>
      {card.links?.map(({ label, url }) => (
        <AppText
          key={url}
          accessibilityRole="link"
          className="text-primary-text"
          onPress={() => {
            const link = parseThreadLinkHref(url);
            if (link)
              openThread({
                environmentId: link.environmentId ?? threadRef.environmentId,
                threadId: link.threadId,
              });
            else void tryOpenExternalUrl(url);
          }}
        >
          {label}
        </AppText>
      ))}
      <View className="flex-row flex-wrap gap-1">
        {question.options.map(({ label }) => (
          <Button
            key={label}
            size="compact"
            tone={label === card.recommended ? "primary" : "secondary"}
            label={label === card.recommended ? gt`${{ option: label }} (recommended)` : label}
            disabled={disabled}
            onPress={() => void send(label)}
          />
        ))}
        <Button
          size="compact"
          tone="text"
          disabled={disabled}
          onPress={() => setCustom(custom === null ? "" : null)}
          label={gt`Other…`}
        />
        <Button
          size="compact"
          tone="text"
          disabled={disabled}
          onPress={() => void send()}
          label={gt`Dismiss`}
        />
      </View>
      {custom !== null ? (
        <View className="gap-1">
          <TextInput
            accessibilityLabel={gt`Custom answer`}
            className="min-h-10 rounded-md border border-border px-2 text-foreground"
            value={custom}
            onChangeText={setCustom}
            onFocus={() => onInputFocusChange(true)}
            onBlur={() => onInputFocusChange(false)}
            editable={!disabled}
          />
          <Button
            size="compact"
            disabled={disabled || !custom.trim()}
            onPress={() => void send(custom.trim())}
            label={gt`Send answer`}
          />
        </View>
      ) : null}
    </View>
  );
}
