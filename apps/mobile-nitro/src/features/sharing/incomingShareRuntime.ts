import { fileAttachmentTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import {
  activeNavigationRouteAtom,
  openNewChatWithDraft,
} from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { flushComposerDrafts } from "../../state/composerDrafts.ts";
import { receiveComposerShare } from "../../state/composerRecovery.ts";
import { environmentCatalog } from "../../state/environments.ts";
import {
  beginNewChat,
  type NewChatDraft,
  isNewChatSending,
  newChatDraftAtom,
  newChatSent,
  updateNewChat,
} from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  currentQueuedRunEdit,
  isQueuedRunEditSaving,
  queuedRunEditsAtom,
  queuedRunEditSavingAtom,
} from "../../state/threadRun.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { newChatTargetsAtom } from "../newChat/newChatContext.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { parseIncomingSharePayloads, type ParsedIncomingShare } from "./incomingShareModel.ts";

const INITIAL_SHARE_CHECK_DELAY_MS = 350;
const APPLIED_SHARES_FILE = "incoming-share-applied.json";

let installed = false;
let running = false;
let pendingRerun = false;
const awaitingAck = new Map<string, readonly string[]>();
const waitingForTarget = new Set<string>();
type ShareOutcome = "applied" | "dismissed" | "waiting" | "retry";

// A native batch can be applied to the composer and then lose the process before its synchronous
// acknowledgment. This small receipt journal lets the next launch acknowledge it without merging
// the same text again. Entries are removed after acknowledgment and pruned when their native batch
// is already gone.
let appliedShareReceipts: Map<string, readonly string[]> | null = null;
let appliedShareWrites: Promise<void> = Promise.resolve();

function writeAppliedShareReceipts(): Promise<void> {
  if (appliedShareReceipts === null) return appliedShareWrites;
  const platform = t3Platform();
  if (typeof platform.writeCacheFile !== "function") return appliedShareWrites;
  const contents = JSON.stringify({
    version: 1,
    applied: [...appliedShareReceipts].map(([id, files]) => ({ id, files: [...files] })),
  });
  appliedShareWrites = appliedShareWrites
    .then(() => platform.writeCacheFile(APPLIED_SHARES_FILE, contents))
    .catch(() => undefined);
  return appliedShareWrites;
}

async function loadAppliedShareReceipts() {
  if (appliedShareReceipts !== null) return appliedShareReceipts;
  const receipts = new Map<string, readonly string[]>();
  const platform = t3Platform();
  try {
    if (typeof platform.readCacheFile === "function") {
      const raw = await platform.readCacheFile(APPLIED_SHARES_FILE);
      const document: unknown = raw === undefined ? undefined : JSON.parse(raw);
      const applied =
        typeof document === "object" && document !== null && "applied" in document
          ? document.applied
          : undefined;
      if (Array.isArray(applied)) {
        for (const entry of applied) {
          if (
            typeof entry !== "object" ||
            entry === null ||
            !("id" in entry) ||
            typeof entry.id !== "string" ||
            !("files" in entry) ||
            !Array.isArray(entry.files)
          )
            continue;
          receipts.set(
            entry.id,
            entry.files.filter((file: unknown): file is string => typeof file === "string"),
          );
        }
      }
    }
  } catch {
    // A malformed receipt journal must not block the underlying native handoff.
  }
  appliedShareReceipts = receipts;
  return receipts;
}

async function readAppliedShareReceipts(validIds: ReadonlySet<string>) {
  const receipts = await loadAppliedShareReceipts();
  let pruned = false;
  for (const id of receipts.keys()) {
    if (!validIds.has(id)) {
      receipts.delete(id);
      pruned = true;
    }
  }
  if (pruned) void writeAppliedShareReceipts();
  return receipts;
}

async function rememberAppliedShare(id: string, files: readonly string[]): Promise<void> {
  const receipts = await loadAppliedShareReceipts();
  receipts.set(id, files);
  await writeAppliedShareReceipts();
}

function forgetAppliedShare(id: string): void {
  if (appliedShareReceipts?.delete(id)) void writeAppliedShareReceipts();
}

/**
 * The host a new chat would use now: an enabled explicit pick, then connected enabled hosts in
 * catalog order, then the first enabled fallback. Project ordering never chooses a share host.
 */
function resolveNewChatEnvironmentId(draft: NewChatDraft | null): EnvironmentId | null {
  const targets = appAtomRegistry.get(newChatTargetsAtom);
  const targetById = new Map(targets.map((entry) => [entry.environmentId, entry]));
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const ordered = [...catalog.entries.keys()].flatMap((id) => {
    const entry = targetById.get(id);
    return entry === undefined ? [] : [entry];
  });
  const selected = draft?.environmentId ?? null;
  return (
    (selected !== null ? targetById.get(selected)?.environmentId : undefined) ??
    ordered.find((entry) => entry.connected)?.environmentId ??
    ordered[0]?.environmentId ??
    null
  );
}

function newChatReady() {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  return draft !== null && resolveNewChatEnvironmentId(draft) !== null;
}

async function applyShareToTarget(
  share: ParsedIncomingShare,
  target: ScopedThreadRef,
  destinationCurrent: () => boolean = () => true,
): Promise<ShareOutcome> {
  // The user did not include this share when they pressed Send. Keep it with the transcript for review.
  globalVoiceSession.cancelPendingSend(`${target.environmentId}:${target.threadId}`);
  const imported = await receiveComposerShare(target, share, destinationCurrent);
  if (imported === null) return "retry";
  const warnings = [
    ...share.oversizedNames.map((name) =>
      fileAttachmentTooLargeMessage(name, PROVIDER_SEND_TURN_MAX_FILE_BYTES, m),
    ),
    ...imported,
  ];
  if (warnings.length > 0) {
    // A presentation failure must not replay content already accepted by the composer.
    void Promise.resolve()
      .then(() => showAlert(m(msg("Some shared content was skipped")), warnings.join("\n")))
      .catch(() => undefined);
  }
  return "applied";
}

async function cleanupShareFiles(uris: ReadonlyArray<string>): Promise<void> {
  const platform = t3Platform();
  await Promise.allSettled(uris.map(async (uri) => platform.removeFileAtUri(uri)));
}

async function presentShare(
  share: ParsedIncomingShare,
  resumeNewChat = false,
): Promise<ShareOutcome> {
  const activeRoute = appAtomRegistry.get(activeNavigationRouteAtom);
  // If an existing thread is currently open on screen, let the user pick current thread vs new chat.
  if (!resumeNewChat && activeRoute.name === "Thread" && activeRoute.threadRef !== null) {
    const owner = currentQueuedRunEdit(activeRoute.threadRef);
    const choice = await chooseOption(m(msg("Add shared content")), [
      { title: m(msg("Current thread")), selected: false },
      { title: m(msg("New chat")), selected: false },
    ]);
    if (choice === 0) {
      const current = appAtomRegistry.get(activeNavigationRouteAtom);
      if (
        current.name !== "Thread" ||
        current.threadRef?.environmentId !== activeRoute.threadRef.environmentId ||
        current.threadRef?.threadId !== activeRoute.threadRef.threadId ||
        currentQueuedRunEdit(activeRoute.threadRef) !== owner ||
        isQueuedRunEditSaving(activeRoute.threadRef)
      )
        return "retry";
      return applyShareToTarget(share, activeRoute.threadRef);
    }
    if (choice === -1) return "dismissed";
    if (choice !== 1) return "retry";
  }

  // The draft atom, not the route snapshot, tells whether this destination is mid-send: the
  // picker may have suspended across navigation, and every NewChat-family screen edits it.
  const beforeSend = appAtomRegistry.get(newChatDraftAtom);
  const sending = beforeSend !== null && isNewChatSending(beforeSend.threadId) ? beforeSend : null;
  // A share that arrives mid-send goes to the next draft, not the thread being sent.
  if (beforeSend !== null) await newChatSent(beforeSend.threadId);
  let draft = appAtomRegistry.get(newChatDraftAtom);
  const routeAfterSend = appAtomRegistry.get(activeNavigationRouteAtom);
  const inNewChat =
    routeAfterSend.name === "NewChat" ||
    routeAfterSend.name === "NewChatBranch" ||
    routeAfterSend.name === "NewChatRepositories" ||
    routeAfterSend.name === "NewChatProject" ||
    routeAfterSend.name === "NewChatEnvironment";
  if (!resumeNewChat && (!inNewChat || draft === null)) {
    beginNewChat();
    // Keep the environment the sent draft was on, which the share would have used before.
    if (sending?.environmentId && appAtomRegistry.get(newChatDraftAtom)?.environmentId === null) {
      updateNewChat({ environmentId: sending.environmentId });
    }
    draft = appAtomRegistry.get(newChatDraftAtom);
  }
  const environmentId = resolveNewChatEnvironmentId(draft);
  if (draft === null || environmentId === null) {
    if (!resumeNewChat) openNewChatWithDraft();
    return "waiting";
  }

  updateNewChat({ environmentId });
  const destination = appAtomRegistry.get(newChatDraftAtom);
  if (destination === null) return "waiting";
  const threadId = destination.threadId;
  const destinationCurrent = () => {
    const current = appAtomRegistry.get(newChatDraftAtom);
    return current?.threadId === threadId && resolveNewChatEnvironmentId(current) === environmentId;
  };
  openNewChatWithDraft();
  if (!destinationCurrent()) return "retry";
  return applyShareToTarget(share, { environmentId, threadId }, destinationCurrent);
}

async function ingestOnce(attempted: Set<string>): Promise<void> {
  const platform = t3Platform();
  // Older bridges can only clear an entire slot. Leave it pending for a capable binary.
  if (
    typeof platform.getIncomingShareBatches !== "function" ||
    typeof platform.acknowledgeIncomingShare !== "function"
  )
    return;
  const batches = platform.getIncomingShareBatches();
  if (batches.length === 0) return;
  const receipts = await readAppliedShareReceipts(new Set(batches.map((batch) => batch.id)));
  for (const { id, payloads } of batches) {
    if (!id || attempted.has(id)) continue;
    attempted.add(id);
    try {
      let files = awaitingAck.get(id) ?? receipts.get(id);
      if (!files) {
        const parsed = parseIncomingSharePayloads(payloads);
        if (!parsed) continue;
        if (waitingForTarget.has(id) && !newChatReady()) {
          attempted.delete(id);
          continue;
        }
        const outcome = await presentShare(parsed, waitingForTarget.delete(id));
        if (outcome === "waiting") {
          waitingForTarget.add(id);
          attempted.delete(id);
          // Target readiness may have changed before the subscription knew to retry.
          if (newChatReady()) pendingRerun = true;
          continue;
        }
        if (outcome === "retry") {
          // A later navigation/edit/app-state event may make the destination stable; do not let
          // this run's attempted set suppress that retry.
          attempted.delete(id);
          continue;
        }
        if (outcome !== "applied" && outcome !== "dismissed") continue;
        files = parsed.allFileURIs;
        awaitingAck.set(id, files);
        if (outcome === "applied") {
          // Make the composer write reach disk before the receipt that suppresses reapplication.
          await flushComposerDrafts();
          await rememberAppliedShare(id, files);
        }
      }
      if (platform.acknowledgeIncomingShare(id)) {
        awaitingAck.delete(id);
        forgetAppliedShare(id);
        await cleanupShareFiles(files);
      }
    } catch {
      // Keep this handoff pending without blocking independent deliveries.
      continue;
    }
  }
}

function triggerIngest(): void {
  if (running) {
    pendingRerun = true;
    return;
  }
  running = true;
  void (async () => {
    const attempted = new Set<string>();
    do {
      pendingRerun = false;
      await ingestOnce(attempted).catch(() => undefined);
    } while (pendingRerun);
    running = false;
  })();
}

/**
 * Installs app-lifetime incoming share ingestion for iOS Share Extension and Android Share Intent.
 * Defers initial check past cold launch so startup stays under 500ms.
 */
export function installIncomingShareRuntime(): () => void {
  if (installed) return () => {};
  installed = true;

  const platform = t3Platform();
  try {
    platform.setIncomingShareListener(() => triggerIngest());
  } catch {}

  const stopAppState = onAppStateChange((state) => {
    if (state === "active") triggerIngest();
  });

  const resumeWaiting = () => {
    if (waitingForTarget.size > 0 && newChatReady()) triggerIngest();
  };
  const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, resumeWaiting);
  const stopTargets = appAtomRegistry.subscribe(newChatTargetsAtom, resumeWaiting);
  const stopDraft = appAtomRegistry.subscribe(newChatDraftAtom, resumeWaiting);
  // A share displaced by an open or saving queued-message edit stays native-pending; edit ownership
  // and save-state changes are the signal that the composer destination may be stable again.
  const stopEdits = appAtomRegistry.subscribe(queuedRunEditsAtom, () => triggerIngest());
  const stopEditSaves = appAtomRegistry.subscribe(queuedRunEditSavingAtom, () => triggerIngest());
  const stopNavigation = appAtomRegistry.subscribe(activeNavigationRouteAtom, () =>
    triggerIngest(),
  );

  const initialTimer = setTimeout(() => triggerIngest(), INITIAL_SHARE_CHECK_DELAY_MS);

  return () => {
    clearTimeout(initialTimer);
    stopAppState();
    stopCatalog();
    stopTargets();
    stopDraft();
    stopEdits();
    stopEditSaves();
    stopNavigation();
    try {
      platform.setIncomingShareListener(undefined);
    } catch {}
    installed = false;
  };
}
