import { ThreadApproval } from "./ChildThreadApprovals.tsx";
import { environmentPresentations } from "../../state/environments.ts";
import { questionKey, reconcileQuestionQueue } from "@t3tools/client-runtime/state/question-inbox";
import { questionEmphasis } from "@t3tools/client-runtime/project-work";
import { isPendingUserInputOptionSelected } from "@t3tools/client-runtime/state/pending-user-input";
import { questionInbox } from "../../state/questionInbox.ts";
import { useAtomValue } from "@effect/atom-react";
import { orchestratorCatchUpLabel } from "@t3tools/client-runtime/orchestrator-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { isOrchestratorThreadId } from "@t3tools/contracts/orchestrators";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useKeyboardInset,
  View,
} from "nitro-ui-renderer";
import type { TextInput as NativeTextInput, View as NativeView } from "nitro-ui-renderer/hybrids";
import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrators } from "../../state/orchestrators.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentProjects,
  environmentThreadShells,
  environmentThreadDetails,
} from "../../state/threads.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";
import { useScreenSize } from "./embedWidth.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { Card } from "./RequestCards.tsx";

const NOOP_SELECT = () => {};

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
  const theme = useTheme();
  const catchUp = useCatchUp(shell, previousVisit);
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
  if (open && onOpenChange !== null) {
    return <DecisionQueue queue={queue} onMove={setPosition} onClose={() => onOpenChange(false)} />;
  }
  const showsToggle = onOpenChange !== null && other;
  if (!catchUp && decisions.length === 0 && !showsToggle) return null;
  return (
    <View layout={{ gap: 8 }}>
      {catchUp || showsToggle ? (
        <CatchUpStrip
          catchUp={catchUp}
          decisionCount={entries.length}
          onOpen={showsToggle ? () => onOpenChange(true) : null}
        />
      ) : null}
      {decisions.length > 0 ? (
        <QuestionPanel composerShown>
          <MoreBelowScrollView>
            {decisions.map((request, index) => (
              <View key={request.requestId} layout={index > 0 ? { gap: 16 } : undefined}>
                {index > 0 ? <Divider color={theme.borderSubtle} /> : null}
                <QuestionAnswer
                  threadRef={threadRef}
                  request={request}
                  canOperate={canOperate}
                  bare
                />
              </View>
            ))}
          </MoreBelowScrollView>
        </QuestionPanel>
      ) : null}
    </View>
  );
}

function Divider(props: { readonly color: ReturnType<typeof useTheme>["border"] }) {
  return <View layout={{ height: 1 }} style={{ background: props.color }} />;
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
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const decisions = `${m(msg({ context: "list of threads waiting on the user" })`Needs you`)} · ${decisionCount}`;
  return (
    <View
      layout={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
        borderWidth: 1,
      }}
      style={{ background: theme.cardAlt, cornerRadius: 22, borderColor: theme.border }}
    >
      {catchUp ? (
        <Text
          fontSize={size("caption")}
          color={theme.muted}
          numberOfLines={0}
          layout={{ flexShrink: 1 }}
        >
          {catchUp}
        </Text>
      ) : null}
      {onOpen === null ? null : (
        <>
          <Text fontSize={size("footnote")} fontWeight="medium" color={theme.primaryText}>
            {decisions}
          </Text>
          <Icon name="chevron.up" size={12} color={theme.primaryText} />
          <MenuOverlay
            items={[]}
            onSelect={NOOP_SELECT}
            accessibilityTitle={catchUp ? `${decisions}. ${catchUp}` : decisions}
            onPress={onOpen}
          />
        </>
      )}
    </View>
  );
}

// The composer at its largest with its gutters, and the gap kept below the navigation bar.
const COMPOSER_RESERVE = 96;
const PANEL_GAP = 16;
const MIN_PANEL_HEIGHT = 160;
const MAX_PANEL_HEIGHT = 560;

/**
 * The card around questions, no taller than the room between the navigation bar and what sits
 * below it. Reads the insets here, so a moving bar or keyboard re-renders only this.
 */
function QuestionPanel(props: {
  /** The composer is still below, and the transcript has to stay readable above. */
  readonly composerShown?: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const { height } = useScreenSize();
  const insets = useSafeArea("top");
  const room = height - insets.top - useBottomInset() - useKeyboardInset() - PANEL_GAP;
  const available = props.composerShown
    ? Math.min(height * 0.4, room - COMPOSER_RESERVE)
    : Math.min(MAX_PANEL_HEIGHT, room);
  return (
    <View
      layout={{
        maxHeight: Math.max(MIN_PANEL_HEIGHT, available),
        flexShrink: 1,
        borderWidth: 1,
        overflow: "hidden",
      }}
      style={{ background: theme.cardAlt, cornerRadius: 20, borderColor: theme.border }}
    >
      {props.children}
    </View>
  );
}

const MORE_BELOW_SLOP = 8;

/** Lets a reply field tell the scroll view around it that it took the focus. */
const ReplyFieldContext = createContext<{
  readonly fields: Set<NativeTextInput>;
  readonly onFocus: () => void;
} | null>(null);

/** Opens at its start, and fades out at the bottom edge for as long as there is more below. */
function MoreBelowScrollView(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  const scroll = useRef<NativeView | null>(null);
  const content = useRef<NativeView | null>(null);
  const offset = useRef(0);
  const [moreBelow, setMoreBelow] = useState(false);
  const [fields] = useState(() => new Set<NativeTextInput>());
  // Scrolling to a focused field stops at its caret, which would leave the fade over the reply.
  const measure = useCallback(() => {
    if (scroll.current === null || content.current === null) return;
    const height = scroll.current.getFrame().height;
    setMoreBelow(
      height > 0 &&
        content.current.getFrame().height - height - offset.current > MORE_BELOW_SLOP &&
        ![...fields].some((field) => field.isFocused),
    );
  }, [fields]);
  const replyFields = useMemo(
    () => ({ fields, onFocus: () => void requestAnimationFrame(measure) }),
    [fields, measure],
  );
  // Focus reports no event either, so the keyboard coming or going measures again.
  useKeyboardInset();
  // Views here report no layout events, so read the frames once the commit has been laid out.
  useEffect(() => {
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  });
  return (
    <View layout={{ flexShrink: 1 }}>
      <ScrollView
        ref={(view) => {
          scroll.current = view;
        }}
        contentInsetAdjustmentBehavior="never"
        isNestedScrollingEnabled
        onScroll={(event) => {
          offset.current = event.contentOffset.y;
          measure();
        }}
        layout={{ flex: undefined, flexShrink: 1 }}
      >
        <ScrollViewContent
          ref={(view) => {
            content.current = view;
          }}
          layout={{ gap: 16, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 16 }}
        >
          <ReplyFieldContext value={replyFields}>{props.children}</ReplyFieldContext>
        </ScrollViewContent>
      </ScrollView>
      {moreBelow ? (
        <View
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 56,
            alignItems: "center",
            justifyContent: "flex-end",
            paddingBottom: 4,
          }}
          style={{
            background: {
              type: "linear-gradient",
              colors: [themeColorWithAlpha(theme.cardAlt, 0), theme.cardAlt],
              locations: [0, 0.8],
              start: { x: 0.5, y: 0 },
              end: { x: 0.5, y: 1 },
            },
          }}
        >
          <Icon name="chevron.down" size={14} color={theme.icon} />
        </View>
      ) : null}
    </View>
  );
}

function useCatchUp(
  shell: EnvironmentThreadShell | null,
  previousVisit: string | null | undefined,
): string | null {
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const { ownerByThreadKey } = useAtomValue(orchestrators.arrangementAtom);
  const m = useMessages();
  const read = useEnvironmentScope(shell?.environmentId ?? null, AuthOrchestrationReadScope);
  return shell !== null && read && isOrchestratorThreadId(shell.id)
    ? orchestratorCatchUpLabel(shell, threads, ownerByThreadKey, previousVisit, m)
    : null;
}

type QueuePosition = ReturnType<typeof reconcileQuestionQueue>;

function DecisionQueue({
  queue,
  onMove,
  onClose,
}: {
  readonly queue: QueuePosition;
  readonly onMove: (position: QueuePosition) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const { entries, loading } = useAtomValue(questionInbox.decisions);
  const current = entries.find((entry) => entry.key === queue.current);
  const source = current?.source;
  const environment = source && environments.get(source.environmentId)?.entry.target.label;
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
    <QuestionPanel>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 16,
          paddingRight: 4,
          paddingTop: 4,
          paddingBottom: 4,
        }}
      >
        <View layout={{ flex: 1, paddingTop: 4, paddingBottom: 4 }}>
          <Text
            fontSize={size("footnote")}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
          >
            {source
              ? source.title
              : m(msg({ context: "list of threads waiting on the user" })`Needs you`)}
          </Text>
          {source ? (
            <Text fontSize={size("caption")} color={theme.muted} numberOfLines={1}>
              {[project?.title ?? source.projectId, environment ?? source.environmentId].join(
                " · ",
              )}
            </Text>
          ) : null}
        </View>
        {entries.length > 1 ? (
          <>
            <HeaderButton
              label={m(msg("Previous decision"))}
              icon="chevron.left"
              onPress={() => move(-1)}
            />
            <Text fontSize={size("caption")} color={theme.muted}>
              {`${index + 1} / ${entries.length}`}
            </Text>
            <HeaderButton
              label={m(msg("Skip for now"))}
              icon="chevron.right"
              onPress={() => move(1)}
            />
          </>
        ) : null}
        <HeaderButton label={m(msg("Close"))} icon="xmark" onPress={onClose} />
      </View>
      <Divider color={theme.borderSubtle} />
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
            <QuestionAnswer threadRef={current.ref} request={current.request} bare />
          )}
        </MoreBelowScrollView>
      ) : (
        <Text
          fontSize={size("footnote")}
          color={theme.muted}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
        >
          {loading ? m(msg("Loading…")) : m(msg("No pending decisions."))}
        </Text>
      )}
    </QuestionPanel>
  );
}

function HeaderButton(props: {
  readonly label: string;
  readonly icon: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name={props.icon} size={16} color={theme.icon} />
      <MenuOverlay
        items={[]}
        onSelect={NOOP_SELECT}
        accessibilityTitle={props.label}
        onPress={props.onPress}
      />
    </View>
  );
}

export function QuestionAnswer({
  threadRef,
  request,
  canOperate = true,
  work = false,
  bare = work,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly canOperate?: boolean;
  /** In a Work list: the asking sentence stands out. */
  readonly work?: boolean;
  /** Its container already draws the card around it. */
  readonly bare?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [replying, setReplying] = useState<string | null>(null);
  // The field's ref runs again on later renders, so it takes the focus only once per press.
  const focusReply = useRef<string | null>(null);
  const replyFields = use(ReplyFieldContext);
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
        const canReply = question.allowCustomAnswer !== false;
        const showInput = replying === question.id || custom.length > 0;
        const asked = work ? questionEmphasis(question.question) : null;
        return (
          <View key={question.id} layout={{ gap: 8 }}>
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
              <Text color={theme.foreground} fontWeight="medium" numberOfLines={0}>
                {question.question}
              </Text>
            )}
            {card?.links?.map(({ label, url }) => (
              <MessageMarkdown
                key={url}
                threadRef={threadRef}
                text={`[${label.replace(/[[\]\\]/g, "\\$&")}](<${url.replace(/[<>]/g, encodeURIComponent)}>)`}
              />
            ))}
            {question.options.length > 0 || (canReply && !showInput) ? (
              <GroupedSection>
                {question.options.map(
                  ({ label, value = label, description, preview }, optionIndex) => {
                    const selected = isPendingUserInputOptionSelected(question, draft, value);
                    const recommended = label === card?.recommended;
                    return (
                      <AnswerRow
                        key={value}
                        first={optionIndex === 0}
                        label={recommended ? m(msg`${{ option: label }} (recommended)`) : label}
                        details={[description === label ? undefined : description, preview]}
                        icon={selected ? "checkmark" : undefined}
                        selected={action.direct ? undefined : selected}
                        prominent={recommended}
                        disabled={disabled}
                        onPress={() => void action.choose(question, value)}
                      />
                    );
                  },
                )}
                {canReply && !showInput ? (
                  <AnswerRow
                    first={question.options.length === 0}
                    label={m(msg("Write a reply"))}
                    icon="pencil"
                    disabled={disabled}
                    onPress={() => {
                      focusReply.current = question.id;
                      setReplying(question.id);
                    }}
                  />
                ) : null}
              </GroupedSection>
            ) : null}
            {canReply && showInput ? (
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "flex-end",
                  minHeight: 48,
                  borderWidth: 1,
                }}
                style={{
                  background: theme.inputBackground,
                  borderColor: theme.inputBorder,
                  cornerRadius: 24,
                }}
              >
                <TextInput
                  ref={(input) => {
                    if (!input) return;
                    input.setText(custom);
                    replyFields?.fields.add(input);
                    if (focusReply.current === question.id) {
                      focusReply.current = null;
                      input.focus();
                      replyFields?.onFocus();
                    }
                    return () => void replyFields?.fields.delete(input);
                  }}
                  onBeforeTextChange={(edit) => (disabled ? edit.text : edit.proposedText)}
                  multiline
                  defaultValue={custom}
                  placeholder={m(msg("Your reply"))}
                  onTextChanged={(change) => action.edit(question, change.text)}
                  layout={{
                    flex: 1,
                    height: undefined,
                    minHeight: 46,
                    maxHeight: 128,
                    paddingLeft: 16,
                    paddingRight: 8,
                    paddingTop: 12,
                    paddingBottom: 12,
                  }}
                />
                {action.direct ? (
                  <SendAnswerButton
                    disabled={disabled || !custom.trim()}
                    onPress={() => void action.send()}
                  />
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
      {state.status === "failed" ? (
        <Text color={theme.danger}>{m(msg("Failed to submit user input."))}</Text>
      ) : null}
    </>
  );
  return bare ? <View layout={{ gap: 12 }}>{content}</View> : <Card>{content}</Card>;
}

function SendAnswerButton(props: { readonly disabled: boolean; readonly onPress: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{ width: 40, height: 40, margin: 3, alignItems: "center", justifyContent: "center" }}
      style={{
        background: props.disabled ? theme.subtleStrong : theme.primary,
        cornerRadius: 20,
      }}
    >
      <Icon
        name="arrow.up"
        size={16}
        color={props.disabled ? theme.iconSubtle : theme.primaryForeground}
      />
      {props.disabled ? null : (
        <MenuOverlay
          items={[]}
          onSelect={NOOP_SELECT}
          accessibilityTitle={m(msg("Send answer"))}
          onPress={props.onPress}
        />
      )}
    </View>
  );
}

/** One full-width answer: tapping anywhere on it, its explanation included, chooses it. */
function AnswerRow(props: {
  readonly first: boolean;
  readonly label: string;
  readonly details?: ReadonlyArray<string | undefined>;
  readonly icon?: "checkmark" | "pencil" | undefined;
  /** Undefined when a tap answers at once, so there is no selection to announce. */
  readonly selected?: boolean | undefined;
  readonly prominent?: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const details = (props.details ?? []).filter((detail) => detail !== undefined && detail !== "");
  const title = [props.label, ...details].join(", ");
  return (
    <View>
      {props.first ? null : <Divider color={theme.borderSubtle} />}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 48,
          gap: 12,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
        }}
        style={{ opacity: props.disabled ? 0.45 : 1 }}
      >
        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={size("body")}
            fontWeight="medium"
            color={props.prominent ? theme.primaryText : theme.foreground}
            numberOfLines={0}
          >
            {props.label}
          </Text>
          {details.map((detail) => (
            <Text
              key={detail}
              fontSize={size("footnote")}
              color={theme.secondary}
              numberOfLines={0}
            >
              {detail}
            </Text>
          ))}
        </View>
        {props.icon ? <Icon name={props.icon} size={16} color={theme.primaryText} /> : null}
        {props.disabled ? null : (
          <MenuOverlay
            items={[]}
            onSelect={NOOP_SELECT}
            accessibilityTitle={
              props.selected === undefined
                ? title
                : props.selected
                  ? m(msg`${{ title }} (selected)`)
                  : m(msg`${{ title }} (not selected)`)
            }
            onPress={props.onPress}
          />
        )}
      </View>
    </View>
  );
}
