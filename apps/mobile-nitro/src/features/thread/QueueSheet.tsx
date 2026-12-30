import { openHydratedQueueEdit } from "@t3tools/client-runtime/queued-run-edit";
import {
  composerDraftsReadyAtom,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { showAlert } from "../../ui/uikit.ts";
import { isHeldCorrection } from "@t3tools/shared/sentMessageEdit";
import * as DateTime from "effect/DateTime";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
} from "@t3tools/client-runtime/composer-model-mentions";
import {
  invalidateQueueEditTap,
  openEditSentMessageSheet,
  pendingQueueEditor,
} from "./EditSentMessageSheet.tsx";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import {
  QUEUED_WAITS_FOR_TURN_START,
  queuedRunMoves,
  type QueuedThreadRun,
  type ThreadQueueWorkflowState,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  messageActivityLabel,
  isEditableQueuedMessage,
  resolveUserMessagePresentation,
  withoutVoiceReferences,
} from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerFileLinksToPlainText,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg, plural, part } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useScheduledTaskTitle,
} from "../../state/server.ts";
import {
  beginQueuedRunEdit,
  hasSavedQueueEdit,
  currentQueuedRunEdit,
  isQueuedRunEditSaving,
  removeQueuedRun,
  reorderQueuedRun,
  resumeQueue,
  sendQueuedRunNow,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
  useVoiceBlocksQueuedEdit,
} from "../../state/threadRun.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useMentionedModels } from "./mentionLinks.ts";
import { useMissingWorkspace } from "./useThreadWorkspace.ts";

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type QueueAction = "steer" | "edit" | "moveUp" | "moveDown" | "remove";

const targetAtom = Atom.make<QueueTarget | null>(null).pipe(Atom.keepAlive);

function QueuedAutomationSender(props: {
  readonly environmentId: EnvironmentId;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const taskTitle = useScheduledTaskTitle(props.environmentId, props.scheduledTaskId);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="calendar.badge.clock" size={11} color={theme.muted} />
      <Text
        fontSize={11}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {taskTitle ?? m(msg("Automation"))}
      </Text>
    </View>
  );
}

function openQueuedEdit(
  target: QueueTarget,
  runId: RunId,
  visible: () => boolean,
  onOpen?: (separate: boolean) => void,
) {
  const active = pendingQueueEditor();
  return openHydratedQueueEdit({
    read: () =>
      appAtomRegistry
        .get(environmentThreadDetails.queueWorkflowAtom(target))
        ?.queuedRuns.find(({ run }) => run.id === runId),
    load: waitForComposerDraftsLoaded,
    ready: () => appAtomRegistry.get(composerDraftsReadyAtom),
    isCurrent: () => active() && visible(),
    open: () => {
      const result = openCurrentQueuedEdit(target, runId);
      if (result && visible()) onOpen?.(result === "separate");
      return result;
    },
    report: (reason) => {
      void showAlert(mNow(msg("Edit pending message")), mNow(reason));
    },
  });
}

function openCurrentQueuedEdit(target: QueueTarget, runId: RunId) {
  if (
    !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope) ||
    currentQueuedRunEdit(target) ||
    isQueuedRunEditSaving(target)
  )
    return false;
  const entry = appAtomRegistry
    .get(environmentThreadDetails.queueWorkflowAtom(target))
    ?.queuedRuns.find(({ run }) => run.id === runId);
  if (!entry?.message || entry.context?.guest || !isEditableQueuedMessage(entry.message))
    return false;
  const pending = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(target));
  if (
    isHeldCorrection(entry.run, entry.message) ||
    hasSavedQueueEdit(target, runId) ||
    pending?.userInputs.length ||
    pending?.approvals.length
  ) {
    openEditSentMessageSheet({
      threadRef: target,
      messageId: entry.messageId,
      text: entry.text,
      queuedRunId: runId,
    });
    return "separate";
  }
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target));
  const followsThreadSelection = entry.message?.followsThreadSelection === true;
  const originalText = restoreTrailingTokenSpace(
    withoutVoiceReferences(
      entry.attachments.length ? stripAttachmentOnlyBootstrapPrompt(entry.text) : entry.text,
      entry.context,
      entry.attachments,
    ),
    (text) => [
      ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
      ...collectComposerModelMentions(text).filter((mention) =>
        /\s/u.test(text[mention.end] ?? ""),
      ),
    ],
  );
  beginQueuedRunEdit(target, {
    runId,
    messageId: entry.messageId,
    expectedUpdatedAt: DateTime.formatIso(entry.message.updatedAt),
    originalText,
    existingAttachments: entry.attachments,
    context: entry.context,
    followsThreadSelection,
    modelSelection: followsThreadSelection
      ? (thread?.projection.thread.modelSelection ?? entry.run.modelSelection)
      : entry.run.modelSelection,
  });
  return currentQueuedRunEdit(target)?.runId === runId;
}

/** apps/mobile's queue row text: references and citations as plain text, bootstrap prompts blank. */
function queuedDisplayText(text: string, hasAttachments: boolean): string {
  return hasAttachments && isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : assistantCitationsToPlainText(
        composerFileLinksToPlainText(
          replaceComposerContextReferences(text, (reference) => reference.label),
        ),
      ).trim();
}

function QueueContent() {
  const target = useAtomValue(targetAtom);
  return target === null ? null : <ThreadQueue target={target} />;
}

function canSendEntry(
  workflow: ThreadQueueWorkflowState | null | undefined,
  entry: QueuedThreadRun,
  editingRunId: RunId | undefined,
) {
  return (
    editingRunId !== entry.run.id &&
    (workflow?.canSendNow === true ||
      (workflow?.canPromoteToSteer === true &&
        !entry.stopBlocksPromotion &&
        !entry.waitsForTurnStart &&
        (!entry.startsOwnTurn || workflow.promoteSkipsCompaction === true)))
  );
}

/** apps/mobile's ThreadQueueSheet: the thread's queued messages, to send now, edit or remove. */
function ThreadQueue(props: { readonly target: QueueTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(target));
  const workspaceMissing = useMissingWorkspace(shell) !== null;
  const editing = useQueuedRunEdit(target);
  const voiceBlocked = useVoiceBlocksQueuedEdit(target);
  const savingEdit = useQueuedRunEditSaving(target);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [resuming, setResuming] = useState(false);

  const [failure, setFailure] = useState<{ reason: string; move?: boolean } | null>(null);
  const queuedRuns = workflow?.queuedRuns ?? [];
  const mentionedModels = useMentionedModels(
    target.environmentId,
    queuedRuns.map(({ text, message }) => message?.text ?? text).join("\n"),
  );
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const movesFor = (index: number) => (canOperate ? queuedRunMoves(queuedRuns, index, m) : []);
  const queueOffersSend = workflow?.canPromoteToSteer === true || workflow?.canSendNow === true;

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  const openedEditor = useRef(false);
  // Closes the native sheet once the server-side queue empties after it had runs.
  useEffect(() => {
    if (queuedRuns.length > 0) hadQueuedRuns.current = true;
    else if (
      hadQueuedRuns.current &&
      !openedEditor.current &&
      appAtomRegistry.get(targetAtom) === target
    )
      uikit().dismissSheet();
  }, [queuedRuns.length, target]);

  const operating = useRef(false);
  const canEditEntry = (entry: (typeof queuedRuns)[number]) =>
    canOperate &&
    !voiceBlocked &&
    !savingEdit &&
    entry.message !== undefined &&
    entry.context?.guest === undefined &&
    isEditableQueuedMessage(entry.message) &&
    editing === null &&
    currentQueuedRunEdit(target) === null &&
    !isQueuedRunEditSaving(target);

  const act = async (runId: RunId, action: QueueAction) => {
    if (operating.current || resuming || busyRunId !== null) return;
    const current = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(target));
    const currentRuns = current?.queuedRuns ?? [];
    const index = currentRuns.findIndex(({ run }) => run.id === runId);
    const entry = currentRuns[index];
    if (entry === undefined) return;
    if (action === "edit") {
      if (!canEditEntry(entry)) return;
      await openQueuedEdit(
        target,
        runId,
        () => appAtomRegistry.get(targetAtom) === target,
        (separate) => {
          if (separate) openedEditor.current = true;
          else uikit().dismissSheet();
        },
      );
      return;
    }
    const beforeRunId = (canOperate ? queuedRunMoves(currentRuns, index, m) : []).find(
      ({ id }) => id === action,
    )?.beforeRunId;
    if (action !== "steer" && action !== "remove" && beforeRunId === undefined) return;
    if (action === "steer" && (workspaceMissing || !canSendEntry(current, entry, editing?.runId)))
      return;
    invalidateQueueEditTap();
    operating.current = true;
    setBusyRunId(runId);
    setFailure(null);
    const result =
      beforeRunId !== undefined
        ? await reorderQueuedRun(target, runId, beforeRunId)
        : action === "remove"
          ? await removeQueuedRun(target, runId)
          : await sendQueuedRunNow(target, runId);
    operating.current = false;
    setBusyRunId(null);
    if (action !== "remove" && result?._tag === "Failure") {
      const reason = atomCommandFailureMessage(result, mNow);
      setFailure({ reason, move: beforeRunId !== undefined });
    }
  };

  return (
    <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24} background={theme.sheet}>
      {(workflow?.isHeld || (workflow?.queueRetry && canOperate)) && queuedRuns.length > 0 ? (
        <View
          key={workflow.queueRetry?.cancelledStartAttemptId ?? "held"}
          layout={{ gap: 8, paddingTop: 12, paddingBottom: 12 }}
        >
          <Text fontSize={14} color={theme.muted}>
            {workflow.correctionReview
              ? m(workflow.correctionReview)
              : workflow.queueRetry
                ? m(msg("Retrying sends queued messages without restarting the cancelled turn."))
                : m(msg("Queue paused"))}
          </Text>
          <Button
            label={workflow.queueRetry ? m(msg("Retry queue")) : m(msg("Resume queue"))}
            disabled={
              !!workflow.correctionReview || workspaceMissing || resuming || busyRunId !== null
            }
            onPress={() => {
              if (operating.current || workspaceMissing) return;
              invalidateQueueEditTap();
              operating.current = true;
              setResuming(true);
              void resumeQueue(target, workflow.queueRetry).then((result) => {
                operating.current = false;
                setResuming(false);
                if (result._tag === "Failure") {
                  const reason = atomCommandFailureMessage(result, mNow);
                  setFailure({ reason });
                }
              });
            }}
          />
        </View>
      ) : null}
      {failure === null ? null : (
        <Text key="failure" fontSize={14} color={theme.danger} layout={{ paddingTop: 12 }}>
          {failure.move
            ? failure.reason
            : m(msg`Could not send queued message. ${{ reason: failure.reason }}`)}
        </Text>
      )}
      {queuedRuns.length === 0 ? (
        <Text
          key="empty"
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingTop: 24 }}
        >
          {m(msg("No messages waiting in this queue."))}
        </Text>
      ) : null}
      {queuedRuns.map((entry, index) => {
        const { run, text, attachments, context, message } = entry;
        const offersSend = queueOffersSend && !entry.waitsForTurnStart;
        const isEditing = editing?.runId === run.id;
        const busy = resuming || busyRunId !== null;
        const canSend = !busy && !workspaceMissing && canSendEntry(workflow, entry, editing?.runId);
        const canEdit = !busy && canEditEntry(entry);
        const presentation = message ? resolveUserMessagePresentation(message) : null;
        const attributionKind = presentation?.attribution ?? null;
        const label = messageActivityLabel(attributionKind);
        const senderId = message?.linkedSender?.threadId ?? message?.senderThreadId;
        const senderTitle = senderId
          ? appAtomRegistry
              .get(
                environmentThreadShells.quietThreadShellAtom({
                  threadId: senderId,
                  environmentId: message?.linkedSender?.environmentId ?? target.environmentId,
                }),
              )
              ?.title.trim() || message?.linkedSender?.title.trim()
          : undefined;
        const attribution = context?.guest?.name ?? (label ? senderTitle || m(label) : undefined);
        const displayText = composerModelMentionsToPlainText(
          queuedDisplayText(
            withoutVoiceReferences(presentation?.text ?? text, context, attachments),
            context?.guest === undefined &&
              message?.context?.guest === undefined &&
              attachments.length > 0,
          ),
          (source) => mentionedModels.find((model) => model.source === source)?.label,
        );
        const title =
          displayText ||
          (attachments.length > 0 ? m(msg("Attachments")) : m(msg("Queued message")));
        return (
          <View key={run.id}>
            <View layout={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable
                onPress={() => {
                  if (canEdit) void act(run.id, "edit");
                }}
                layout={{
                  flex: 1,
                  minHeight: 56,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  {attributionKind === "automation" ? (
                    <QueuedAutomationSender
                      environmentId={target.environmentId}
                      scheduledTaskId={presentation?.scheduledTaskId}
                    />
                  ) : attribution ? (
                    <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                      {attribution}
                    </Text>
                  ) : null}
                  <Text
                    fontSize={14}
                    color={isEditing ? theme.muted : theme.foreground}
                    numberOfLines={3}
                    iosRenderer="label"
                  >
                    {title}
                  </Text>
                </View>
                {canEdit ? <Icon name="pencil" size={15} color={theme.muted} /> : null}
                {isEditing ? (
                  <Text fontSize={11} color={theme.primaryText}>
                    {m(
                      msg({ context: "status badge on the queued message being edited" })`Editing`,
                    ).toUpperCase()}
                  </Text>
                ) : null}
                <MenuOverlay
                  accessibilityTitle={[
                    m(msg`Actions for queued message ${{ number: index + 1 }}`),
                    attribution,
                    title,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  items={[
                    ...(offersSend
                      ? [
                          {
                            id: "steer",
                            title: m(msg("Send now")),
                            systemImage: "arrow.up",
                            disabled: !canSend,
                            group: "",
                            on: false,
                          },
                        ]
                      : []),
                    ...movesFor(index).map(({ id, title, beforeRunId }) => ({
                      id,
                      title,
                      systemImage: id === "moveUp" ? "chevron.up" : "chevron.down",
                      disabled: busy || beforeRunId === undefined,
                      group: "",
                      on: false,
                    })),
                    {
                      id: "edit",
                      title: m(msg({ context: "verb, menu action" })`Edit`),
                      systemImage: "pencil",
                      disabled: !canEdit,
                      group: "",
                      on: false,
                    },
                    {
                      id: "remove",
                      title: m(msg({ context: "verb, menu action" })`Remove`),
                      destructive: true,
                      disabled: busy,
                      group: "",
                      on: false,
                    },
                  ]}
                  onSelect={(id) => void act(run.id, id as QueueAction)}
                  onPress={() => {
                    if (canEdit) void act(run.id, "edit");
                  }}
                />
              </Pressable>
              {offersSend ? (
                <Pressable
                  onPress={() => {
                    if (canSend) void act(run.id, "steer");
                  }}
                  layout={{ paddingLeft: 16, alignSelf: "stretch", justifyContent: "center" }}
                >
                  <View
                    layout={{
                      minHeight: 36,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 16,
                      paddingRight: 16,
                    }}
                    style={{
                      background: theme.primary,
                      cornerRadius: 18,
                      opacity: canSend ? 1 : 0.4,
                    }}
                  >
                    <Icon name="arrow.up" size={13} color={theme.primaryForeground} />
                    <Text fontSize={14} fontWeight="medium" color={theme.primaryForeground}>
                      {m(msg("Send now"))}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
            {entry.waitsForTurnStart && !isEditing ? (
              <Text fontSize={12} color={theme.muted} layout={{ paddingBottom: 10 }}>
                {m(QUEUED_WAITS_FOR_TURN_START)}
              </Text>
            ) : null}
            <View layout={{ height: 1 }} style={{ background: theme.border }} />
          </View>
        );
      })}
    </ScrollPage>
  );
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;

/** Opens the native "Queued" sheet for a thread. Its React root is created once and reused. */
export function openQueueSheet(target: QueueTarget): void {
  invalidateQueueEditTap();
  const presentation = { ...target };
  appAtomRegistry.set(targetAtom, presentation);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <QueueContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg({ context: "title of the queued messages sheet" })`Queued`),
    "",
    true,
    () => {},
    () => {
      if (appAtomRegistry.get(targetAtom) === presentation) appAtomRegistry.set(targetAtom, null);
    },
  );
}

/** apps/mobile's queue pill above the composer: "N queued", opening the queue sheet. */
function QueueEditButton({ target }: { readonly target: QueueTarget }) {
  const lifetime = useRef<{ readonly owner: string; taps: number } | null>(null);
  const theme = useTheme();
  const m = useMessages();
  const runs = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target))?.queuedRuns;
  const entry = runs?.length === 1 ? runs[0] : undefined;
  const editing = useQueuedRunEdit(target);
  const voiceBlocked = useVoiceBlocksQueuedEdit(target);
  const saving = useQueuedRunEditSaving(target);
  // A delayed cache read belongs to this exact visible button.
  const owner = `${target.environmentId}:${target.threadId}:${entry?.run.id}`;
  useEffect(() => {
    lifetime.current = { owner, taps: 0 };
    return () => {
      lifetime.current = null;
    };
  }, [owner]);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  if (
    !canOperate ||
    voiceBlocked ||
    !entry?.message ||
    entry.context?.guest ||
    !isEditableQueuedMessage(entry.message) ||
    editing ||
    saving
  )
    return null;
  return (
    <Pressable
      onPress={() => {
        const shown = lifetime.current;
        if (!shown) return;
        const tap = ++shown.taps;
        void openQueuedEdit(
          target,
          entry.run.id,
          () =>
            lifetime.current === shown &&
            shown.taps === tap &&
            appAtomRegistry.get(targetAtom) === null,
        );
      }}
    >
      <GlassSurface
        cornerRadius={22}
        interactive
        layout={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingLeft: 12,
          paddingRight: 12,
        }}
      >
        <Icon name="pencil" size={14} color={theme.foreground} />
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {m(msg({ context: "verb, menu action" })`Edit`)}
        </Text>
      </GlassSurface>
    </Pressable>
  );
}

export function QueuedPill(props: { readonly target: QueueTarget; readonly count: number }) {
  const theme = useTheme();
  const m = useMessages();
  if (props.count === 0) return null;
  return (
    <View layout={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 6 }}>
      <Pressable onPress={() => openQueueSheet(props.target)}>
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="list.number" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {m(
              msg`${plural({ count: props.count }, { other: part`${{ count: props.count }} queued` })}`,
            )}
          </Text>
        </GlassSurface>
      </Pressable>
      {props.count === 1 ? <QueueEditButton target={props.target} /> : null}
    </View>
  );
}
