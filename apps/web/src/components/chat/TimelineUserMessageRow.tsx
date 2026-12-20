import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import { copySnapshot as copySnapshotToClipboard } from "./copySnapshot";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { findRevealRef } from "./markdownFindContext";
import {
  type EnvironmentId,
  isOrchestratorThreadId,
  type EnvironmentMachineKind,
  isThreadMoveMessage,
  type MessageId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  messageActivityLabel,
  resolveUserMessagePresentation,
  splitUserMessageFileQuotes,
} from "@t3tools/client-runtime/user-message";
import { Link } from "@tanstack/react-router";
import { SideThreadsOpenContext, useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentLabel, useEnvironmentMachine } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { memo, use, useState, type ReactNode } from "react";
import {
  createMessageAttachmentPreviewProjector,
  selectMessageImageResources,
} from "../../session-logic";
import {
  type ChatAttachment,
  type ChatFileAttachment,
  isFileAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import {
  ArrowRightIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  DownloadIcon,
  EyeIcon,
  type LucideIcon,
  MessagesSquareIcon,
  MonitorUpIcon,
  Redo2Icon,
  PencilIcon,
  LinkIcon,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "../ui/alert-dialog";
import { Textarea } from "../ui/textarea";
import { Button, InlineButton } from "../ui/button";
import { getComposerPromptLengthValidationMessage } from "./composerSubmission";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { FreshSessionRow, useModelSwitchNote } from "./V2LifecycleRow";
import { useAssetUrlRefresh, useAssetUrls, useAssetUrlState } from "../../assets/assetUrls";
import { AttachmentImage } from "../media/AttachmentImage";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import {
  buildAttachmentVideoAsset,
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
} from "./ExpandedImagePreview";
import {
  SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
  SnapShotAttachmentDetails,
} from "./SnapShotAttachmentDetails";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { MessageCopyButton } from "./MessageCopyButton";
import { MessagePinButton } from "./MessagePinButton";
import { promptLinkFor } from "../promptLinks/copyPromptLink";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { formatBytes } from "../../lib/formatBytes";
import {
  asKnownContextRecord,
  resolveUserMessageContext,
  selectedMessageContextFragment,
} from "~/lib/composerContextRecords";
import {
  collectComposerContextReferences,
  formatComposerContextHref,
  formatComposerContextReference,
  markdownLinkExclusionRanges,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { WorkflowOpeningBlock } from "./WorkflowOpeningBlock";
import { useTallEnoughToFold } from "./useTallEnoughToFold";
import {
  TimelineAttachmentContext,
  TimelineRowCtx,
  TimelineRowActivityCtx,
  type TimelineRow,
} from "./timelineRowContext";
import {
  MESSAGE_HEADING_LEVEL,
  MessageAuthorHeading,
  OwnerMessageAuthorContext,
} from "./TimelineRowParts";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { SavedSecretChip } from "./SavedSecretChip";
import { UserMessageContextReferenceChip } from "./UserMessageContextChips";
import {
  LONE_IMAGE_MIN_SIDE_PX,
  loneImageFrameSize,
  resolvePreviewAnnotationImage,
  userMessageFileLabel,
} from "./TimelineUserMessageRow.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Drawn inside the media so dark screenshots keep an edge on the dark background.
const MEDIA_EDGE_CLASS_NAME =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

// Attachments carry no dimensions, so the frame keeps its 192px reservation until the image
// loads. Most screenshots fill that height; only a short image that loads on screen shrinks it.
function LoneMessageImage({
  name,
  mimeType,
  src,
}: {
  readonly name: string;
  readonly mimeType: string;
  readonly src: string;
}) {
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const measure = (image: HTMLImageElement | null) => {
    if (natural !== null || !image?.complete) return;
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    setNatural({ width: image.naturalWidth, height: image.naturalHeight });
  };
  const frame = natural ? loneImageFrameSize(natural) : null;
  return (
    <AttachmentImage
      ref={measure}
      name={name}
      mimeType={mimeType}
      src={src}
      alt={name}
      decoding="async"
      loading="lazy"
      onLoad={(event) => measure(event.currentTarget)}
      className={cn(
        "block max-w-full transform-gpu object-contain",
        frame ? "h-auto" : "h-48 w-auto min-w-24",
      )}
      style={
        frame
          ? {
              width: frame.width,
              // A narrower column shrinks the frame through its aspect ratio.
              aspectRatio: `${frame.width} / ${frame.height}`,
              minHeight: Math.min(LONE_IMAGE_MIN_SIDE_PX, frame.height),
            }
          : undefined
      }
    />
  );
}

// A scroller's own border-radius does not clip its classic scrollbar; an ancestor's clip does.
const FOLDED_BODY_CLIP_CLASS_NAME = "overflow-hidden rounded-b-2xl";

const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title.trim();

const BUBBLE_CHIP_CLASS_NAME =
  "[&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]";

function UserFileCard({
  file,
  copyMarkdown,
  className,
}: {
  readonly file: ChatFileAttachment;
  readonly copyMarkdown: string | undefined;
  readonly className?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const pastedText = file.source?._tag === "pasted-text";
  const label = userMessageFileLabel(file, m);
  const extension =
    /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toUpperCase() ??
    gt({ context: "file type badge when the name has no extension" })`File`;
  const identity = (
    <>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60">
        <PierreEntryIcon pathValue={file.name} kind="file" theme={ctx.resolvedTheme} />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-sm font-medium group-hover/file:underline"
          dir={textDirection(label)}
        >
          {label}
        </span>
        <span className="block text-xs text-muted-foreground tabular-nums">
          {file.downloadable === false ? (
            <T>Sending…</T>
          ) : (
            <>
              {!pastedText && `${extension} · `}
              {formatBytes(file.sizeBytes)}
            </>
          )}
        </span>
      </span>
    </>
  );
  return (
    <div
      data-markdown-copy={copyMarkdown}
      className={cn(
        "flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground",
        className,
      )}
    >
      {file.downloadable === false ? (
        <>
          <div className="flex min-w-0 flex-1 items-center gap-3">{identity}</div>
          <Button size="icon-xs" variant="ghost-muted" disabled aria-label={gt`Sending attachment`}>
            <DownloadIcon />
          </Button>
        </>
      ) : (
        <>
          <button
            type="button"
            aria-label={gt`Preview ${{ label }}`}
            onClick={() => ctx.onFileOpen(file)}
            className="group/file focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
          >
            {identity}
          </button>
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Download ${{ label }}`}
                onClick={() => ctx.onFileDownload(file)}
              />
            }
            label={
              <>
                <T>
                  Download <Var>{label}</Var>
                </T>
              </>
            }
          >
            <DownloadIcon />
          </SharedTooltipTrigger>
        </>
      )}
    </div>
  );
}

// Past this many, a message shows one fewer and folds the rest behind a toggle.
const USER_FILE_CARDS_FOLD_AT = 4;

function UserFileCards({
  files,
  copyMarkdownFor,
  lastCardClassName,
}: {
  readonly files: ReadonlyArray<ChatFileAttachment>;
  readonly copyMarkdownFor: (file: ChatFileAttachment) => string | undefined;
  readonly lastCardClassName?: string | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const foldable = files.length > USER_FILE_CARDS_FOLD_AT;
  const shown = foldable && !expanded ? files.slice(0, USER_FILE_CARDS_FOLD_AT - 1) : files;
  const hiddenCount = files.length - shown.length;
  return (
    <>
      {shown.map((file, index) => (
        <UserFileCard
          key={file.id}
          file={file}
          copyMarkdown={copyMarkdownFor(file)}
          className={index === shown.length - 1 && !foldable ? lastCardClassName : undefined}
        />
      ))}
      {foldable ? (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-expanded={expanded}
          data-scroll-anchor-ignore
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? gt`Show less`
            : gt`${plural(
                { count: hiddenCount },
                {
                  one: part`Show ${{ count: hiddenCount }} more`,
                  other: part`Show ${{ count: hiddenCount }} more`,
                },
              )}`}
        </Button>
      ) : null}
    </>
  );
}

function UserVideoAttachment({
  file,
  standalone = false,
  cornerClassName,
}: {
  readonly file: ChatFileAttachment;
  readonly standalone?: boolean;
  readonly cornerClassName?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  // Row updates rebuild attachment objects, so the asset follows only the
  // fields it reads.
  const { downloadable, id, mimeType, name } = file;
  const environmentId = ctx.activeThreadEnvironmentId;
  const asset =
    downloadable === false
      ? null
      : buildAttachmentVideoAsset(environmentId, { id, mimeType, name });
  const resource = asset?.resource ?? null;
  const assetUrl = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const refreshAssetUrl = useAssetUrlRefresh(ctx.activeThreadEnvironmentId, resource);
  const src = assetUrl._tag === "Success" ? assetUrl.url : (file.previewUrl ?? null);

  if (asset === null && src === null) {
    return (
      <div
        className={cn(
          "flex aspect-[4/3] w-full items-center justify-center bg-black px-2 py-3 text-center text-2xs text-white/70",
          standalone
            ? cn(MEDIA_EDGE_CLASS_NAME, "rounded-2xl", cornerClassName)
            : "rounded-lg border border-border/80",
        )}
      >
        {file.name}
      </div>
    );
  }

  const player = (
    <MediaVideoPlayer
      src={src}
      sourceFailed={
        file.previewUrl === undefined && resource !== null && assetUrl._tag === "Failure"
      }
      label={file.name}
      preload="visible"
      onOpen={() => {
        const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
        if (preview) ctx.onImageExpand(preview);
      }}
      className="block aspect-[4/3] w-full"
      videoClassName={cn(
        "aspect-auto size-full",
        !standalone && "rounded-lg border border-border/80",
      )}
      stateClassName={cn(
        "aspect-auto min-h-full bg-black text-white",
        !standalone && "rounded-lg border border-border/80",
      )}
      onRetry={asset ? refreshAssetUrl : undefined}
      actionsSource={asset ? { kind: "video", name: file.name, src, asset } : undefined}
    />
  );
  return standalone ? (
    <div className={cn(MEDIA_EDGE_CLASS_NAME, "overflow-hidden rounded-2xl", cornerClassName)}>
      {player}
    </div>
  ) : (
    player
  );
}

export function UserMessageRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const item = row.projectedItem?.item;
  const modelSwitch = item?.type === "user_message" ? item.modelSwitch : undefined;
  const note = useModelSwitchNote(ctx.activeThreadEnvironmentId, modelSwitch);
  const specialRow =
    ctx.workflowOpening?.messageId === row.message.id ? (
      <WorkflowOpeningBlock
        opening={ctx.workflowOpening}
        environmentId={ctx.activeThreadEnvironmentId}
        onOpenThread={(threadId, intent) =>
          ctx.onOpenThread(ThreadId.make(threadId), undefined, intent)
        }
      />
    ) : isThreadMoveMessage(row.message) ? (
      <ThreadMovedRow
        fromEnvironmentId={row.message.linkedSender?.environmentId ?? null}
        toEnvironmentId={ctx.activeThreadEnvironmentId}
      />
    ) : null;
  return (
    <>
      {item?.type === "user_message" && item.freshContext ? <FreshSessionRow /> : null}
      {specialRow ? (
        <>
          {specialRow}
          {note ? <div className="flex justify-end pe-1 pt-1">{note}</div> : null}
        </>
      ) : (
        <UserTimelineRow row={row} note={note} />
      )}
    </>
  );
}

/**
 * Where a thread that moved from another machine picks up; what is above it happened there.
 * Drawn as a context handoff is, with the two machines in place of the two models.
 */
function ThreadMovedRow(props: {
  readonly fromEnvironmentId: EnvironmentId | null;
  readonly toEnvironmentId: EnvironmentId;
}) {
  const gt = useGT();
  const fromLabel = useEnvironmentLabel(props.fromEnvironmentId);
  const toLabel = useEnvironmentLabel(props.toEnvironmentId);
  const fromMachine = useEnvironmentMachine(props.fromEnvironmentId);
  const toMachine = useEnvironmentMachine(props.toEnvironmentId);
  const endpoint = (kind: EnvironmentMachineKind, label: string) => (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind={kind} className="size-3 shrink-0" />
      <span className="truncate font-medium">{label}</span>
    </span>
  );
  const showDestination =
    toLabel !== null && (fromLabel === null || props.toEnvironmentId !== props.fromEnvironmentId);
  return (
    <TimelineSystemDivider
      icon={MonitorUpIcon}
      // A read-only view has no environment of its own to name as the destination.
      label={fromLabel !== null && !showDestination ? gt`Thread moved from` : gt`Thread moved`}
      detail={
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          {fromLabel === null || props.fromEnvironmentId === null
            ? gt`from another machine`
            : endpoint(fromMachine, fromLabel)}
          {showDestination ? (
            <>
              <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
              {endpoint(toMachine, toLabel)}
            </>
          ) : null}
        </span>
      }
    />
  );
}

function useScheduledTaskTitle(
  environmentId: EnvironmentId,
  scheduledTaskId: ScheduledTaskId | undefined,
): string | undefined {
  const tasksQuery = useEnvironmentQuery(
    scheduledTaskId ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
  );
  return tasksQuery.data?.tasks.find((task) => task.id === scheduledTaskId)?.title;
}

export function FoldedMessageHeader(props: {
  environmentId: EnvironmentId;
  scheduledTaskId: ScheduledTaskId | undefined;
  icon: LucideIcon;
  label: string;
  /** A generic label (not a thread title) never truncates, whatever its length in the UI language. */
  fitLabel?: boolean;
  summary: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const Icon = props.icon;
  const taskTitle = useScheduledTaskTitle(props.environmentId, props.scheduledTaskId);
  return (
    <button
      type="button"
      aria-expanded={props.expanded}
      data-scroll-anchor-ignore
      onClick={props.onToggle}
      className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-1.5 text-start text-xs text-muted-foreground hover:bg-accent/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <Icon className="size-4 shrink-0 stroke-2 text-muted-foreground" />
      <span
        className={cn(
          "shrink-0 font-medium text-foreground",
          props.fitLabel !== true && "max-w-1/2 truncate",
        )}
        dir={props.fitLabel === true ? undefined : textDirection(props.label)}
      >
        {props.label}
      </span>
      {/* Mentioned macOS paths can be NFD; compose them like the chips in the body. */}
      <span className="min-w-0 truncate" dir={textDirection(taskTitle ?? props.summary)}>
        {(taskTitle ?? props.summary).normalize("NFC")}
      </span>
      <ChevronDownIcon
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          props.expanded && "rotate-180",
        )}
      />
    </button>
  );
}

function UserMessageProjectedStatus({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const status = row.projectedItem?.item.status;
  if (
    status === undefined ||
    status === "completed" ||
    status === "pending" ||
    status === "waiting"
  )
    return null;
  return (
    <div className="me-1 flex items-center gap-1.5">
      <span className="rounded-full border border-destructive/25 bg-destructive/8 px-1.5 py-0.5 text-3xs font-medium text-destructive">
        {status}
      </span>
    </div>
  );
}

function UserTimelineRow({
  row,
  note,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  note: ReactNode;
}) {
  const ctx = use(TimelineRowCtx);
  const conversation =
    isOrchestratorThreadId(ctx.threadRef?.threadId ?? "") && row.message.createdBy === "user";
  const gt = useGT();
  const m = useMessages();
  const { onImageExpand, onFileOpen } = ctx;
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  // A linked environment's agent sent it from a thread there.
  const senderRef =
    row.message.linkedSender ??
    (row.message.senderThreadId === undefined
      ? null
      : scopeThreadRef(ctx.activeThreadEnvironmentId, row.message.senderThreadId));
  const localActions = use(SideThreadsOpenContext);
  const attachmentRenderer = use(TimelineAttachmentContext);
  const attachments = attachmentRenderer === "environment" ? row.message.attachments : [];
  const resources = selectMessageImageResources(attachments);
  const previewUrls = useAssetUrls(ctx.activeThreadEnvironmentId, resources);
  const [projectPreviews] = useState(createMessageAttachmentPreviewProjector);
  const previewUrlsById = new Map(
    resources.flatMap((resource, index) => {
      const url = previewUrls[index];
      return url ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const messageWithPreviews = projectPreviews(row.message, (attachment) =>
    previewUrlsById.get(attachment.id),
  );
  const userImages =
    attachmentRenderer === "environment"
      ? (messageWithPreviews.attachments ?? []).filter(isImageAttachment)
      : [];
  const userFiles = (attachments ?? []).filter(isFileAttachment);
  const userVideos = userFiles.filter(isVideoAttachment);
  const userAudio = userFiles.filter(
    (file) =>
      voiceMessageDuration(file) !== null ||
      (file.downloadable !== false && filePreviewKind(file) === "audio"),
  );
  const otherUserFiles = userFiles.filter(
    (file) => !isVideoAttachment(file) && !userAudio.includes(file),
  );
  const unknownAttachments = (attachments ?? []).filter(
    (attachment) => !isImageAttachment(attachment) && !isFileAttachment(attachment),
  );
  const userMessage = resolveUserMessagePresentation(row.message);
  const ownerAuthor =
    use(OwnerMessageAuthorContext) ?? gt({ context: "author of the user's own message" })`You`;
  const author = userMessage.attribution === "t3code" ? "CCode" : ownerAuthor;
  const activityLabel = messageActivityLabel(userMessage.attribution);
  // Automated senders fold to one line so the user's own messages stay easy to find.
  const folded = activityLabel !== null;
  const scheduledTaskId = localActions ? userMessage.scheduledTaskId : undefined;
  const [expanded, setExpanded] = useState(false);
  const revealFoldRef = findRevealRef(() => setExpanded(true));
  const senderShellTitle = useQuietThreadShellSelector(
    localActions && folded ? senderRef : null,
    selectShellTitle,
  );
  const senderTitle = senderShellTitle || row.message.linkedSender?.title.trim();
  const senderLabel =
    userMessage.attribution === "agent"
      ? senderTitle || gt({ context: "sender of a message from another agent" })`Agent`
      : activityLabel
        ? m(activityLabel)
        : "";
  // Only an environment this client is connected to can open the sender's thread there.
  const linkedSenderEnvironmentId = row.message.linkedSender?.environmentId ?? null;
  const hasLinkedSenderEnvironment = useEnvironmentLabel(linkedSenderEnvironmentId) !== null;
  const trigger = useSideThreadTrigger();
  const canOpenSender =
    localActions &&
    senderRef !== null &&
    (linkedSenderEnvironmentId === null || hasLinkedSenderEnvironment);
  const resolvedContext = resolveUserMessageContext({ ...row.message, text: userMessage.text });
  const body = splitUserMessageFileQuotes(resolvedContext.text, resolvedContext.records);
  const annotationImages = new Map(
    resolvedContext.records.flatMap((candidate) => {
      const record = asKnownContextRecord(candidate);
      if (record?.kind !== "preview-annotation") return [];
      const image = resolvePreviewAnnotationImage({
        record,
        recordsById: resolvedContext.recordsById,
        userImages,
        legacy: row.message.context === undefined,
      });
      return image ? [[record.contextId, image] as const] : [];
    }),
  );
  const annotationScreenshotIds = new Set(
    Array.from(annotationImages.values(), (image) => image.id),
  );
  const isAnnotationScreenshot = (image: { readonly id: string }) =>
    annotationScreenshotIds.has(image.id);
  const revertTurnCount = row.revertTurnCount;
  const attachmentReferences = collectComposerContextReferences(resolvedContext.text).flatMap(
    (occurrence) => {
      const record = asKnownContextRecord(resolvedContext.recordsById.get(occurrence.contextId));
      return record?.kind === "file" || record?.kind === "image"
        ? [
            {
              attachmentId: record.attachmentId,
              contextId: occurrence.contextId,
              source: occurrence.source,
            },
          ]
        : [];
    },
  );
  const chippedAttachmentIds = new Set(
    attachmentReferences.map((reference) => reference.attachmentId),
  );
  const regularImages = userImages.filter((image) => !isAnnotationScreenshot(image));
  const unchippedFiles = otherUserFiles.filter((file) => !chippedAttachmentIds.has(file.id));
  // Images or videos sent without words show as media, not as a bubble around them.
  const mediaOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    resolvedContext.text.trim() === "" &&
    userAudio.length === 0 &&
    unchippedFiles.length === 0 &&
    unknownAttachments.length === 0 &&
    regularImages.length + userVideos.length > 0;
  // Media sent with words sits above the bubble as its own shape, like a chat app.
  const mediaAboveText =
    !folded &&
    userMessage.attribution !== "guest" &&
    !mediaOnly &&
    regularImages.length + userVideos.length > 0;
  const standaloneMedia = mediaOnly || mediaAboveText;
  // A lone image keeps its own shape; a 4:3 crop hides most of a wide screenshot.
  const loneImage = standaloneMedia && userVideos.length === 0 && regularImages.length === 1;
  // Several images share one rounded shape, split by hairlines.
  const collage =
    standaloneMedia &&
    userVideos.length === 0 &&
    regularImages.length > 1 &&
    regularImages.every((image) => image.source?.kind !== "snap-shot");
  // Corners that touch the bubble or a neighbouring message tighten, like the bubble's.
  const mediaCornerClassName = cn(
    row.groupedWithPrevious && "rounded-tr-md",
    (mediaAboveText || row.groupedWithNext) && "rounded-br-md",
  );
  // Files sent without words show as cards, not as a bubble around a name chip.
  const fileCardsOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    otherUserFiles.length > 0 &&
    regularImages.length + userVideos.length + userAudio.length + unknownAttachments.length === 0 &&
    replaceComposerContextReferences(resolvedContext.text, (reference) =>
      attachmentReferences.some(
        (attached) =>
          attached.contextId === reference.contextId &&
          otherUserFiles.some((file) => file.id === attached.attachmentId),
      )
        ? ""
        : reference.label,
    ).trim() === "";
  const audioOnly =
    !folded &&
    userMessage.attribution !== "guest" &&
    userAudio.length > 0 &&
    regularImages.length + userVideos.length + otherUserFiles.length + unknownAttachments.length ===
      0 &&
    replaceComposerContextReferences(resolvedContext.text, (reference) =>
      attachmentReferences.some(
        (attached) =>
          attached.contextId === reference.contextId &&
          userAudio.some((file) => file.id === attached.attachmentId),
      )
        ? ""
        : reference.label,
    ).trim() === "";
  // Files sent with words sit above the bubble as cards, as media does; the words keep their names.
  const filesAboveText =
    !folded &&
    userMessage.attribution !== "guest" &&
    !fileCardsOnly &&
    !audioOnly &&
    otherUserFiles.length > 0;
  const fileCopyMarkdown = (file: ChatFileAttachment) =>
    attachmentReferences.find((reference) => reference.attachmentId === file.id)?.source;
  const plainText = replaceComposerContextReferences(
    resolvedContext.text,
    (reference) => reference.label,
  );
  const pendingSteer =
    (row.message.inputIntent === "steer" ||
      row.message.inputIntent === "promoted_queued_to_steer") &&
    row.projectedItem?.item.status === "pending";
  const [editing, setEditing] = useState<"correction" | "resend" | null>(null);
  const canCorrect =
    pendingSteer &&
    userMessage.attribution === null &&
    ctx.onDraftCorrection !== undefined &&
    plainText.trim().length > 0;
  const canResend =
    revertTurnCount !== undefined &&
    ctx.onEditAndResend !== undefined &&
    userMessage.attribution === null &&
    !row.message.attachments?.length &&
    !row.message.context?.records.length &&
    plainText.trim().length > 0;
  const promptLink = promptLinkFor(plainText);
  const foldSummary = folded
    ? composerFileLinksToPlainText(
        plainText
          .split(/\r?\n/)
          .find((line) => line.trim().length > 0)
          ?.trim() ?? "",
      ).trim()
    : "";
  const mediaCopyRecords = mediaOnly
    ? resolvedContext.records.flatMap((record) => {
        const known = asKnownContextRecord(record);
        return (known?.kind === "image" || known?.kind === "file") &&
          (regularImages.some((image) => image.id === known.attachmentId) ||
            userVideos.some((file) => file.id === known.attachmentId))
          ? [known]
          : [];
      })
    : [];
  const copyRecords = mediaOnly ? mediaCopyRecords : resolvedContext.records;
  const contextClipboardFragment =
    copyRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source: {
            environmentId: ctx.activeThreadEnvironmentId,
            ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
            messageId: row.message.id,
          },
          records: copyRecords,
        });
  const copyText =
    resolvedContext.text || mediaCopyRecords.map(formatComposerContextReference).join("\n");
  const copySnapshot = async (id: string) => {
    const image = userImages.find((candidate) => candidate.id === id);
    const record = resolvedContext.records
      .map(asKnownContextRecord)
      .find((candidate) => candidate?.kind === "image" && candidate.attachmentId === id);
    if (!image?.previewUrl || record?.kind !== "image")
      throw new Error(gt`Snapshot is no longer available.`);
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId: ctx.activeThreadEnvironmentId, messageId: row.message.id },
      records: [{ ...record, ...(image.source ? { source: image.source } : {}) }],
    });
    if (!fragment) throw new Error(gt`The snapshot is too large to copy.`);
    await copySnapshotToClipboard(
      image.previewUrl,
      formatComposerContextReference(record),
      fragment,
    );
  };
  const onBodyCopyCapture = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (resolvedContext.records.length === 0 || !event.clipboardData) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const copiedMarkdown: string[] = [];
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const container = document.createElement("div");
      container.appendChild(selection.getRangeAt(index).cloneContents());
      // Diagram source is copied text, not authority to export context records.
      for (const element of container.querySelectorAll(
        "[data-markdown-copy]:not([data-markdown-mermaid])",
      )) {
        copiedMarkdown.push(element.getAttribute("data-markdown-copy") ?? "");
      }
    }
    const fragment = selectedMessageContextFragment({
      markdown: copiedMarkdown.join("\n"),
      records: resolvedContext.records,
      environmentId: ctx.activeThreadEnvironmentId,
      ...(ctx.threadRef ? { threadId: ctx.threadRef.threadId } : {}),
      messageId: row.message.id,
    });
    if (!fragment) return;
    // Claim the copy: without preventDefault the browser default overwrites the
    // custom MIME type. The default content must then be written back explicitly.
    const payload = chatMarkdownClipboardPayload(selection);
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload?.text ?? selection.toString());
    if (payload) {
      event.clipboardData.setData(
        "text/html",
        encodeComposerContextClipboardHtml(payload.text, fragment, payload.html),
      );
    }
    event.clipboardData.setData(COMPOSER_CONTEXT_CLIPBOARD_MIME, fragment);
  };
  const renderContextReference = (reference: ChatMarkdownContextReference) => {
    if (attachmentRenderer !== "environment") return <span>{reference.label}</span>;
    const record = asKnownContextRecord(resolvedContext.recordsById.get(reference.contextId));
    if (record?.kind === "file" && userAudio.some((file) => file.id === record.attachmentId))
      return null;
    const annotationImage =
      record?.kind === "preview-annotation"
        ? (annotationImages.get(record.contextId) ?? null)
        : null;
    const attachment =
      record?.kind === "image"
        ? (userImages.find((image) => image.id === record.attachmentId) ?? null)
        : record?.kind === "file"
          ? // A file record can bind a generic-MIME photo that userFiles leaves to the image grid.
            ((row.message.attachments ?? []).find(
              (candidate): candidate is ChatFileAttachment =>
                candidate.type === "file" && candidate.id === record.attachmentId,
            ) ?? null)
          : null;
    return (
      <span data-thread-find-ignore>
        <UserMessageContextReferenceChip
          reference={reference}
          record={record}
          annotationImage={annotationImage}
          attachment={attachment}
          onExpandImage={(image) => {
            const preview = buildExpandedImagePreview(userImages, image.id, copySnapshot);
            if (preview) onImageExpand(preview);
          }}
          onOpenFile={onFileOpen}
          onExpandVideo={(file) => {
            const preview = buildAttachmentVideoPreview(ctx.activeThreadEnvironmentId, file);
            if (preview) onImageExpand(preview);
          }}
        />
      </span>
    );
  };

  const mediaBlock =
    regularImages.length > 0 || userVideos.length > 0 ? (
      <div
        className={cn(
          "grid",
          !standaloneMedia
            ? "mb-2 max-w-[210px] grid-cols-2 gap-2"
            : loneImage
              ? "max-w-full"
              : collage
                ? cn(
                    MEDIA_EDGE_CLASS_NAME,
                    "w-80 max-w-full gap-px overflow-hidden rounded-2xl bg-black/9 dark:bg-white/12",
                    mediaCornerClassName,
                    regularImages.length === 2
                      ? "auto-rows-[12rem] grid-cols-2"
                      : regularImages.length === 3
                        ? "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]"
                        : "auto-rows-[6rem] grid-cols-2",
                  )
                : regularImages.length + userVideos.length === 1
                  ? "w-80 max-w-full"
                  : "w-80 max-w-full grid-cols-2 gap-2",
        )}
      >
        {regularImages.map((image, index) => (
          <div
            key={image.id}
            className={cn(
              "bg-background/70",
              image.source?.kind === "snap-shot" && image.previewUrl
                ? cn(
                    "col-span-2",
                    standaloneMedia
                      ? cn(
                          MEDIA_EDGE_CLASS_NAME,
                          "min-h-16 justify-self-end overflow-hidden rounded-2xl",
                          loneImage && mediaCornerClassName,
                        )
                      : SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
                  )
                : loneImage
                  ? cn(MEDIA_EDGE_CLASS_NAME, "overflow-hidden rounded-2xl", mediaCornerClassName)
                  : collage
                    ? cn(
                        "overflow-hidden bg-background",
                        regularImages.length === 3 && index === 0 && "row-span-2",
                        regularImages.length > 3 &&
                          regularImages.length % 2 === 1 &&
                          index === regularImages.length - 1 &&
                          "col-span-2",
                      )
                    : standaloneMedia
                      ? cn(MEDIA_EDGE_CLASS_NAME, "aspect-[4/3] overflow-hidden rounded-2xl")
                      : "aspect-[4/3] overflow-hidden rounded-lg border border-border/80",
            )}
          >
            {image.previewUrl ? (
              <button
                type="button"
                className="block h-full w-full cursor-zoom-in"
                aria-label={gt`Preview ${{ label: image.name }}`}
                onClick={() => {
                  const preview = buildExpandedImagePreview(regularImages, image.id, copySnapshot);
                  if (!preview) return;
                  ctx.onImageExpand(preview);
                }}
              >
                {/* Isolate the thumbnail raster from nearby activity repaints in Chromium. */}
                {loneImage && image.source?.kind !== "snap-shot" ? (
                  <LoneMessageImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                  />
                ) : (
                  <AttachmentImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                    alt={image.name}
                    decoding="async"
                    loading="lazy"
                    className={cn(
                      "block transform-gpu",
                      standaloneMedia && image.source?.kind === "snap-shot"
                        ? "h-auto max-h-48 w-auto min-w-24 max-w-full object-contain"
                        : "size-full object-cover",
                    )}
                  />
                )}
              </button>
            ) : (
              <div
                className={cn(
                  "flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground/70",
                  loneImage && "h-48 w-64 max-w-full",
                  collage && "h-full",
                )}
              >
                {image.name}
              </div>
            )}
            {image.previewUrl && image.source?.kind === "snap-shot" ? (
              <SnapShotAttachmentDetails
                source={image.source}
                onCopySnapshot={() => copySnapshot(image.id)}
              />
            ) : null}
          </div>
        ))}
        {userVideos.map((file) => (
          <UserVideoAttachment
            key={file.id}
            file={file}
            standalone={standaloneMedia}
            cornerClassName={
              regularImages.length + userVideos.length === 1 ? mediaCornerClassName : undefined
            }
          />
        ))}
      </div>
    ) : null;

  // Touch shows actions all the time, and narrow lanes have no room beside the
  // bubble, so both keep the actions on their own line.
  const floatActions = row.groupedWithNext === true && !coarsePointer;
  const messageActions = (
    <div
      className={cn(
        "flex items-center gap-x-2 gap-y-0.5",
        !folded && "justify-end",
        floatActions || folded ? "flex-wrap" : "shrink-0",
      )}
    >
      {scheduledTaskId ? (
        <Link
          to="/settings/scheduled-tasks"
          search={{ environmentId: ctx.activeThreadEnvironmentId, taskId: scheduledTaskId }}
          className="rounded-sm text-xs text-muted-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <T>Open automation</T>
        </Link>
      ) : null}
      {folded && senderRef && canOpenSender ? (
        <InlineButton
          {...trigger(
            (intent) => ctx.onOpenThread(senderRef.threadId, senderRef.environmentId, intent),
            { panel: senderRef.environmentId === ctx.activeThreadEnvironmentId },
          )}
          tone="muted"
        >
          <T>Open thread</T>
        </InlineButton>
      ) : null}
      <SharedTooltipTrigger
        render={<p className="text-muted-foreground text-xs tabular-nums" />}
        label={formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat, m)}
      >
        {formatDayAwareTimestamp(
          row.message.createdAt,
          ctx.timestampFormat,
          undefined,
          undefined,
          m,
        )}
      </SharedTooltipTrigger>
      <div className={cn("flex items-center gap-0.5", floatActions && "flex-wrap justify-end")}>
        {canResend && !editing ? (
          <Button size="xs" variant="ghost" onClick={() => setEditing("resend")}>
            {gt`Edit and resend`}
          </Button>
        ) : null}
        {typeof revertTurnCount === "number" && (
          <RevertUserMessageButton turnCount={revertTurnCount} messageId={row.message.id} />
        )}
        {copyText && (
          <MessageCopyButton
            text={contextClipboardFragment ? copyText : plainText}
            {...(contextClipboardFragment
              ? {
                  extraFlavors: {
                    [COMPOSER_CONTEXT_CLIPBOARD_MIME]: contextClipboardFragment,
                  },
                }
              : {})}
            variant="ghost"
          />
        )}
        {promptLink !== null && (
          <MessageCopyButton
            text={promptLink}
            label={gt`Copy prompt link`}
            icon={LinkIcon}
            variant="ghost"
          />
        )}
        {ctx.threadRef && plainText.trim() ? (
          <MessagePinButton
            threadRef={ctx.threadRef}
            messageId={row.message.id}
            role="user"
            text={plainText}
          />
        ) : null}
      </div>
    </div>
  );
  const footerActions =
    !folded || expanded ? (
      <div
        className={cn(
          "flex",
          folded ? "w-full ps-6 text-xs tabular-nums" : "justify-end",
          !folded && (note ? "max-w-full shrink-0" : "w-full max-w-[80%] pe-1"),
          floatActions && "@min-[37rem]:hidden",
          !folded && ACTIONS_REVEAL_CLASS_NAME,
        )}
      >
        {messageActions}
      </div>
    ) : null;
  return (
    <div
      className={cn("group @container flex flex-col gap-1", folded ? "items-start" : "items-end")}
      data-user-message-attribution={folded ? userMessage.attribution : undefined}
    >
      {/* The row's heading already names the guest for screen readers. */}
      {userMessage.guestName !== undefined ? (
        <div aria-hidden>
          <GuestMessageName name={userMessage.guestName} />
        </div>
      ) : null}
      {!folded &&
      (row.message.inputIntent === "steer" ||
        row.message.inputIntent === "promoted_queued_to_steer") &&
      ((!conversation && !row.continuesSteer) || pendingSteer) ? (
        <div className="flex flex-wrap items-center justify-end gap-1 text-xs">
          <UserMessageIntentMarker
            intent={row.message.inputIntent}
            unread={pendingSteer}
            conversation={conversation}
          />
          {canCorrect && !editing ? (
            <SharedTooltipTrigger
              label={gt`Edit the text as a follow-up. The original message is already with the provider.`}
              render={<InlineButton onClick={() => setEditing("correction")} />}
            >
              <T>Draft correction</T>
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}
      {mediaAboveText ? (
        <div className="flex max-w-[80%] justify-end">
          {/* The heading leads the media so screen readers reach it before the images. */}
          <MessageAuthorHeading>{author}</MessageAuthorHeading>
          {mediaBlock}
        </div>
      ) : null}
      {filesAboveText ? (
        <div
          className="flex max-w-[80%] flex-col items-end gap-1"
          onCopyCapture={onBodyCopyCapture}
        >
          {mediaAboveText ? null : <MessageAuthorHeading>{author}</MessageAuthorHeading>}
          <UserFileCards
            files={otherUserFiles}
            copyMarkdownFor={fileCopyMarkdown}
            lastCardClassName="rounded-br-md"
          />
        </div>
      ) : null}
      <div
        className={cn(
          "relative min-w-0",
          editing && "w-4/5",
          folded ? "w-full" : "max-w-[80%] rounded-2xl text-message-foreground",
          (mediaAboveText || filesAboveText || row.groupedWithPrevious) && "rounded-tr-md",
          row.groupedWithNext && "rounded-br-md",
          BUBBLE_CHIP_CLASS_NAME,
          userMessage.attribution === "guest"
            ? guestBubbleClassName(false)
            : !folded && !mediaOnly && !fileCardsOnly && !audioOnly && "bg-message",
          !folded && !mediaOnly && !fileCardsOnly && !audioOnly && "px-3.5 py-2.5",
        )}
        data-user-message-bubble={folded ? undefined : ""}
      >
        {/* Outside the fold so a collapsed message still has a heading to navigate to. */}
        {mediaAboveText || filesAboveText ? null : (
          <MessageAuthorHeading>
            {folded
              ? userMessage.attribution === "t3code"
                ? author
                : senderLabel
              : userMessage.guestName === undefined
                ? author
                : gt`${{ name: userMessage.guestName }} (guest)`}
          </MessageAuthorHeading>
        )}
        {folded ? (
          <FoldedMessageHeader
            environmentId={ctx.activeThreadEnvironmentId}
            scheduledTaskId={scheduledTaskId}
            icon={userMessage.attribution === "automation" ? CalendarClockIcon : MessagesSquareIcon}
            label={senderLabel}
            fitLabel={!senderTitle}
            summary={foldSummary || row.message.attachments?.[0]?.name || ""}
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
          />
        ) : null}
        {/* Find reads the DOM, so a folded message stays mounted but hidden while find is open. */}
        {!folded || expanded || ctx.findActive ? (
          <div className={cn(folded && FOLDED_BODY_CLIP_CLASS_NAME)}>
            <div
              ref={folded ? revealFoldRef : undefined}
              hidden={folded && !expanded}
              dir={markdownProseDirection(resolvedContext.text)}
              className={cn(
                folded && "ms-2 border-s-2 border-border py-1 ps-4 text-sm",
                folded && !ctx.findActive && "max-h-96 overflow-auto",
              )}
            >
              {typeof attachmentRenderer === "function" && row.message.attachments?.length
                ? attachmentRenderer(row.message.attachments.filter(canShareAttachment))
                : null}
              {attachmentRenderer !== "environment"
                ? row.message.attachments
                    ?.filter(
                      (attachment) =>
                        attachmentRenderer === "names" || !canShareAttachment(attachment),
                    )
                    .map((attachment) => (
                      <div key={attachment.id} className="break-all text-sm">
                        {attachment.name}
                      </div>
                    ))
                : null}
              {!mediaAboveText && mediaBlock}
              {userAudio.length > 0 ? (
                <div className={cn("flex max-w-full flex-col gap-1", !audioOnly && "mb-2")}>
                  {userAudio.map((file) => (
                    <InlineAudioPreview
                      key={file.id}
                      name={file.name}
                      voiceDuration={voiceMessageDuration(file)}
                      variant={audioOnly ? "bubble" : "chip"}
                      environmentId={ctx.activeThreadEnvironmentId}
                      resource={
                        file.downloadable === false
                          ? undefined
                          : {
                              _tag: "attachment",
                              attachmentId: file.id,
                              fileName: file.name,
                              mimeType: file.mimeType,
                              disposition: "inline",
                            }
                      }
                      onOpen={file.downloadable === false ? undefined : () => ctx.onFileOpen(file)}
                    />
                  ))}
                </div>
              ) : null}
              {fileCardsOnly ? (
                <div className="flex flex-col items-end gap-1" onCopyCapture={onBodyCopyCapture}>
                  <UserFileCards files={otherUserFiles} copyMarkdownFor={fileCopyMarkdown} />
                </div>
              ) : null}
              {!fileCardsOnly &&
              ((!filesAboveText && unchippedFiles.length > 0) || unknownAttachments.length > 0) ? (
                <div className="mb-2 flex flex-col gap-1">
                  {(filesAboveText ? [] : unchippedFiles).map((file) => {
                    const pastedText = file.source?._tag === "pasted-text";
                    const label = userMessageFileLabel(file, m);
                    const fileIdentity = (
                      <>
                        <PierreEntryIcon
                          pathValue={file.name}
                          kind="file"
                          theme={ctx.resolvedTheme}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate" dir={textDirection(label)}>
                            {label}
                          </span>
                          {file.downloadable === false || pastedText ? (
                            <span className="block text-xs text-muted-foreground tabular-nums">
                              {file.downloadable === false ? (
                                <T>Sending…</T>
                              ) : (
                                formatBytes(file.sizeBytes)
                              )}
                            </span>
                          ) : null}
                        </span>
                      </>
                    );
                    if (file.downloadable !== false) {
                      return (
                        <div key={file.id} className="flex min-w-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={gt`Preview ${{ label }}`}
                            onClick={() => ctx.onFileOpen(file)}
                            className="focus-visible:ring-ring/70 flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
                          >
                            {fileIdentity}
                            <EyeIcon className="size-4 shrink-0" />
                          </button>
                          <SharedTooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label={gt`Download ${{ label }}`}
                                onClick={() => ctx.onFileDownload(file)}
                              />
                            }
                            label={
                              <>
                                <T>
                                  Download <Var>{label}</Var>
                                </T>
                              </>
                            }
                          >
                            <DownloadIcon />
                          </SharedTooltipTrigger>
                        </div>
                      );
                    }

                    return (
                      <div key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                        {fileIdentity}
                      </div>
                    );
                  })}
                  {unknownAttachments.map((attachment) => (
                    <div
                      key={attachment.id}
                      className="flex min-w-0 items-center gap-2 py-1 text-sm"
                    >
                      <PierreEntryIcon
                        pathValue={attachment.name}
                        kind="file"
                        theme={ctx.resolvedTheme}
                      />
                      <span
                        className="min-w-0 flex-1 truncate"
                        dir={textDirection(attachment.name)}
                      >
                        {attachment.name}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
              {editing ? (
                <InlineMessageEditor
                  key={row.message.id}
                  text={
                    editing === "resend"
                      ? row.message.text
                      : composerFileLinksToPlainText(plainText)
                  }
                  mode={editing}
                  onDraft={ctx.onDraftCorrection}
                  onResend={
                    canResend && revertTurnCount !== undefined
                      ? (text) => ctx.onEditAndResend!(revertTurnCount, row.message.id, text)
                      : undefined
                  }
                  onClose={() => setEditing(null)}
                />
              ) : fileCardsOnly || audioOnly ? null : (
                <div
                  onCopyCapture={onBodyCopyCapture}
                  className={canCorrect || canResend ? "cursor-pointer" : undefined}
                  onClick={
                    canCorrect || canResend
                      ? (event) => {
                          if (
                            event.currentTarget.ownerDocument.getSelection()?.type === "Range" ||
                            (event.target as Element).closest(
                              "a, button, [role=button], input, video, audio",
                            )
                          )
                            return;
                          setEditing(canCorrect ? "correction" : "resend");
                        }
                      : undefined
                  }
                >
                  <CollapsibleUserMessageBody
                    text={body.text}
                    quotes={body.quotes}
                    renderContextReference={renderContextReference}
                    skills={ctx.skills}
                    markdownCwd={ctx.markdownCwd}
                    collapsible={!folded}
                  />
                </div>
              )}
            </div>
          </div>
        ) : null}
        {floatActions ? (
          <div
            className={cn(
              "absolute end-full top-1/2 me-2 hidden w-max max-w-[calc(20cqw-0.5rem)] -translate-y-1/2 @min-[37rem]:flex",
              ACTIONS_REVEAL_CLASS_NAME,
            )}
          >
            {messageActions}
          </div>
        ) : null}
      </div>
      <UserMessageProjectedStatus row={row} />
      {note ? (
        <div className="flex w-full max-w-[80%] min-w-0 flex-wrap-reverse items-center justify-end gap-x-2 pe-1">
          {footerActions}
          {note}
        </div>
      ) : (
        footerActions
      )}
    </div>
  );
}

function focusInlineEditor(editor: HTMLTextAreaElement | null) {
  if (!editor) return;
  editor.focus();
  editor.setSelectionRange(editor.value.length, editor.value.length);
}

function InlineMessageEditor({
  mode,
  onResend,
  text,
  onDraft,
  onClose,
}: {
  text: string;
  mode: "resend" | "correction";
  onResend: ((text: string) => Promise<void>) | undefined;
  onDraft: ((text: string) => boolean) | undefined;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(text);
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const resend = mode === "resend";
  const prompt = draft.trim();
  const disabled = sending || !prompt || (resend ? !onResend : !onDraft);
  const apply = () => {
    if (disabled) return;
    if (resend) {
      if (
        isClearComposerCommand(draft) ||
        isForkComposerCommand(draft) ||
        parseSideChatCommand(draft)
      ) {
        setError(gt`Command unavailable in this request.`);
        return;
      }
      const validationError = getComposerPromptLengthValidationMessage(prompt, m);
      if (validationError) {
        setError(validationError);
        return;
      }
      setConfirm(true);
    } else if (onDraft?.(draft)) onClose();
  };
  return (
    <div className="flex flex-col gap-1">
      <Textarea
        unstyled
        ref={focusInlineEditor}
        rows={2}
        readOnly={sending}
        aria-label={resend ? gt`Edit and resend` : gt`Edit in the composer`}
        value={draft}
        aria-invalid={error !== null}
        onChange={(event) => {
          setError(null);
          setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.defaultPrevented) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!sending) onClose();
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            apply();
          }
        }}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-1">
        {!resend ? (
          <span className="me-auto text-xs text-muted-foreground">
            <T>Draft correction</T>
          </span>
        ) : null}
        <Button size="xs" variant="ghost" disabled={sending} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={disabled} onClick={apply}>
          {resend ? gt`Edit and resend` : <T>Add to chat</T>}
        </Button>
      </div>
      {confirm ? (
        <AlertDialog open onOpenChange={setConfirm}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Edit from here?</T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  This replaces the message and removes later messages from the conversation. Your
                  files stay unchanged.
                </T>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                disabled={disabled}
                onClick={async () => {
                  if (!onResend || disabled) return;
                  setConfirm(false);
                  setSending(true);
                  await onResend(prompt).finally(() => setSending(false));
                }}
              >{gt`Edit and resend`}</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </div>
  );
}

const ACTIONS_REVEAL_CLASS_NAME =
  "items-center text-xs tabular-nums opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover:opacity-100";

function UserMessageIntentMarker({
  intent,
  unread,
  conversation,
}: {
  readonly intent: "steer" | "promoted_queued_to_steer";
  readonly unread: boolean;
  readonly conversation?: boolean;
}) {
  const gt = useGT();
  if (conversation) {
    return unread ? (
      <span className="me-1 text-xs text-muted-foreground" role="status">
        {gt`Waiting to be read`}
      </span>
    ) : null;
  }
  return (
    <SharedTooltipTrigger
      render={
        <div
          className="me-1 flex items-center justify-end gap-1 text-xs leading-none text-muted-foreground"
          data-user-message-intent={intent}
        />
      }
      label={
        unread
          ? gt`Waiting for the agent to read this. It reads steers between steps, after a running command finishes.`
          : intent === "promoted_queued_to_steer"
            ? gt`Originally queued, then promoted to steer the active turn`
            : gt`Steered the active turn`
      }
    >
      <Redo2Icon aria-hidden="true" className="size-3" />
      {unread
        ? gt`Steer · waiting to be read`
        : gt({ context: "noun, a message that steers the running turn" })`Steer`}
    </SharedTooltipTrigger>
  );
}

function RevertUserMessageButton({
  turnCount,
  messageId,
}: {
  turnCount: number;
  messageId: MessageId;
}) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const gt = useGT();

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={activity.isRevertingCheckpoint || activity.isWorking}
          onClick={() => ctx.onRevertToTurnCount(turnCount, messageId)}
          aria-label={gt`Edit from here`}
        />
      }
      label={
        <>
          <T>Edit from here</T>
        </>
      }
    >
      <PencilIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;

const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  quotes: ReturnType<typeof splitUserMessageFileQuotes>["quotes"];
  renderContextReference: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<ProviderMentionSkill>;
  markdownCwd: string | undefined;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const revealForFind = () => setExpanded(true);
  const revealRef = findRevealRef(revealForFind);
  const hasVisibleBody = props.text.trim().length > 0 || props.quotes.length > 0;
  const { ref: contentRef, tallEnough: canCollapse } = useTallEnoughToFold(
    props.collapsible !== false && hasVisibleBody,
  );
  const isCollapsed = canCollapse && !expanded;
  const showCollapseControl = canCollapse;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          ref={revealRef}
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-thread-find-text="true"
          data-thread-find-fold={isCollapsed ? "" : undefined}
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <div
            ref={contentRef}
            className={props.quotes.length ? "flex min-w-0 flex-col gap-2.5" : undefined}
          >
            <UserMessageBody
              text={props.text}
              renderContextReference={props.renderContextReference}
              skills={props.skills}
              markdownCwd={props.markdownCwd}
            />
            {props.quotes.map(({ record, start }) => (
              <div key={start} className="min-w-0">
                {props.renderContextReference(record)}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {showCollapseControl ? (
        <div className="mt-1.5 flex items-center justify-end gap-2" data-user-message-footer="true">
          {showCollapseControl ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
              className="-ml-1"
            >
              {expanded ? <T>Show less</T> : <T>Show full message</T>}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  renderContextReference?: (reference: ChatMarkdownContextReference) => ReactNode;
  skills: ReadonlyArray<ProviderMentionSkill>;
  markdownCwd: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  if (props.text.length === 0) {
    return null;
  }
  // Only the display copy uses context links. The actual prompt keeps its full file references.
  const secrets = pastedSecretReferenceFiles(props.text);
  const excluded = secrets.length ? markdownLinkExclusionRanges(props.text) : [];
  let text = props.text;
  for (let index = secrets.length - 1; index >= 0; index--) {
    const { name, start, end } = secrets[index]!;
    if (excluded.some((range) => range.start <= start && start < range.end)) continue;
    const href = formatComposerContextHref("secret", toComposerContextId(String(index)));
    text = text.slice(0, start) + `[${name}](${href})` + text.slice(end);
  }
  const renderReference = (reference: ChatMarkdownContextReference) => {
    if (reference.kind === "secret") {
      const secret = secrets[Number(reference.contextId)];
      if (secret) {
        return (
          <SavedSecretChip
            name={secret.name}
            copyMarkdown={props.text.slice(secret.start, secret.end)}
          />
        );
      }
    }
    return props.renderContextReference ? props.renderContextReference(reference) : reference.label;
  };
  return (
    <ChatMarkdown
      text={text}
      cwd={props.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={props.skills}
      className="text-message-foreground user-message-markdown"
      lineBreaks
      parseRawHtml={false}
      extensions={USER_MESSAGE_MARKDOWN}
      renderContextReference={secrets.length ? renderReference : props.renderContextReference}
      headingLevelOffset={MESSAGE_HEADING_LEVEL}
    />
  );
});

function canShareAttachment(attachment: ChatAttachment) {
  return (
    attachment.type === "image" ||
    (attachment.type === "file" &&
      (!("downloadable" in attachment) || attachment.downloadable !== false))
  );
}
