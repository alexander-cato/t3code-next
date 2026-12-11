import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

import {
  MAIN_PANE,
  listWorkspacePanes,
  migrateWorkspacePanes,
  readWorkspacePaneTree,
  replaceWorkspacePane,
  splitWorkspacePane,
  type SplitDirection,
  type WorkspacePaneTree,
} from "./workspacePaneTree";

export interface WorkspaceLayout {
  readonly tabs: readonly string[];
  readonly paneTree: WorkspacePaneTree;
  readonly recent: readonly string[];
}

export const EMPTY_WORKSPACE_LAYOUT: WorkspaceLayout = {
  tabs: [],
  paneTree: MAIN_PANE,
  recent: [],
};

const MAX_TABS = 20;
const MAX_RECENT = 20;

/** Moves the layout to the routed thread: the tab it was in now holds it, and a pane showing it swaps with the old main thread. */
export function followRoute(
  layout: WorkspaceLayout,
  previousKey: string | null,
  nextKey: string | null,
): WorkspaceLayout {
  if (nextKey === null || nextKey === previousKey) return layout;
  const recent = [nextKey, ...layout.recent.filter((key) => key !== nextKey)].slice(0, MAX_RECENT);
  let next: WorkspaceLayout = { ...layout, recent };
  const panes = listWorkspacePanes(layout.paneTree);
  if (panes.some((pane) => pane.kind === "chat" && pane.threadKey === nextKey)) {
    const previousIsSplit = panes.some(
      (pane) => pane.kind === "chat" && pane.threadKey === previousKey,
    );
    next = {
      ...next,
      paneTree: replaceWorkspacePane(
        layout.paneTree,
        nextKey,
        previousKey === null || previousIsSplit ? null : { kind: "chat", threadKey: previousKey },
      ),
    };
  }
  if (layout.tabs.length > 0 && !layout.tabs.includes(nextKey)) {
    const previousTab = previousKey === null ? -1 : layout.tabs.indexOf(previousKey);
    next = {
      ...next,
      tabs:
        previousTab === -1
          ? [...layout.tabs, nextKey].slice(-MAX_TABS)
          : layout.tabs.with(previousTab, nextKey),
    };
  }
  return next;
}

/** Adds `key` as a tab right after the current one; the caller then routes to it. */
export function openTab(
  layout: WorkspaceLayout,
  key: string,
  currentKey: string | null,
): WorkspaceLayout {
  const tabs =
    layout.tabs.length === 0 && currentKey !== null && currentKey !== key
      ? [currentKey]
      : layout.tabs.filter((tab) => tab !== key);
  const at = currentKey === null ? -1 : tabs.indexOf(currentKey);
  const nextTabs = at === -1 ? [...tabs, key] : tabs.toSpliced(at + 1, 0, key);
  return { ...layout, tabs: nextTabs.slice(-MAX_TABS) };
}

/** Removes a tab, and says where to go when it was the current one. One tab left is no strip. */
export function closeTab(
  layout: WorkspaceLayout,
  key: string,
  currentKey: string | null,
): { readonly layout: WorkspaceLayout; readonly navigateTo: string | null } {
  const index = layout.tabs.indexOf(key);
  if (index === -1) return { layout, navigateTo: null };
  const remaining = layout.tabs.toSpliced(index, 1);
  const navigateTo = key === currentKey ? (remaining[index] ?? remaining[index - 1] ?? null) : null;
  return { layout: { ...layout, tabs: remaining.length < 2 ? [] : remaining }, navigateTo };
}

export function adjacentTab(
  layout: WorkspaceLayout,
  currentKey: string | null,
  direction: 1 | -1,
): string | null {
  const { tabs } = layout;
  if (tabs.length < 2) return null;
  const index = currentKey === null ? -1 : tabs.indexOf(currentKey);
  if (index === -1) return direction === 1 ? tabs[0]! : tabs.at(-1)!;
  return tabs[(index + direction + tabs.length) % tabs.length]!;
}

export function openPane(
  layout: WorkspaceLayout,
  key: string,
  currentKey: string | null,
  direction: SplitDirection = "horizontal",
  target?: string,
): WorkspaceLayout {
  if (key === currentKey) return layout;
  const paneTree = splitWorkspacePane(
    layout.paneTree,
    { kind: "chat", threadKey: key },
    direction,
    target,
  );
  return paneTree === layout.paneTree ? layout : { ...layout, paneTree };
}

export function closePane(layout: WorkspaceLayout, key: string): WorkspaceLayout {
  const paneTree = replaceWorkspacePane(layout.paneTree, key, null);
  return paneTree === layout.paneTree ? layout : { ...layout, paneTree };
}

/** What a split with no thread named opens: the next tab, else the latest visit, not already shown. */
export function splitCandidate(
  layout: WorkspaceLayout,
  currentKey: string | null,
  isOpenable: (key: string) => boolean,
): string | null {
  const shown = new Set(
    listWorkspacePanes(layout.paneTree).flatMap((pane) =>
      pane.kind === "chat" ? [pane.threadKey] : [],
    ),
  );
  const at = currentKey === null ? -1 : layout.tabs.indexOf(currentKey);
  const tabOrder =
    at === -1 ? layout.tabs : [...layout.tabs.slice(at + 1), ...layout.tabs.slice(0, at)];
  for (const key of [...tabOrder, ...layout.recent]) {
    if (key !== currentKey && !shown.has(key) && isOpenable(key)) return key;
  }
  return null;
}

const isThreadKey = (value: unknown): value is string =>
  typeof value === "string" && parseScopedThreadKey(value) !== null;

export function decodeWorkspaceLayout(persisted: unknown): WorkspaceLayout {
  const value = (persisted ?? {}) as Record<string, unknown>;
  const keys = (field: unknown, max: number) =>
    Array.isArray(field) ? [...new Set(field.filter(isThreadKey))].slice(0, max) : [];
  const tabs = keys(value.tabs, MAX_TABS);
  return {
    tabs: tabs.length < 2 ? [] : tabs,
    paneTree:
      readWorkspacePaneTree(value.paneTree) ?? migrateWorkspacePanes(value.panes, value.paneSizes),
    recent: keys(value.recent, MAX_RECENT),
  };
}

interface WorkspaceLayoutStore extends WorkspaceLayout {
  readonly update: (change: (layout: WorkspaceLayout) => WorkspaceLayout) => void;
}

const layoutOf = ({ tabs, paneTree, recent }: WorkspaceLayout): WorkspaceLayout => ({
  tabs,
  paneTree,
  recent,
});

export const useWorkspaceLayoutStore = create<WorkspaceLayoutStore>()(
  persist(
    (set) => ({
      ...EMPTY_WORKSPACE_LAYOUT,
      update: (change) =>
        set((state) => {
          const current = layoutOf(state);
          const next = change(current);
          return next === current ? state : next;
        }),
    }),
    {
      name: "t3code:workspace-layout:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      version: 2,
      // Whatever an older or hand-edited save holds, hydration ends with a whole layout.
      migrate: (persisted) => decodeWorkspaceLayout(persisted),
      partialize: (state) => layoutOf(state),
      merge: (persisted, current) => ({ ...current, ...decodeWorkspaceLayout(persisted) }),
    },
  ),
);

export function readWorkspaceLayout(): WorkspaceLayout {
  return layoutOf(useWorkspaceLayoutStore.getState());
}

export function updateWorkspaceLayout(change: (layout: WorkspaceLayout) => WorkspaceLayout): void {
  useWorkspaceLayoutStore.getState().update(change);
}
