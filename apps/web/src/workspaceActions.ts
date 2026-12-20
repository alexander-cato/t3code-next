import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  delegatedWorkerAttentionByParent,
  type DelegatedWorkerAttention,
} from "@t3tools/client-runtime/state/delegated-worker-attention";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { withoutQueuedQuestions } from "@t3tools/client-runtime/state/question-inbox";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "./components/ui/toast";
import { nextNeedsYou, rankNeedsYou, type NeedsYouEntry } from "./needsYou";
import { selectThreadRightPanelState, useRightPanelStore } from "./rightPanelStore";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readDelegatedUnderParent, readThreadShell, readThreadShells } from "./state/entities";
import { decisionInboxOpen, openDecisionInbox, questionInbox } from "./state/questionInbox";
import { environmentThreadShells } from "./state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "./threadRoutes";
import {
  adjacentTab,
  closePane,
  closeTab,
  openPane,
  openTab,
  readWorkspaceLayout,
  splitCandidate,
  updateWorkspaceLayout,
} from "./workspaceLayoutStore";

import type { WorkspaceToolSurface } from "./components/workspace/workspaceToolPanes";
import {
  filterWorkspacePanes,
  listWorkspacePanes,
  measureWorkspace,
  paneKey,
  replaceWorkspacePane,
  splitWorkspacePane,
  type SplitDirection,
  type WorkspacePane,
} from "./workspacePaneTree";

export function routeThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  return target?.kind === "server" ? scopedThreadKey(target.threadRef) : null;
}

export function navigateToThreadKey(router: AnyRouter, key: string): void {
  const ref = parseScopedThreadKey(key);
  if (ref === null) return;
  void router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
}

/** A thread the main area can show: listed, not archived, deleted or hidden by a tag filter. */
function isOpenableThreadKey(key: string): boolean {
  const ref = parseScopedThreadKey(key);
  if (ref === null) return false;
  const shell = readThreadShell(ref);
  return (
    shell !== null &&
    shell.archivedAt === null &&
    shell.deletedAt === null &&
    !appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom).has(threadKey(ref))
  );
}

export function openThreadInNewTab(router: AnyRouter, ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref);
  updateWorkspaceLayout((layout) => openTab(layout, key, routeThreadKey(router)));
  navigateToThreadKey(router, key);
}

/** Opens `ref` beside the main thread; with no thread routed, it simply becomes the main one. */
export function openThreadInSplit(
  router: AnyRouter,
  ref: ScopedThreadRef,
  direction?: SplitDirection,
  target?: string,
): void {
  const key = scopedThreadKey(ref);
  const current = routeThreadKey(router);
  if (current === null) {
    navigateToThreadKey(router, key);
    return;
  }
  updateWorkspaceLayout((layout) => openPane(layout, key, current, direction, target));
}

/** Splits with the next tab or the latest visited thread; says so when there is none. */
export function splitWithNextThread(router: AnyRouter): void {
  const current = routeThreadKey(router);
  const candidate =
    current === null ? null : splitCandidate(readWorkspaceLayout(), current, isOpenableThreadKey);
  if (current === null || candidate === null) {
    void getMessages().then((m) =>
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Nothing to open beside this thread")),
          description: m(
            msg("Open another thread first, or drag one from the sidebar to the edge of the chat."),
          ),
        }),
      ),
    );
    return;
  }
  updateWorkspaceLayout((layout) => openPane(layout, candidate, current));
}

export function splitRightPanelSurface(
  ref: ScopedThreadRef,
  surface: WorkspaceToolSurface,
  direction: SplitDirection,
  bounds: { width: number; height: number },
): void {
  const threadKey = scopedThreadKey(ref);
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, ref);
  if (!panel.surfaces.some((entry) => entry.id === surface.id)) return;
  const pane: WorkspacePane = { kind: surface.kind, threadKey, surfaceId: surface.id };
  const layout = readWorkspaceLayout();
  const available = filterWorkspacePanes(
    layout.paneTree,
    (entry) =>
      entry.kind === "main" ||
      entry.kind === "chat" ||
      store.byThreadKey[entry.threadKey]?.surfaces.some((tab) => tab.id === entry.surfaceId) ===
        true,
  );
  const remaining = replaceWorkspacePane(available, paneKey(pane), null);
  const paneTree = splitWorkspacePane(remaining, pane, direction, "main");
  const { panes } = measureWorkspace(paneTree, bounds.width, bounds.height, (entry) =>
    entry.kind === "chat"
      ? entry.threadKey !== threadKey && isOpenableThreadKey(entry.threadKey)
      : entry.kind !== "main" && entry.threadKey === threadKey,
  );
  if (!panes.some((entry) => entry.pane === pane)) {
    void getMessages().then((m) =>
      toastManager.add(
        stackedThreadToast({ type: "info", title: m(msg("Close a split pane to make room.")) }),
      ),
    );
    return;
  }
  updateWorkspaceLayout(() => ({ ...layout, paneTree }));
  const splitIds = new Set(
    listWorkspacePanes(paneTree).flatMap((entry) =>
      "surfaceId" in entry && entry.threadKey === threadKey ? [entry.surfaceId] : [],
    ),
  );
  if (panel.activeSurfaceId !== null && !splitIds.has(panel.activeSurfaceId)) return;
  const fallback = panel.surfaces.find((entry) => !splitIds.has(entry.id));
  if (fallback) store.activateSurface(ref, fallback.id);
  else store.close(ref);
}

export function closeSplitPane(key: string): void {
  updateWorkspaceLayout((layout) => closePane(layout, key));
}

/** Makes a pane's thread the main one; the old main thread takes the pane's place. */
export function promoteSplitPane(router: AnyRouter, key: string): void {
  navigateToThreadKey(router, key);
}

export function closeWorkspaceTab(router: AnyRouter, key: string): void {
  const result = closeTab(readWorkspaceLayout(), key, routeThreadKey(router));
  updateWorkspaceLayout(() => result.layout);
  if (result.navigateTo !== null) navigateToThreadKey(router, result.navigateTo);
}

/** False when there is no tab strip to cycle, so the key can do its usual job. */
export function cycleWorkspaceTab(router: AnyRouter, direction: 1 | -1): boolean {
  const layout = readWorkspaceLayout();
  const tabs = layout.tabs.filter(isOpenableThreadKey);
  const target = adjacentTab({ ...layout, tabs }, routeThreadKey(router), direction);
  if (target === null) return false;
  navigateToThreadKey(router, target);
  return true;
}

function readNeedsYouQueue(): NeedsYouEntry[] {
  const hidden = appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom);
  const queued = appAtomRegistry.get(questionInbox.queuedThreads);
  return rankNeedsYou(
    readThreadShells()
      .filter((shell) => !hidden.has(threadKey(scopeThreadRef(shell.environmentId, shell.id))))
      .map((shell) => withoutQueuedQuestions(shell, queued)),
    {
      now: new Date().toISOString(),
      delegatedUnderParent: readDelegatedUnderParent(),
      workerAttention: delegatedWorkerAttentionByParent(readThreadShells()),
    },
  );
}

/** Shows a stuck worker as a tab beside its parent, the way its parent's Agents list opens it. */
function openDelegatedWorker(router: AnyRouter, attention: DelegatedWorkerAttention): void {
  useRightPanelStore.getState().openThread(attention.parent, attention.worker.threadId);
  if (routeThreadKey(router) !== scopedThreadKey(attention.parent)) {
    navigateToThreadKey(router, scopedThreadKey(attention.parent));
  }
}

/** Opens what an entry waits on: the thread, plus its stuck worker when that is the reason. */
export function openNeedsYouEntry(router: AnyRouter, entry: NeedsYouEntry): void {
  if (entry.reason === "worker" && entry.worker) {
    openDelegatedWorker(router, entry.worker);
    return;
  }
  navigateToThreadKey(router, entry.key);
}

let jumping = false;

/**
 * Opens the next thread Decisions cannot handle. Only the sidebar and Decisions keep the queue
 * loaded, so elsewhere this loads it for the jump instead of holding every thread's stream open.
 */
export async function jumpToNextNeedsYou(router: AnyRouter): Promise<void> {
  if (jumping) return;
  jumping = true;
  const release = appAtomRegistry.mount(questionInbox.queuedThreads);
  try {
    const next = nextNeedsYou(readNeedsYouQueue(), routeThreadKey(router));
    // Without a target, the notice still has to know whether Decisions holds a question.
    if (next === null || next.reason === "input") {
      const location = router.latestLocation;
      const decisionsOpen = appAtomRegistry.get(decisionInboxOpen);
      await questionsLoaded();
      // The user went somewhere else during the wait.
      if (router.latestLocation !== location) return;
      if (!decisionsOpen && appAtomRegistry.get(decisionInboxOpen)) return;
    }
    jumpToNeedsYou(router);
  } finally {
    jumping = false;
    release();
  }
}

/** An unreachable machine never loads, so its question falls back to opening the thread. */
function questionsLoaded(): Promise<void> {
  if (!appAtomRegistry.get(questionInbox.queue).loading) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    const unsubscribe = appAtomRegistry.subscribe(questionInbox.queue, ({ loading }) => {
      if (!loading) finish();
    });
  });
}

function jumpToNeedsYou(router: AnyRouter): void {
  const target = nextNeedsYou(readNeedsYouQueue(), routeThreadKey(router));
  if (target === null) {
    const questions = appAtomRegistry.get(questionInbox.count) > 0;
    void getMessages().then((m) =>
      toastManager.add({
        id: "needs-you-empty",
        type: "info",
        title: m(
          questions
            ? msg("Everything else is in Decisions")
            : msg("Nothing else needs you right now"),
        ),
        timeout: questions ? 5000 : 2000,
        ...(questions
          ? { actionProps: { children: m(msg("Decisions")), onClick: openDecisionInbox } }
          : {}),
      }),
    );
    return;
  }
  appAtomRegistry.set(decisionInboxOpen, false);
  openNeedsYouEntry(router, target);
}
