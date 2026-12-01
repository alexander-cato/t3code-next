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
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "./components/ui/toast";
import { m } from "./i18n/messages";
import { nextNeedsYou, rankNeedsYou, type NeedsYouEntry } from "./needsYou";
import { useRightPanelStore } from "./rightPanelStore";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readDelegatedUnderParent, readThreadShell, readThreadShells } from "./state/entities";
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
export function openThreadInSplit(router: AnyRouter, ref: ScopedThreadRef): void {
  const key = scopedThreadKey(ref);
  const current = routeThreadKey(router);
  if (current === null) {
    navigateToThreadKey(router, key);
    return;
  }
  updateWorkspaceLayout((layout) => openPane(layout, key, current));
}

/** Splits with the next tab or the latest visited thread; says so when there is none. */
export function splitWithNextThread(router: AnyRouter): void {
  const current = routeThreadKey(router);
  const candidate =
    current === null ? null : splitCandidate(readWorkspaceLayout(), current, isOpenableThreadKey);
  if (current === null || candidate === null) {
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: m(msg("Nothing to open beside this thread")),
        description: m(
          msg("Open another thread first, or drag one from the sidebar to the edge of the chat."),
        ),
      }),
    );
    return;
  }
  updateWorkspaceLayout((layout) => openPane(layout, candidate, current));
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
  return rankNeedsYou(
    readThreadShells().filter(
      (shell) => !hidden.has(threadKey(scopeThreadRef(shell.environmentId, shell.id))),
    ),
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

export function jumpToNextNeedsYou(router: AnyRouter): void {
  const target = nextNeedsYou(readNeedsYouQueue(), routeThreadKey(router));
  if (target === null) {
    toastManager.add({
      id: "needs-you-empty",
      type: "info",
      title: m(msg("Nothing else needs you right now")),
      timeout: 2000,
    });
    return;
  }
  openNeedsYouEntry(router, target);
}
