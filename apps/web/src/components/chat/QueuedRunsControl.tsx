import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
  type QueuedThreadRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import { collectModelMentionsOutsideCodeBlocks } from "@t3tools/client-runtime/composer-model-mentions";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { isHeldCorrection } from "@t3tools/shared/sentMessageEdit";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment as ContractChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import { parseGoalCommand } from "@t3tools/contracts/orchestrationV2";
import {
  isEditableQueuedMessage,
  resolveUserMessagePresentation,
  messageActivityLabel,
} from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Clock3Icon,
  MessagesSquareIcon,
  PencilIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useAssetUrls } from "../../assets/assetUrls";
import { threadEnvironment } from "../../state/threads";
import { useQuietThreadProjection } from "../../state/entities";
import { useThreadTitle } from "../../state/threadTitles";
import { messageSenderReference, threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { trimMessageText } from "@t3tools/shared/model";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { Button, InlineButton } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { GuestMessageName } from "./guestMessageStyle";
import { ModelMentionChip } from "./ModelMentionChip";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { FoldedMessageHeader } from "./TimelineUserMessageRow";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";

export interface EditQueuedRunRequest {
  readonly reviewCorrection?: boolean;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}

// A longer queue shows its first messages and a button that shows the rest.
const QUEUE_VISIBLE_ROWS = 3;
export interface QueuedRunsControlHandle {
  steerNext: (repeat: boolean) => boolean;
  editLatest: (repeat: boolean) => boolean;
}

type ThreadQueueProjection = Parameters<typeof deriveThreadQueueWorkflowState>[0];

function queuedImageResources(projection: ThreadQueueProjection | undefined) {
  if (!projection) return [];
  return deriveThreadQueueWorkflowState(projection).queuedRuns.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      isImageAttachment(attachment)
        ? [{ _tag: "attachment" as const, attachmentId: attachment.id }]
        : [],
    ),
  );
}

export function QueuedRunsControl({
  ref,
  ...props
}: {
  readonly ref?: Ref<QueuedRunsControlHandle>;
  readonly canOperateThread: boolean;
  readonly steerShortcut?: KeybindingShortcut | null;
  readonly editShortcutLabel?: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly optimisticMessages: ReadonlyArray<
    Pick<ChatMessage, "id" | "inputIntent" | "text" | "attachments">
  >;
  readonly editorSlot?: ReactNode;
  readonly editingRunId: RunId | null;
  readonly isSavingEdit?: boolean;
  /** Set while something else holds the composer, such as an open question. */
  readonly workspaceMissing?: boolean;
  readonly editBlockedReason: string | null;
  readonly separateEditor?: boolean;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const steerShortcutLabel = props.steerShortcut ? formatShortcutLabel(props.steerShortcut) : null;
  const steerShortcutKeyParts = props.steerShortcut
    ? formatShortcutKeyParts(props.steerShortcut)
    : null;
  const projection = useQuietThreadProjection(
    scopeThreadRef(props.environmentId, props.threadId),
  )?.projection;
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const mayMutate = () =>
    canOperate && readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const [showAll, setShowAll] = useState(false);
  const queueListId = useId();
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const steerInFlightRef = useRef(false);
  // Run-only acknowledgements can resurrect pending rows after cancellation or startup.
  const acknowledgedMessageIds = new Set((projection?.messages ?? []).map((message) => message.id));
  const queuedImageAttachmentResources = queuedImageResources(projection);
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const queued = workflow?.queuedRuns ?? [];
  const retry = workflow?.queueRetry;
  const canRetry = useEnvironmentScope(
    retry ? props.environmentId : null,
    AuthOrchestrationOperateScope,
  );
  const activeRun = workflow?.activeRun ?? null;
  const canSendRun = ({
    startsOwnTurn,
    stopBlocksPromotion,
    waitsForTurnStart,
  }: Pick<QueuedThreadRun, "startsOwnTurn" | "stopBlocksPromotion" | "waitsForTurnStart">) =>
    canOperate &&
    !props.workspaceMissing &&
    (workflow?.canSendNow === true ||
      (workflow?.canPromoteToSteer === true &&
        !stopBlocksPromotion &&
        !waitsForTurnStart &&
        (!startsOwnTurn || workflow.promoteSkipsCompaction === true)));
  const queuedImageUrlById = new Map(
    queuedImageAttachmentUrls.flatMap((url, index) => {
      const resource = queuedImageAttachmentResources[index];
      return url && resource ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const optimisticQueued = props.optimisticMessages.filter(
    (message) => message.inputIntent === "queued_turn" && !acknowledgedMessageIds.has(message.id),
  );
  const items = [
    ...queued.map(({ run, text, attachments, context, message }, serverIndex) => ({
      key: run.id,
      message,
      runId: run.id,
      messageId: run.userMessageId,
      startsOwnTurn: queued[serverIndex]!.startsOwnTurn,
      stopBlocksPromotion: queued[serverIndex]!.stopBlocksPromotion,
      waitsForTurnStart: queued[serverIndex]!.waitsForTurnStart,
      sendNotice: queued[serverIndex]!.sendNotice,
      serverIndex,
      text,
      editable:
        message !== undefined && context?.guest === undefined && isEditableQueuedMessage(message),
      hideBootstrap:
        context?.guest === undefined &&
        message?.context?.guest === undefined &&
        attachments.length > 0,
      attachments,
      thumbnails: attachments.filter(isImageAttachment).map<ChatImageAttachment>((attachment) => {
        const previewUrl = queuedImageUrlById.get(attachment.id);
        return {
          ...attachment,
          type: "image",
          ...(previewUrl ? { previewUrl } : {}),
        };
      }),
      pending: false,
    })),
    ...optimisticQueued.map((message) => ({
      key: message.id,
      message: undefined,
      runId: null,
      messageId: null,
      startsOwnTurn: false,
      stopBlocksPromotion: false,
      waitsForTurnStart: false,
      sendNotice: undefined,
      serverIndex: null,
      text: message.text,
      editable: true,
      hideBootstrap: (message.attachments?.length ?? 0) > 0,
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: (message.attachments ?? []).filter(isImageAttachment),
      pending: true,
    })),
  ];

  const sendQueuedMessage = async (queuedRunId: RunId) => {
    const entry = queued.find(({ run }) => run.id === queuedRunId);
    if (
      !entry ||
      props.editingRunId === queuedRunId ||
      !mayMutate() ||
      !canSendRun(entry) ||
      steerInFlightRef.current
    )
      return;
    steerInFlightRef.current = true;
    setBusyRunId(queuedRunId);
    const result = workflow?.canSendNow
      ? await resume({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, runId: queuedRunId },
        })
      : activeRun !== null
        ? await promote({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, queuedRunId, targetRunId: activeRun.id },
          })
        : null;
    steerInFlightRef.current = false;
    setBusyRunId(null);
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: messages(msg("Could not send queued message")),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, messages) ?? error.message)
            : messages(msg("An error occurred.")),
      });
    }
  };

  useImperativeHandle(ref, () => ({
    steerNext(repeat) {
      const next = queued[0];
      if (!next) return optimisticQueued.length > 0;
      // Keep the chord whenever a queued head exists, even if blocked or being edited,
      // so it cannot fall through to submit the composer draft or insert a line break.
      if (!mayMutate() || next.run.id === props.editingRunId || !canSendRun(next)) {
        return true;
      }
      if (!repeat && busyRunId === null) void sendQueuedMessage(next.run.id);
      return true;
    },
    // Leave the key to caret navigation while editing.
    editLatest(repeat) {
      const latest = queued.at(-1);
      if (
        !mayMutate() ||
        !latest?.message ||
        latest.context?.guest !== undefined ||
        !isEditableQueuedMessage(latest.message) ||
        props.editingRunId !== null ||
        props.isSavingEdit === true ||
        props.editBlockedReason !== null ||
        busyRunId !== null
      ) {
        return false;
      }
      if (!repeat) {
        setShowAll(true);
        props.onEditQueuedRun({
          ...(isHeldCorrection(latest.run, latest.message) ? { reviewCorrection: true } : {}),
          runId: latest.run.id,
          messageId: latest.run.userMessageId,
          text: latest.text,
          attachments: latest.attachments,
        });
      }
      return true;
    },
  }));

  if (items.length === 0) return null;

  const remove = async (runId: RunId) => {
    if (!mayMutate() || props.editingRunId === runId) return;
    setBusyRunId(runId);
    await cancel({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId },
    });
    setBusyRunId(null);
  };

  const collapsible = items.length > QUEUE_VISIBLE_ROWS;
  const visibleItems =
    collapsible && !showAll
      ? items.filter(
          (item, index) =>
            index < QUEUE_VISIBLE_ROWS - 1 ||
            (item.runId !== null && item.runId === props.editingRunId),
        )
      : items;

  const move = async (runId: RunId, beforeRunId: RunId | null, expand: boolean) => {
    if (expand) setShowAll(true);
    setBusyRunId(runId);
    const result = await reorder({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, runId, beforeRunId },
    });
    setBusyRunId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          messages(msg("An error occurred.")),
      });
    }
  };

  return (
    <section
      aria-label={gt`${plural(
        { count: items.length },
        {
          one: part`${{ count: items.length }} queued message`,
          other: part`${{ count: items.length }} queued messages`,
        },
      )}`}
      data-thread-queue="true"
      // Anchors the sr-only live region; unanchored, it escapes the timeline scroller and makes the chat column scroll.
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-4"
    >
      <span className="sr-only" aria-live="polite">
        {gt`${plural(
          { count: items.length },
          {
            one: part`${{ count: items.length }} queued`,
            other: part`${{ count: items.length }} queued`,
          },
        )}`}
      </span>
      {workflow?.correctionReview ? (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          {workflow.correctionReview}
        </p>
      ) : null}
      {retry && canRetry && activeRun ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p className="min-w-0 flex-1 basis-56 text-xs text-muted-foreground">
            {gt`Retrying sends queued messages without restarting the cancelled turn.`}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={props.workspaceMissing || busyRunId !== null}
            onClick={async () => {
              if (props.workspaceMissing || steerInFlightRef.current) return;
              steerInFlightRef.current = true;
              setBusyRunId(activeRun.id);
              const result = await resume({ environmentId: props.environmentId, input: retry });
              steerInFlightRef.current = false;
              setBusyRunId(null);
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                toastManager.add({
                  type: "error",
                  title: messages(msg("Could not send queued message")),
                });
              }
            }}
          >
            {gt`Retry queue`}
          </Button>
        </div>
      ) : null}
      <ol className="flex flex-col items-end gap-3" id={queueListId}>
        {visibleItems.map((item, index) => {
          const position = items[index] === item ? index : items.indexOf(item);
          const previewText =
            item.hideBootstrap && isAttachmentOnlyBootstrapPrompt(item.text)
              ? ""
              : trimMessageText(
                  composerFileLinksToPlainText(
                    replaceComposerContextReferences(item.text, (reference) => reference.label),
                  ),
                );
          const activity =
            item.message &&
            messageActivityLabel(resolveUserMessagePresentation(item.message).attribution);
          const lastCollapsedRow = collapsible && !showAll && index === visibleItems.length - 1;
          const isEditing = item.runId !== null && item.runId === props.editingRunId;
          const edit =
            canOperate &&
            item.editable &&
            props.editingRunId === null &&
            props.isSavingEdit !== true &&
            busyRunId === null &&
            props.editBlockedReason === null &&
            item.runId !== null &&
            item.messageId !== null
              ? () => {
                  if (!mayMutate() || item.runId === null || item.messageId === null) return;
                  props.onEditQueuedRun({
                    ...(item.serverIndex !== null &&
                    isHeldCorrection(queued[item.serverIndex]!.run, item.message)
                      ? { reviewCorrection: true }
                      : {}),
                    runId: item.runId,
                    messageId: item.messageId,
                    text: item.text,
                    attachments: item.attachments,
                  });
                }
              : undefined;
          // The server decides on the agent's text, and a goal command can stop the turn.
          const sentText = { text: item.message?.text ?? item.text, attachments: item.attachments };
          const movesCommandFirst = isSlashCommand(sentText) && parseGoalCommand(sentText) === null;
          return (
            <li
              key={item.key}
              aria-label={gt`Queued message ${{ position: position + 1 }} of ${{ total: items.length }}, not sent`}
              aria-posinset={position + 1}
              aria-setsize={items.length}
              aria-current={isEditing ? "true" : undefined}
              className={cn(
                "group/queued flex w-full flex-col gap-1",
                activity || (!item.message && !item.pending) ? "items-start" : "items-end",
              )}
            >
              <QueuedMessage
                environmentId={props.environmentId}
                message={item.message}
                unresolved={!item.message && !item.pending}
                previewText={previewText}
                thumbnails={item.thumbnails}
                onEdit={edit}
                editorSlot={isEditing ? props.editorSlot : undefined}
                isEditing={isEditing}
                timestampFormat={props.timestampFormat}
                onOpenThread={props.onOpenThread}
                onImageExpand={props.onImageExpand}
              >
                {props.canOperateThread &&
                item.serverIndex !== null &&
                queued.length > 1 &&
                !isEditing ? (
                  <span className="flex opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
                    {queuedRunMoves(queued, item.serverIndex, messages).map(
                      ({ id, title, beforeRunId }) => (
                        <SharedTooltipTrigger
                          key={id}
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={title}
                              disabled={busyRunId !== null || beforeRunId === undefined}
                              onClick={() => {
                                if (item.runId === null || beforeRunId === undefined) return;
                                void move(
                                  item.runId,
                                  beforeRunId,
                                  id === "moveDown" && lastCollapsedRow,
                                );
                              }}
                            />
                          }
                          label={title}
                        >
                          {id === "moveUp" ? <ChevronUpIcon /> : <ChevronDownIcon />}
                        </SharedTooltipTrigger>
                      ),
                    )}
                  </span>
                ) : null}
                {canSendRun(item) && !isEditing ? (
                  <>
                    <SharedTooltipTrigger
                      render={<span className="flex shrink-0" />}
                      label={
                        item.serverIndex === 0 && steerShortcutLabel
                          ? workflow?.canSendNow
                            ? gt`Start a turn with this message (${{ shortcut: steerShortcutLabel }})`
                            : workflow?.promoteSkipsCompaction
                              ? gt`Skip compaction and send this message (${{ shortcut: steerShortcutLabel }})`
                              : movesCommandFirst
                                ? gt`Move this command to the front of the queue (${{ shortcut: steerShortcutLabel }})`
                                : gt`Send into the current turn (${{ shortcut: steerShortcutLabel }})`
                          : workflow?.canSendNow
                            ? gt`Start a turn with this message`
                            : workflow?.promoteSkipsCompaction
                              ? gt`Skip compaction and send this message`
                              : movesCommandFirst
                                ? gt`Move this command to the front of the queue`
                                : gt`Send into the current turn`
                      }
                    >
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={item.runId === null || busyRunId !== null}
                        onClick={() => {
                          if (item.runId !== null) {
                            void sendQueuedMessage(item.runId);
                          }
                        }}
                      >
                        <ArrowUpIcon />
                        <T>Send now</T>
                        {item.serverIndex === 0 && steerShortcutKeyParts ? (
                          <span aria-hidden className="inline-flex pointer-coarse:hidden">
                            <KbdGroup>
                              {steerShortcutKeyParts.map((part, index) => (
                                <Kbd
                                  key={index === steerShortcutKeyParts.length - 1 ? "key" : part}
                                >
                                  {part === "Enter" ? "\u21b5" : part}
                                </Kbd>
                              ))}
                            </KbdGroup>
                          </span>
                        ) : null}
                      </Button>
                    </SharedTooltipTrigger>
                  </>
                ) : null}
                {item.pending ? (
                  <span className="flex items-center gap-1 px-1">
                    <Clock3Icon aria-hidden className="size-3" />
                    <T>Saving</T>
                  </span>
                ) : null}
                {isEditing ? (
                  <>
                    {!props.editorSlot ? (
                      <span className="px-1 text-foreground">
                        <T>Editing in the composer</T>
                      </span>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Cancel editing queued message`}
                      disabled={props.isSavingEdit === true}
                      onClick={props.onCancelEdit}
                    >
                      <T>Cancel</T>
                    </Button>
                  </>
                ) : !canOperate ? null : (
                  <>
                    {/* The span keeps the tooltip, and its reason, on a disabled button. */}
                    <SharedTooltipTrigger
                      render={<span className="flex shrink-0" />}
                      label={
                        props.editBlockedReason ??
                        (props.separateEditor
                          ? gt`Edit queued message`
                          : item.serverIndex === queued.length - 1 && props.editShortcutLabel
                            ? gt`Edit in the composer (${{ shortcut: props.editShortcutLabel }})`
                            : gt`Edit in the composer`)
                      }
                    >
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        aria-label={gt`Edit queued message`}
                        disabled={!edit}
                        onClick={edit}
                      >
                        <PencilIcon />
                        <T>Edit</T>
                      </Button>
                    </SharedTooltipTrigger>
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Remove queued message`}
                          disabled={item.runId === null || busyRunId !== null}
                          onClick={() => {
                            if (item.runId !== null) void remove(item.runId);
                          }}
                        />
                      }
                      label={
                        <>
                          <T>Remove from queue</T>
                        </>
                      }
                    >
                      <XIcon />
                    </SharedTooltipTrigger>
                  </>
                )}
              </QueuedMessage>
              {item.sendNotice && !isEditing ? (
                <p role="status" className="px-2 text-xs text-muted-foreground">
                  {messages(item.sendNotice)}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      {collapsible ? (
        <div className="self-end pe-1 text-xs pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5">
          <InlineButton
            tone="muted"
            aria-expanded={showAll}
            aria-controls={queueListId}
            // Keep the composer focused; keyboard activation still works.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll
              ? gt`Show fewer`
              : gt`${plural(
                  { count: items.length },
                  {
                    one: part`Show all ${{ count: items.length }} queued`,
                    other: part`Show all ${{ count: items.length }} queued`,
                  },
                )}`}
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                showAll && "rotate-180",
              )}
            />
          </InlineButton>
        </div>
      ) : null}
    </section>
  );
}

type QueuedRunMessage = NonNullable<ThreadQueueProjection["messages"][number]>;

function QueuedMessageText(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly onEdit: (() => void) | undefined;
}) {
  const { text, onEdit } = props;
  const gt = useGT();
  const chips: Array<{ start: number; end: number; node: ReactNode }> = [];
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    chips.push({ start, end, node: <AssistantCitationChip key={start} citation={citation} /> });
  }
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={mention.start}
          environmentId={props.environmentId}
          instanceId={mention.instanceId}
          model={mention.model}
          source={mention.source}
        />
      ),
    });
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const chip of chips.toSorted((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    parts.push(text.slice(cursor, chip.start), chip.node);
    cursor = chip.end;
  }
  if (onEdit && cursor === 0) {
    return (
      <button
        type="button"
        aria-description={gt`Edit in the composer`}
        className="cursor-pointer select-text text-start whitespace-pre-wrap wrap-anywhere"
        dir={markdownProseDirection(text)}
        onClick={(event) => {
          if (event.detail && event.currentTarget.ownerDocument.getSelection()?.type === "Range")
            return;
          onEdit();
        }}
      >
        {text}
      </button>
    );
  }
  parts.push(text.slice(cursor));
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(prose)}>
      {parts}
    </p>
  );
}

/** A queued turn wears its sent form's attribution; only the dashed edge and controls differ. */
function QueuedMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage | undefined;
  readonly unresolved: boolean;
  readonly previewText: string;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly onEdit: (() => void) | undefined;
  readonly editorSlot: ReactNode;
  readonly isEditing: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
  readonly children: ReactNode;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const presentation = props.message ? resolveUserMessagePresentation(props.message) : null;
  const attribution = presentation?.attribution ?? null;
  const scheduledTaskId = presentation?.scheduledTaskId;
  const sender =
    attribution === "agent" && props.message ? messageSenderReference(props.message) : null;
  const senderRef = sender === null ? null : threadReferenceRef(sender, props.environmentId);
  const [expanded, setExpanded] = useState(false);
  const senderTitle = useThreadTitle(senderRef, props.environmentId) || sender?.title?.trim();
  const summaryText =
    messageActivityLabel(attribution) !== null
      ? assistantCitationsToPlainText(props.previewText).trim()
      : "";
  const fold =
    attribution === "automation"
      ? {
          icon: CalendarClockIcon,
          label: gt`Automation`,
          fitLabel: true,
          summary: summaryText.split(/\r?\n/, 1)[0] ?? "",
        }
      : attribution === "agent" || attribution === "t3code"
        ? {
            icon: MessagesSquareIcon,
            label:
              attribution === "t3code"
                ? gt`Sent by CCode`
                : senderTitle ||
                  gt({ context: "fallback name of the agent that sent a message" })`Agent`,
            fitLabel: !senderTitle,
            summary: summaryText.split(/\r?\n/).find((line) => line.trim()) ?? "",
          }
        : null;
  const bodyVisible = fold === null || expanded;

  if (props.editorSlot) {
    return (
      <>
        {props.editorSlot}
        <div className="flex items-center pe-1">{props.children}</div>
      </>
    );
  }

  return (
    <>
      {presentation?.guestName === undefined ? null : (
        <GuestMessageName name={presentation.guestName} />
      )}
      {/* Dashed and unfilled: a turn that has not been sent yet. */}
      <div
        className={cn(
          "flex min-w-0 flex-col text-sm",
          fold || props.unresolved
            ? "w-full"
            : "max-w-[80%] rounded-2xl border border-dashed px-3 py-2",
          props.isEditing
            ? "border-primary/60 text-foreground"
            : attribution === "guest"
              ? "border-guest/50 text-muted-foreground"
              : "border-muted-foreground/40 text-muted-foreground",
        )}
      >
        {fold ? (
          <FoldedMessageHeader
            environmentId={props.environmentId}
            scheduledTaskId={scheduledTaskId}
            icon={fold.icon}
            label={fold.label}
            fitLabel={fold.fitLabel}
            summary={fold.summary}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            openLabel={
              senderRef === null
                ? undefined
                : trigger(
                    (intent) =>
                      props.onOpenThread(senderRef.threadId, senderRef.environmentId, intent),
                    { panel: senderRef.environmentId === props.environmentId },
                  )
            }
          />
        ) : null}
        {bodyVisible ? (
          <div
            className={cn(
              "flex flex-col gap-2",
              fold !== null && "max-h-96 overflow-auto px-3 pb-2",
            )}
          >
            {props.thumbnails.length > 0 ? (
              <span className="flex flex-wrap items-center gap-1">
                {props.thumbnails.map((thumbnail) => (
                  <button
                    key={thumbnail.id}
                    type="button"
                    aria-label={gt`Preview ${{ name: thumbnail.name }}`}
                    disabled={!thumbnail.previewUrl}
                    className="size-8 overflow-hidden rounded-md border border-border/70 bg-background enabled:cursor-zoom-in"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const preview = buildExpandedImagePreview(props.thumbnails, thumbnail.id);
                      if (preview) props.onImageExpand(preview);
                    }}
                  >
                    {thumbnail.previewUrl ? (
                      <img
                        src={thumbnail.previewUrl}
                        alt={thumbnail.name}
                        className="size-full object-cover"
                      />
                    ) : (
                      <span aria-label={thumbnail.name} className="block size-full bg-muted/60" />
                    )}
                  </button>
                ))}
              </span>
            ) : null}
            {/* In full, like a sent turn: a queued message is read before it is sent. */}
            {props.previewText ? (
              <QueuedMessageText
                text={props.previewText}
                environmentId={props.environmentId}
                onEdit={props.onEdit}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-0.5 pe-1 text-xs text-muted-foreground">
        {props.message ? (
          <span className="me-1 flex items-center gap-2 px-1 opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/queued:opacity-100">
            {scheduledTaskId ? (
              <InlineButton
                tone="muted"
                render={
                  <Link
                    to="/settings/scheduled-tasks"
                    search={{ environmentId: props.environmentId, taskId: scheduledTaskId }}
                  />
                }
              >
                <T>Open automation</T>
              </InlineButton>
            ) : null}
            <TimelineRowTimestamp
              createdAt={DateTime.formatIso(props.message.createdAt)}
              timestampFormat={props.timestampFormat}
              alwaysVisible
            />
          </span>
        ) : null}
        {props.children}
      </div>
    </>
  );
}
