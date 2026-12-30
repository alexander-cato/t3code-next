import { ThreadApproval } from "./ChildThreadApprovals";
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
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useGT, useMessages } from "gt-react-native";
import { type ComponentRef, type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import Animated, { type DerivedValue, useAnimatedStyle } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListSection } from "../../components/ui/ListSection";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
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
  maxHeight,
  onOpenChange,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly shell: EnvironmentThreadShell;
  readonly previousVisit: string | null | undefined;
  readonly canOperate: boolean;
  readonly open: boolean;
  /** The room between the header and whatever sits below the questions. */
  readonly maxHeight: DerivedValue<number>;
  /** Null while this chat's own permission card comes first. */
  readonly onOpenChange: ((open: boolean) => void) | null;
  readonly onInputFocusChange: (focused: boolean) => void;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const decisions = pending?.userInputs.filter((request) => request.decisionCard);
  const sources = useAtomValue(questionInbox.sources);
  const { entries } = useAtomValue(questionInbox.decisions);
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
  const catchUp = useCatchUp(shell, previousVisit);
  const heightStyle = useAnimatedStyle(() => ({ maxHeight: maxHeight.value }));
  if (open && onOpenChange !== null) {
    return (
      <Animated.View className="min-h-0 shrink px-4 pb-2" style={heightStyle}>
        <DecisionQueue
          queue={queue}
          onMove={setPosition}
          onClose={() => onOpenChange(false)}
          onInputFocusChange={onInputFocusChange}
        />
      </Animated.View>
    );
  }
  const showsToggle = onOpenChange !== null && other;
  if (!catchUp && !decisions?.length && !showsToggle) return null;
  return (
    <Animated.View className="min-h-0 shrink gap-2 px-4 pb-2" style={heightStyle}>
      {catchUp || showsToggle ? (
        <CatchUpStrip
          catchUp={catchUp}
          decisionCount={entries.length}
          onOpen={showsToggle ? () => onOpenChange(true) : null}
        />
      ) : null}
      {decisions?.length ? (
        <View className="min-h-0 shrink overflow-hidden rounded-[20px] border border-border bg-card-alt">
          <MoreBelowScrollView>
            {decisions.map((request, index) => (
              <View
                key={request.requestId}
                className={index > 0 ? "border-t border-border-subtle pt-4" : undefined}
              >
                <QuestionAnswer
                  threadRef={threadRef}
                  request={request}
                  canOperate={canOperate}
                  onInputFocusChange={onInputFocusChange}
                  bare
                />
              </View>
            ))}
          </MoreBelowScrollView>
        </View>
      ) : null}
    </Animated.View>
  );
}

/** One line over the transcript, on its own surface so the messages under it never show through. */
function CatchUpStrip({
  catchUp,
  decisionCount,
  onOpen,
}: {
  readonly catchUp: string | null;
  readonly decisionCount: number;
  readonly onOpen: (() => void) | null;
}) {
  const gt = useGT();
  const className =
    "min-h-[44px] max-w-full shrink-0 flex-row items-center gap-3 self-start rounded-[22px] border border-border bg-card-alt px-4 py-2";
  const text = catchUp ? (
    <AppText className="shrink text-xs text-foreground-muted">{catchUp}</AppText>
  ) : null;
  if (onOpen === null) return <View className={className}>{text}</View>;
  const decisions = `${gt({ context: "list of threads waiting on the user" })`Needs you`} · ${decisionCount}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={catchUp ? `${decisions}. ${catchUp}` : decisions}
      accessibilityState={{ expanded: false }}
      className={cn(className, "active:opacity-70")}
      onPress={onOpen}
    >
      {text}
      <View className="shrink-0 flex-row items-center gap-1.5">
        <AppText className="font-t3-medium text-sm text-primary-text">{decisions}</AppText>
        <SymbolView name="chevron.up" size={12} tintColorClassName="accent-primary-text" />
      </View>
    </Pressable>
  );
}

const MORE_BELOW_SLOP = 8;
const MORE_BELOW_FADE = 56;

/** Opens at its start, and fades out at the bottom edge for as long as there is more below. */
function MoreBelowScrollView({ children }: { readonly children: ReactNode }) {
  const { colors } = useControlTheme();
  const metrics = useRef({ offset: 0, height: 0, content: 0 });
  const [moreBelow, setMoreBelow] = useState(false);
  const measure = (change: Partial<typeof metrics.current>) => {
    const next = { ...metrics.current, ...change };
    metrics.current = next;
    setMoreBelow(next.height > 0 && next.content - next.height - next.offset > MORE_BELOW_SLOP);
  };
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const content = useRef<ComponentRef<typeof View>>(null);
  // The keyboard and a growing reply both resize the list, and could leave the field covered. With
  // a hardware keyboard only the focus event says where typing goes.
  const revealFocusedReply = () =>
    requestAnimationFrame(() => {
      const list = content.current;
      if (list === null) return;
      TextInput.State.currentlyFocusedInput()?.measureLayout(list, (_x, y, _width, height) => {
        const { height: visible, offset } = metrics.current;
        const covered = y + height + MORE_BELOW_FADE - visible - offset;
        if (covered > 0) scroll.current?.scrollTo({ y: offset + covered, animated: false });
      });
    });
  const fade = colors["--color-card-alt"];
  return (
    <View className="min-h-0 shrink">
      <ScrollView
        ref={scroll}
        className="min-h-0"
        style={{ flexGrow: 0, flexShrink: 1 }}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={64}
        onScroll={({ nativeEvent }) => measure({ offset: nativeEvent.contentOffset.y })}
        onLayout={({ nativeEvent }) => {
          measure({ height: nativeEvent.layout.height });
          revealFocusedReply();
        }}
        onContentSizeChange={(_, size) => {
          measure({ content: size });
          revealFocusedReply();
        }}
      >
        <View
          ref={content}
          collapsable={false}
          className="gap-4 px-4 pb-4 pt-3"
          onFocus={revealFocusedReply}
        >
          {children}
        </View>
      </ScrollView>
      {moreBelow ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="absolute inset-x-0 bottom-0 items-center justify-end pb-1"
          style={{ height: MORE_BELOW_FADE }}
        >
          <View className="absolute inset-0">
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id="more-below" x1="0%" y1="0%" x2="0%" y2="100%">
                  <Stop offset="0" stopColor={fade} stopOpacity={0} />
                  <Stop offset="0.8" stopColor={fade} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill="url(#more-below)" />
            </Svg>
          </View>
          <SymbolView name="chevron.down" size={14} tintColorClassName="accent-icon" />
        </View>
      ) : null}
    </View>
  );
}

function useCatchUp(shell: EnvironmentThreadShell, previousVisit: string | null | undefined) {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { ownerByThreadKey } = useOrchestratorArrangement();
  const messages = useMessages();
  const read = useEnvironmentScope(shell.environmentId, AuthOrchestrationReadScope);
  return read && isOrchestratorThreadId(shell.id)
    ? orchestratorCatchUpLabel(shell, threads, ownerByThreadKey, previousVisit, messages)
    : null;
}

type QueuePosition = ReturnType<typeof reconcileQuestionQueue>;

function DecisionQueue({
  queue,
  onMove,
  onClose,
  onInputFocusChange,
}: {
  readonly queue: QueuePosition;
  readonly onMove: (position: QueuePosition) => void;
  readonly onClose: () => void;
  readonly onInputFocusChange?: ((focused: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const { entries, loading } = useAtomValue(questionInbox.decisions);
  const current = entries.find((entry) => entry.key === queue.current);
  const source = current?.source;
  const environment = environments.find(
    (entry) => entry.environmentId === source?.environmentId,
  )?.label;
  const project = projects.find(
    (item) => item.environmentId === source?.environmentId && item.id === source.projectId,
  );
  const index = current ? queue.keys.indexOf(current.key) : 0;
  const move = (delta: number) =>
    onMove({
      keys: queue.keys,
      current: queue.keys[(index + delta + entries.length) % entries.length]!,
    });
  return (
    <View className="min-h-0 shrink overflow-hidden rounded-[20px] border border-border bg-card-alt">
      <View className="shrink-0 flex-row items-center border-b border-border-subtle py-1 pe-1 ps-4">
        <View accessible accessibilityRole="header" className="min-w-0 flex-1 py-1">
          <AppText className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
            {source
              ? source.title
              : gt({ context: "list of threads waiting on the user" })`Needs you`}
          </AppText>
          {source ? (
            <AppText className="text-xs text-foreground-muted" numberOfLines={1}>
              {[project?.title ?? source.projectId, environment ?? source.environmentId].join(
                " · ",
              )}
            </AppText>
          ) : null}
        </View>
        {entries.length > 1 ? (
          <>
            <ControlPill
              className="bg-transparent"
              accessibilityLabel={gt`Previous decision`}
              icon="chevron.left"
              onPress={() => move(-1)}
            />
            <AppText className="text-xs tabular-nums text-foreground-muted">
              {`${index + 1} / ${entries.length}`}
            </AppText>
            <ControlPill
              className="bg-transparent"
              accessibilityLabel={gt`Skip for now`}
              icon="chevron.right"
              onPress={() => move(1)}
            />
          </>
        ) : null}
        <ControlPill
          className="bg-transparent"
          accessibilityLabel={gt`Close`}
          icon="xmark"
          onPress={onClose}
        />
      </View>
      {current ? (
        <MoreBelowScrollView key={current.key}>
          {"approval" in current ? (
            <ThreadApproval
              heading={false}
              entry={{
                thread: current.ref,
                title: current.source.title,
                approval: current.approval,
              }}
            />
          ) : (
            <QuestionAnswer
              threadRef={current.ref}
              request={current.request}
              onInputFocusChange={onInputFocusChange}
              bare
            />
          )}
        </MoreBelowScrollView>
      ) : (
        <AppText className="px-4 py-3 text-sm text-foreground-muted">
          {loading ? gt`Loading…` : gt`No pending decisions.`}
        </AppText>
      )}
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
  bare = work,
  onInputFocusChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  /** In a Work list: the asking sentence stands out. */
  readonly work?: boolean;
  /** Its container already draws the card around it. */
  readonly bare?: boolean;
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
    <View className={bare ? "gap-3" : "gap-3 rounded-[20px] border border-border bg-card-alt p-4"}>
      {request.questions.map((question) => {
        const draft = action.drafts[question.id];
        const custom = draft?.customAnswer ?? "";
        const header = !card && question.header !== question.question ? question.header : "";
        const multiline = question.initialAnswer !== undefined;
        const replyLabel = gt`Your reply`;
        const canReply = question.allowCustomAnswer !== false;
        const showInput =
          replying === question.id || custom.length > 0 || (draft?.attachmentCount ?? 0) > 0;
        const asked = work ? questionEmphasis(question.question) : null;
        return (
          <View key={question.id} className="gap-2">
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
            {question.options.length > 0 || (canReply && !showInput) ? (
              <ListSection>
                {question.options.map(
                  ({ label, value = label, description, preview }, optionIndex) => {
                    const selected = isPendingUserInputOptionSelected(question, draft, value);
                    const recommended = label === card?.recommended;
                    return (
                      <AnswerRow
                        key={value}
                        first={optionIndex === 0}
                        label={recommended ? gt`${{ option: label }} (recommended)` : label}
                        details={[description === label ? undefined : description, preview]}
                        icon={selected ? "checkmark" : undefined}
                        prominent={recommended}
                        role={
                          action.direct ? "button" : question.multiSelect ? "checkbox" : "radio"
                        }
                        checked={action.direct ? undefined : selected}
                        disabled={disabled}
                        onPress={() => void action.choose(question, value)}
                      />
                    );
                  },
                )}
                {canReply && !showInput ? (
                  <AnswerRow
                    first={question.options.length === 0}
                    label={gt`Write a reply`}
                    icon="pencil"
                    role="button"
                    disabled={disabled}
                    onPress={() => setReplying(question.id)}
                  />
                ) : null}
              </ListSection>
            ) : null}
            <AnswerAttachments
              target={questionAttachmentDraftKey(
                threadRef.environmentId,
                threadRef.threadId,
                request.requestId,
                question.id,
              )}
            />
            {canReply && showInput ? (
              <View className="min-h-12 flex-row items-end rounded-[24px] border border-input-border bg-input ps-4">
                <TextInput
                  accessibilityLabel={[header, replyLabel].filter(Boolean).join(" · ")}
                  multiline
                  submitBehavior={multiline ? "newline" : "submit"}
                  autoFocus={replying === question.id}
                  placeholder={replyLabel}
                  className="max-h-32 min-h-11 min-w-0 flex-1 py-3 text-base text-foreground"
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
                  <View className="p-0.5">
                    <ControlPill
                      accessibilityLabel={gt`Send answer`}
                      icon="arrow.up"
                      variant="primary"
                      disabled={disabled || !action.canSendCustom}
                      onPress={() => void action.send()}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
      {!action.direct ? (
        <Button
          fullWidth
          tone="primary"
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
      {state.status === "failed" ? (
        <AppText accessibilityRole="alert" className="font-t3-medium text-danger-foreground">
          {gt`Failed to submit user input.`}
        </AppText>
      ) : null}
    </View>
  );
}

/** One full-width answer: tapping anywhere on it, its explanation included, chooses it. */
function AnswerRow({
  first,
  label,
  details = [],
  icon,
  prominent = false,
  role,
  checked,
  disabled,
  onPress,
}: {
  readonly first: boolean;
  readonly label: string;
  readonly details?: ReadonlyArray<string | undefined>;
  readonly icon?: "checkmark" | "pencil" | undefined;
  readonly prominent?: boolean;
  readonly role: "button" | "checkbox" | "radio";
  readonly checked?: boolean | undefined;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      className={cn(
        "min-h-12 flex-row items-center gap-3 px-4 py-3 active:bg-subtle",
        !first && "border-t border-border-subtle",
        disabled && "opacity-45",
      )}
      onPress={onPress}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <AppText
          textRole="body"
          className={cn("font-t3-medium", prominent ? "text-primary-text" : "text-foreground")}
        >
          {label}
        </AppText>
        {details.map((detail, index) =>
          detail ? (
            // oxlint-disable-next-line react/no-array-index-key -- fixed positions: explanation, preview
            <AppText key={index} textRole="footnote" className="text-foreground-secondary">
              {detail}
            </AppText>
          ) : null,
        )}
      </View>
      {icon ? <SymbolView name={icon} size={16} tintColorClassName="accent-primary-text" /> : null}
    </Pressable>
  );
}
