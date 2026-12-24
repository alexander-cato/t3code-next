import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { registerCommands } from "../../shortcuts/dispatcher";
import { readThreadShell } from "../../state/entities";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SPLIT_PANE_THREAD_ATTRIBUTE } from "./WorkspaceNavigation";

/**
 * Toggles the main thread's side chat: hides the panel when a side chat is showing, shows the
 * latest open one otherwise, and starts one when there is none.
 */
export function useSideChatToggleShortcut(input: {
  readonly enabled: boolean;
  readonly threadRef: ScopedThreadRef | null;
  readonly available: boolean;
  readonly disabledReason: string | null;
  readonly start: () => void;
}) {
  const m = useMessages();
  const toggle = useEffectEvent((event: KeyboardEvent): boolean => {
    const { threadRef } = input;
    if (threadRef === null) return false;
    // A split pane's own chat has no side panel; the key stays with it.
    if (
      event.target instanceof Element &&
      event.target.closest(`[${SPLIT_PANE_THREAD_ATTRIBUTE}]`) !== null
    ) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return true;
    const store = useRightPanelStore.getState();
    const panel = store.byThreadKey[scopedThreadKey(threadRef)];
    const sideChats = (panel?.surfaces ?? []).flatMap((surface) => {
      if (surface.kind !== "thread") return [];
      const shell = readThreadShell(scopeThreadRef(threadRef.environmentId, surface.threadId));
      return shell?.lineage.sideChat === true && shell.lineage.parentThreadId === threadRef.threadId
        ? [surface]
        : [];
    });
    if (panel?.isOpen && sideChats.some((surface) => surface.id === panel.activeSurfaceId)) {
      store.close(threadRef);
      return true;
    }
    const latest = sideChats.at(-1);
    if (latest) {
      store.openThread(threadRef, latest.threadId);
      return true;
    }
    if (!input.available) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: input.disabledReason ?? m(msg("Side chats are not available in this thread.")),
        }),
      );
      return true;
    }
    input.start();
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the side chat shortcut with the app's keyboard dispatcher while this is the main chat
  useEffect(() => {
    if (!input.enabled) return;
    return registerCommands({ "thread.toggleSideChat": (event) => toggle(event) });
  }, [input.enabled]);
}
