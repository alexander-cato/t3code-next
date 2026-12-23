import { environmentPresentations } from "../../state/environments.ts";
import { questionKey, reconcileQuestionQueue } from "@t3tools/client-runtime/state/question-inbox";
import { questionEmphasis } from "@t3tools/client-runtime/project-work";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import { questionInbox } from "../../state/questionInbox.ts";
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
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadShells,
  environmentThreadDetails,
} from "../../state/threads.ts";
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
  open,
  onOpenChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly decisions: ReadonlyArray<ThreadPendingUserInput>;
  readonly shell: EnvironmentThreadShell | null;
  readonly previousVisit: string | null | undefined;
  readonly canOperate: boolean;
  readonly open: boolean;
  /** Null while this chat's own permission card comes first. */
  readonly onOpenChange: ((open: boolean) => void) | null;
}) {
  const m = useMessages();
  const theme = useTheme();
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
  if (!isHost && decisions.length === 0 && !showsToggle) return null;
  return (
    <View layout={{ gap: 4 }}>
      {isHost && shell ? <CatchUp shell={shell} previousVisit={previousVisit} /> : null}
      {showsToggle ? (
        <Button
          compact
          tone="text"
          label={open ? m(msg("Close")) : `${m(msg("Decisions"))} · ${entries.length}`}
          onPress={() => onOpenChange(!open)}
        />
      ) : null}
      {open ? (
        <DecisionQueue queue={queue} onMove={setPosition} />
      ) : decisions?.length ? (
        <>
          <Text color={theme.secondary}>{m(msg("Next actions"))}</Text>
          <ScrollView layout={{ flex: undefined, maxHeight: 250 }}>
            <ScrollViewContent layout={{ gap: 6 }}>
              {decisions.map((request) => (
                <QuestionAnswer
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

type QueuePosition = ReturnType<typeof reconcileQuestionQueue>;

function DecisionQueue({
  queue,
  onMove,
}: {
  readonly queue: QueuePosition;
  readonly onMove: (position: QueuePosition) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const { entries, loading } = useAtomValue(questionInbox.queue);
  const current = entries.find((entry) => entry.key === queue.current);
  if (!current)
    return (
      <Text color={theme.secondary}>
        {loading ? m(msg("Loading…")) : m(msg("No pending questions."))}
      </Text>
    );
  const environment = environments.get(current.source.environmentId)?.entry.target.label;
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
    <View layout={{ gap: 6 }}>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
        <Button
          compact
          tone="text"
          label={m(msg("Previous question"))}
          disabled={entries.length < 2}
          onPress={() => move(-1)}
        />
        <Text color={theme.secondary}>{`${index + 1} / ${entries.length}`}</Text>
        <Button
          compact
          tone="text"
          label={m(msg("Skip for now"))}
          disabled={entries.length < 2}
          onPress={() => move(1)}
        />
      </View>
      <ScrollView key={current.key} layout={{ flex: undefined, maxHeight: 250 }}>
        <ScrollViewContent layout={{ gap: 6 }}>
          <Text color={theme.secondary}>
            {[
              environment ?? current.source.environmentId,
              project?.title ?? current.source.projectId,
              current.source.title,
            ].join(" · ")}
          </Text>
          <QuestionAnswer threadRef={current.ref} request={current.request} />
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

export function QuestionAnswer({
  threadRef,
  request,
  canOperate = true,
  work = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate?: boolean;
  /** In a Work list: the asking sentence stands out, and a reply opens on request. */
  readonly work?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [replying, setReplying] = useState<string | null>(null);
  // The field's ref runs again on later renders, so it takes the focus only once per press.
  const focusReply = useRef<string | null>(null);
  const allowed = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const live = useAtomValue(environmentThreadDetails.statusAtom(threadRef)) === "live";
  const state = useAtomValue(questionInbox.answerAtom(questionKey(threadRef, request)));
  const action = questionInbox.actions(threadRef, request, state);
  const card = request.decisionCard;
  const disabled =
    !allowed ||
    !canOperate ||
    !live ||
    state.status === "sending" ||
    request.responseCapability === "not_resumable";
  const content = (
    <>
      {request.questions.map((question) => {
        const draft = action.drafts[question.id];
        const custom = draft?.customAnswer ?? "";
        const header = !card && question.header !== question.question ? question.header : "";
        const multiline = question.initialAnswer !== undefined;
        const showInput = !work || replying === question.id || custom.length > 0;
        const asked = work ? questionEmphasis(question.question) : null;
        return (
          <View key={question.id} layout={{ gap: 6 }}>
            {header ? <Text color={theme.secondary}>{header}</Text> : null}
            {asked ? (
              <>
                {asked.before.trim() ? (
                  <Text color={theme.muted} numberOfLines={0}>
                    {asked.before.trim()}
                  </Text>
                ) : null}
                <Text color={theme.foreground} fontWeight="medium" numberOfLines={0}>
                  {asked.ask}
                </Text>
                {asked.after.trim() ? (
                  <Text color={theme.muted} numberOfLines={0}>
                    {asked.after.trim()}
                  </Text>
                ) : null}
              </>
            ) : (
              <Text color={theme.foreground}>{question.question}</Text>
            )}
            {card?.links?.map(({ label, url }) => (
              <MessageMarkdown
                key={url}
                threadRef={threadRef}
                text={`[${label.replace(/[[\]\\]/g, "\\$&")}](<${url.replace(/[<>]/g, encodeURIComponent)}>)`}
              />
            ))}
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
              {question.options.map(({ label, value = label, description, preview }) => {
                const selected = isPendingUserInputOptionSelected(question, draft, value);
                const title =
                  label === card?.recommended ? m(msg`${{ option: label }} (recommended)`) : label;
                return (
                  <View key={value} layout={{ gap: 6 }}>
                    <Button
                      compact
                      tone={
                        selected || (!work && label === card?.recommended) ? "primary" : "secondary"
                      }
                      label={selected ? `✓ ${title}` : title}
                      disabled={disabled}
                      onPress={() => void action.choose(question, value)}
                    />
                    {description && description !== label ? (
                      <Text color={theme.secondary}>{description}</Text>
                    ) : null}
                    {preview ? <Text color={theme.secondary}>{preview}</Text> : null}
                  </View>
                );
              })}
              {!showInput && question.allowCustomAnswer !== false ? (
                <Button
                  compact
                  tone="text"
                  label={m(msg("Write a reply"))}
                  disabled={disabled}
                  onPress={() => {
                    focusReply.current = question.id;
                    setReplying(question.id);
                  }}
                />
              ) : null}
            </View>
            {question.allowCustomAnswer !== false && showInput ? (
              <View
                layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}
              >
                <TextInput
                  key={multiline ? "multiline" : "single"}
                  ref={(input) => {
                    input?.setText(custom);
                    if (!input || focusReply.current !== question.id) return;
                    focusReply.current = null;
                    input.focus();
                  }}
                  onBeforeTextChange={(edit) => (disabled ? edit.text : edit.proposedText)}
                  multiline={multiline}
                  defaultValue={custom}
                  placeholder={work ? m(msg("Your reply")) : m(msg("Custom answer"))}
                  onTextChanged={(change) => action.edit(question, change.text)}
                  layout={{
                    flex: 1,
                    minWidth: 120,
                    height: multiline ? 96 : 44,
                    borderWidth: 1,
                    paddingLeft: 8,
                    paddingRight: 8,
                  }}
                  style={{
                    background: theme.inputBackground,
                    borderColor: theme.inputBorder,
                    cornerRadius: 8,
                  }}
                />
                {action.direct ? (
                  <Button
                    compact
                    label={
                      work
                        ? m(msg({ context: "verb, sends a reply" })`Send`)
                        : m(msg("Send answer"))
                    }
                    disabled={disabled || !custom.trim()}
                    onPress={() => void action.send()}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
        {!action.direct ? (
          <Button
            compact
            label={m(msg("Submit answers"))}
            disabled={disabled || !action.answers}
            onPress={() => void action.send()}
          />
        ) : null}
        {request.dismissible ? (
          <Button
            compact
            tone="text"
            label={m(msg("Dismiss"))}
            disabled={disabled}
            onPress={() => void action.dismiss()}
          />
        ) : null}
      </View>
      {state.status === "failed" ? (
        <Text color={theme.foreground}>{m(msg("Failed to submit user input."))}</Text>
      ) : null}
    </>
  );
  return work ? <View layout={{ gap: 10 }}>{content}</View> : <Card>{content}</Card>;
}
