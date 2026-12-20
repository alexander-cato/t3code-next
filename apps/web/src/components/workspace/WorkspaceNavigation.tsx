import { useAtomMount } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { useThreadActionMenu } from "../../hooks/useThreadActionMenu";
import { readLocalApi } from "../../localApi";
import { registerCommands, type CommandHandler } from "../../shortcuts/dispatcher";
import { questionInbox } from "../../state/questionInbox";
import {
  cycleWorkspaceTab,
  jumpToNextNeedsYou,
  routeThreadKey as readRouteThreadKey,
  splitWithNextThread,
} from "../../workspaceActions";
import { followRoute, updateWorkspaceLayout } from "../../workspaceLayoutStore";
import type { ThreadActionMenuId } from "../threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** The attribute a split pane carries, so thread shortcuts act on the pane the keyboard is in. */
export const SPLIT_PANE_THREAD_ATTRIBUTE = "data-split-pane-thread";

function paneElementFor(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element
    ? target.closest<HTMLElement>(`[${SPLIT_PANE_THREAD_ATTRIBUTE}]`)
    : null;
}

function findMenuItem(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  id: ThreadActionMenuId,
): ContextMenuItem<ThreadActionMenuId> | null {
  return items.find((item) => item.id === id) ?? null;
}

function infoToast(title: string) {
  toastManager.add(stackedThreadToast({ type: "info", title }));
}

/**
 * Keeps tabs and split panes following the routed thread, and runs the workspace shortcuts:
 * tab cycling, the next thread that needs you, splitting, and the thread actions (archive,
 * snooze, mark unread) for the pane the keyboard is in.
 */
export function WorkspaceNavigation({
  routeThreadKey,
  active,
}: {
  readonly routeThreadKey: string | null;
  /** False while Settings or Usage cover the chat; nothing moves and no shortcut runs. */
  readonly active: boolean;
}) {
  const m = useMessages();
  const router = useRouter();
  // The jump shortcut reads this outside React, also while the sidebar that shows it is not mounted.
  useAtomMount(questionInbox.queuedThreads);
  const routeThreadRef = routeThreadKey === null ? null : parseScopedThreadKey(routeThreadKey);
  const { readMenu } = useThreadActionMenu({
    threadRef: routeThreadRef,
    projectCwd: null,
    canShareWithGuest: false,
  });
  const previousKeyRef = useRef<string | null>(null);

  // Before paint, so a pane swapping with the main thread never shows both empty for a frame.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the router decides the shown thread from many entry points; tabs and panes follow it here
  useLayoutEffect(() => {
    if (!active) return;
    const previous = previousKeyRef.current;
    previousKeyRef.current = routeThreadKey;
    updateWorkspaceLayout((layout) => followRoute(layout, previous, routeThreadKey));
  }, [active, routeThreadKey]);

  const runThreadAction = useEffectEvent(
    async (event: KeyboardEvent, action: "archive" | "mark-unread" | "snooze") => {
      const pane = paneElementFor(event.target);
      const paneKey = pane?.getAttribute(SPLIT_PANE_THREAD_ATTRIBUTE) ?? null;
      const target: ScopedThreadRef | null =
        paneKey === null ? routeThreadRef : parseScopedThreadKey(paneKey);
      const menu = readMenu(target);
      if (menu === null) return;
      if (action === "archive") {
        const item = findMenuItem(menu.items, "archive");
        if (item === null) return;
        if (item.disabled) {
          infoToast(m(msg("Stop the thread before archiving it.")));
          return;
        }
        await menu.run("archive");
        return;
      }
      if (action === "mark-unread") {
        if (findMenuItem(menu.items, "mark-unread") === null) {
          infoToast(m(msg("Only a thread with a finished run can be marked unread.")));
          return;
        }
        await menu.run("mark-unread");
        return;
      }
      if (findMenuItem(menu.items, "unsnooze") !== null) {
        await menu.run("unsnooze");
        return;
      }
      const snooze = findMenuItem(menu.items, "snooze");
      if (snooze === null) return;
      if (snooze.disabled || !snooze.children) {
        infoToast(m(msg("This thread cannot be snoozed right now.")));
        return;
      }
      const api = readLocalApi();
      if (!api) return;
      const anchor = (
        pane ?? document.querySelector("[data-chat-header]")
      )?.getBoundingClientRect();
      const position = anchor
        ? { x: Math.round(anchor.left + anchor.width / 2), y: Math.round(anchor.top + 48) }
        : { x: Math.round(window.innerWidth / 2), y: 64 };
      const clicked = await settlePromise(() => api.contextMenu.show(snooze.children!, position));
      if (clicked._tag === "Failure" || clicked.value === null) return;
      await menu.run(clicked.value);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the workspace shortcuts with the app's keyboard dispatcher while the chat is showing
  useEffect(() => {
    if (!active) return;
    const claim = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const threadAction =
      (action: "archive" | "mark-unread" | "snooze"): CommandHandler =>
      (event) => {
        if (readRouteThreadKey(router) === null && paneElementFor(event.target) === null) {
          return false;
        }
        claim(event);
        if (!event.repeat) void runThreadAction(event, action);
      };
    const cycle =
      (direction: 1 | -1): CommandHandler =>
      (event) => {
        if (!cycleWorkspaceTab(router, direction)) return false;
        claim(event);
      };
    return registerCommands({
      "workspace.nextTab": cycle(1),
      "workspace.previousTab": cycle(-1),
      "thread.nextNeedsYou": (event) => {
        claim(event);
        if (!event.repeat) jumpToNextNeedsYou(router);
      },
      "thread.split": (event) => {
        if (readRouteThreadKey(router) === null) return false;
        claim(event);
        if (!event.repeat) splitWithNextThread(router);
      },
      "thread.archive": threadAction("archive"),
      "thread.markUnread": threadAction("mark-unread"),
      "thread.snooze": threadAction("snooze"),
    });
  }, [active, router]);

  return null;
}
