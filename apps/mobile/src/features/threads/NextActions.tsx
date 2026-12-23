import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { questionKey, reconcileQuestionQueue } from "@t3tools/client-runtime/state/question-inbox";
import { questionEmphasis } from "@t3tools/client-runtime/project-work";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import { questionAttachmentDraftKey } from "../../state/question-attachments";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { questionInbox, useQuestionDrafts } from "../../state/questionInbox";
import { useAtomValue } from "@effect/atom-react";
import { orchestratorCatchUpLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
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
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useEnvironmentScope } from "../../state/session";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export function NextActions({
  threadRef,
  shell,
  previousVisit,
  canOperate,
  open,
  onOpenChange,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly shell: EnvironmentThreadShell;
  readonly previousVisit: string | null | undefined;
  readonly canOperate: boolean;
  readonly open: boolean;
  /** Null while this chat's own permission card comes first. */
  readonly onOpenChange: ((open: boolean) => void) | null;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const gt = useGT();
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const decisions = pending?.userInputs.filter((request) => request.decisionCard);
  const sources = useAtomValue(questionInbox.sources);
  const { entries } = useAtomValue(questionInbox.queue);
  // Kept here, not in the panel, so closing Decisions does not lose the question being answered.
  const [position, setPosition] = useState<QueuePosition>({ keys: [], current: null });
  const queue = open
    ? reconcileQuestionQueue(
        position,
        entries.map((entry) => entry.key),
      )
    : position;
  if (queue !== position) setPosition(queue);
  const other = sources.some(
    (source) =>
      source.id !== threadRef.threadId || source.environmentId !== threadRef.environmentId,
  );
  const isHost = isOrchestratorThreadId(threadRef.threadId);
  const showsToggle = onOpenChange !== null && (other || open);
  if (!isHost && !decisions?.length && !showsToggle) return null;
  return (
    <View className="shrink-0 gap-1 px-4 pb-2">
      {isHost ? <CatchUp shell={shell} previousVisit={previousVisit} /> : null}
      {showsToggle ? (
        <Button
          size="compact"
          tone="text"
          label={open ? gt`Close` : `${gt`Decisions`} · ${entries.length}`}
          onPress={() => onOpenChange(!open)}
        />
      ) : null}
      {open ? (
        <DecisionQueue queue={queue} onMove={setPosition} onInputFocusChange={onInputFocusChange} />
      ) : decisions?.length ? (
        <>
          <AppText className="text-xs text-foreground-muted">{gt`Next actions`}</AppText>
          <ScrollView
            style={{ maxHeight: 250 }}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-2"
          >
            {decisions.map((request) => (
              <QuestionAnswer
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

type QueuePosition = ReturnType<typeof reconcileQuestionQueue>;

function DecisionQueue({
  queue,
  onMove,
  onInputFocusChange,
}: {
  readonly queue: QueuePosition;
  readonly onMove: (position: QueuePosition) => void;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const { entries, loading } = useAtomValue(questionInbox.queue);
  const current = entries.find((entry) => entry.key === queue.current);
  if (!current)
    return (
      <AppText className="text-xs text-foreground-muted">
        {loading ? gt`Loading…` : gt`No pending questions.`}
      </AppText>
    );
  const environment = environments.find(
    (entry) => entry.environmentId === current.source.environmentId,
  )?.label;
  const project = projects.find(
    (item) =>
      item.environmentId === current.source.environmentId && item.id === current.source.projectId,
  );
  const index = queue.keys.indexOf(current.key);
  const move = (delta: number) =>
    onMove({
      keys: queue.keys,
      current: queue.keys[(index + delta + entries.length) % entries.length]!,
    });
  return (
    <View className="gap-1.5">
      <View className="flex-row flex-wrap items-center gap-1">
        <Button
          size="compact"
          tone="text"
          label={gt`Previous question`}
          disabled={entries.length < 2}
          onPress={() => move(-1)}
        />
        <AppText className="text-xs text-foreground-muted">{`${index + 1} / ${entries.length}`}</AppText>
        <Button
          size="compact"
          tone="text"
          label={gt`Skip for now`}
          disabled={entries.length < 2}
          onPress={() => move(1)}
        />
      </View>
      <ScrollView
        key={current.key}
        style={{ maxHeight: 250 }}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-2"
      >
        <AppText className="text-xs text-foreground-muted">
          {[
            environment ?? current.source.environmentId,
            project?.title ?? current.source.projectId,
            current.source.title,
          ].join(" · ")}
        </AppText>
        <QuestionAnswer
          threadRef={current.ref}
          request={current.request}
          onInputFocusChange={onInputFocusChange}
        />
      </ScrollView>
    </View>
  );
}

function AnswerAttachments({ target }: { target: string }) {
  const names = useAtomValue(composerDraftsAtom, (all) =>
    all[target]?.attachments.map((item) => item.name).join(" · "),
  );
  return names ? <AppText className="text-xs text-foreground-muted">{names}</AppText> : null;
}
export function QuestionAnswer({
  threadRef,
  request,
  canOperate = true,
  work = false,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  /** In a Work list: the asking sentence stands out, and a reply opens on request. */
  readonly work?: boolean;
  readonly canOperate?: boolean;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const [replying, setReplying] = useState<string | null>(null);
  const allowed = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const live = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "live";
  const state = useAtomValue(questionInbox.answerAtom(questionKey(threadRef, request)));
  const drafts = useQuestionDrafts(threadRef, request, state.drafts);
  const action = questionInbox.actions(threadRef, request, state, drafts);
  const card = request.decisionCard;
  const disabled =
    !allowed ||
    !canOperate ||
    !live ||
    state.status === "sending" ||
    request.responseCapability === "not_resumable";
  return (
    <View className={work ? "gap-2" : "gap-1 rounded-xl border border-border bg-card p-2"}>
      {request.questions.map((question) => {
        const draft = action.drafts[question.id];
        const custom = draft?.customAnswer ?? "";
        const header = !card && question.header !== question.question ? question.header : "";
        const multiline = question.initialAnswer !== undefined;
        const replyLabel = work ? gt`Your reply` : gt`Custom answer`;
        const showInput =
          !work ||
          replying === question.id ||
          custom.length > 0 ||
          (draft?.attachmentCount ?? 0) > 0;
        const asked = work ? questionEmphasis(question.question) : null;
        return (
          <View key={question.id} className="gap-1.5">
            {header ? <AppText className="text-xs text-foreground-muted">{header}</AppText> : null}
            {asked ? (
              <AppText className="text-foreground-muted">
                {asked.before}
                <AppText className="font-t3-medium text-foreground">{asked.ask}</AppText>
                {asked.after}
              </AppText>
            ) : (
              <AppText className="text-foreground font-t3-medium">{question.question}</AppText>
            )}
            {card?.links?.map(({ label, url }) => (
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
            <View className="flex-row flex-wrap items-center gap-1">
              {question.options.map(({ label, value = label, description, preview }) => {
                const selected = isPendingUserInputOptionSelected(question, draft, value);
                const title =
                  label === card?.recommended ? gt`${{ option: label }} (recommended)` : label;
                return (
                  <View key={value} className="gap-1.5">
                    <Button
                      size="compact"
                      tone={
                        selected || (!work && label === card?.recommended) ? "primary" : "secondary"
                      }
                      label={selected ? `✓ ${title}` : title}
                      disabled={disabled}
                      onPress={() => void action.choose(question, value)}
                    />
                    {description && description !== label ? (
                      <AppText className="text-xs text-foreground-muted">{description}</AppText>
                    ) : null}
                    {preview ? (
                      <AppText className="text-xs text-foreground-muted">{preview}</AppText>
                    ) : null}
                  </View>
                );
              })}
              {!showInput && question.allowCustomAnswer !== false ? (
                <Button
                  size="compact"
                  tone="text"
                  label={gt`Write a reply`}
                  disabled={disabled}
                  onPress={() => setReplying(question.id)}
                />
              ) : null}
            </View>
            <AnswerAttachments
              target={questionAttachmentDraftKey(
                threadRef.environmentId,
                threadRef.threadId,
                request.requestId,
                question.id,
              )}
            />
            {question.allowCustomAnswer !== false && showInput ? (
              <View className="flex-row flex-wrap items-center gap-1">
                <TextInput
                  accessibilityLabel={[header, replyLabel].filter(Boolean).join(" · ")}
                  multiline={multiline}
                  autoFocus={replying === question.id}
                  placeholder={replyLabel}
                  className="min-h-11 min-w-32 flex-1 rounded-md border border-border px-2 text-foreground"
                  value={custom}
                  onChangeText={(text) => action.edit(question, text)}
                  onFocus={() => onInputFocusChange?.(true)}
                  onBlur={() => onInputFocusChange?.(false)}
                  editable={!disabled}
                  onSubmitEditing={() => {
                    if (!multiline && action.direct && action.canSendCustom)
                      void action.send(false);
                  }}
                />
                {action.direct ? (
                  <Button
                    size="compact"
                    label={work ? gt({ context: "verb, sends a reply" })`Send` : gt`Send answer`}
                    disabled={disabled || !action.canSendCustom}
                    onPress={() => void action.send()}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
      <View className="flex-row flex-wrap items-center gap-1">
        {!action.direct ? (
          <Button
            size="compact"
            label={gt`Submit answers`}
            disabled={disabled || !action.answers}
            onPress={() => void action.send()}
          />
        ) : null}
        {request.dismissible ? (
          <Button
            size="compact"
            tone="text"
            label={gt`Dismiss`}
            disabled={disabled}
            onPress={() => void action.dismiss()}
          />
        ) : null}
      </View>
      {state.status === "failed" ? (
        <AppText className="text-foreground font-t3-medium">{gt`Failed to submit user input.`}</AppText>
      ) : null}
    </View>
  );
}
