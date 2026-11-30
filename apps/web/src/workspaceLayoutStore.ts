import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

/**
 * Which threads the main area shows, by scoped thread key. The routed thread is always the main
 * pane; `panes` sit to its right and `tabs` are slots the route moves between, like a browser's.
 * With fewer than two tabs there is no strip, and navigating never creates one.
 */
export interface WorkspaceLayout {
  readonly tabs: readonly string[];
  readonly panes: readonly string[];
  /** Fractions of the width for the main pane and then each of `panes`; they sum to 1. */
  readonly paneSizes: readonly number[];
  /** Visited threads, newest first: what a split with nothing named opens. */
  readonly recent: readonly string[];
}

export const EMPTY_WORKSPACE_LAYOUT: WorkspaceLayout = {
  tabs: [],
  panes: [],
  paneSizes: [1],
  recent: [],
};

const MAX_TABS = 20;
const MAX_RECENT = 20;
/** Panes beside the main one. Narrower windows show fewer; see `visiblePaneCount`. */
export const MAX_SPLIT_PANES = 5;
export const MIN_PANE_WIDTH_PX = 320;

const equalSizes = (count: number): number[] => Array.from({ length: count }, () => 1 / count);

function withPanes(layout: WorkspaceLayout, panes: readonly string[]): WorkspaceLayout {
  return { ...layout, panes, paneSizes: equalSizes(panes.length + 1) };
}

/** Moves the layout to the routed thread: the tab it was in now holds it, and a pane showing it swaps with the old main thread. */
export function followRoute(
  layout: WorkspaceLayout,
  previousKey: string | null,
  nextKey: string | null,
): WorkspaceLayout {
  if (nextKey === null || nextKey === previousKey) return layout;
  const recent = [nextKey, ...layout.recent.filter((key) => key !== nextKey)].slice(0, MAX_RECENT);
  let next: WorkspaceLayout = { ...layout, recent };
  const paneIndex = layout.panes.indexOf(nextKey);
  if (paneIndex !== -1) {
    if (previousKey !== null && !layout.panes.includes(previousKey)) {
      const panes = layout.panes.with(paneIndex, previousKey);
      next = { ...next, panes };
    } else {
      next = withPanes(
        next,
        layout.panes.filter((key) => key !== nextKey),
      );
    }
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
): WorkspaceLayout {
  if (key === currentKey || layout.panes.includes(key)) return layout;
  if (layout.panes.length >= MAX_SPLIT_PANES) return layout;
  return withPanes(layout, [...layout.panes, key]);
}

export function closePane(layout: WorkspaceLayout, key: string): WorkspaceLayout {
  if (!layout.panes.includes(key)) return layout;
  return withPanes(
    layout,
    layout.panes.filter((pane) => pane !== key),
  );
}

/** What a split with no thread named opens: the next tab, else the latest visit, not already shown. */
export function splitCandidate(
  layout: WorkspaceLayout,
  currentKey: string | null,
  isOpenable: (key: string) => boolean,
): string | null {
  const shown = (key: string) => key === currentKey || layout.panes.includes(key);
  const at = currentKey === null ? -1 : layout.tabs.indexOf(currentKey);
  const tabOrder =
    at === -1 ? layout.tabs : [...layout.tabs.slice(at + 1), ...layout.tabs.slice(0, at)];
  for (const key of [...tabOrder, ...layout.recent]) {
    if (!shown(key) && isOpenable(key)) return key;
  }
  return null;
}

/**
 * Moves the divider after pane `index` by `deltaFraction`, keeping both neighbours at least
 * `minFraction` wide. Other panes keep their width.
 */
export function resizePaneSizes(
  sizes: readonly number[],
  index: number,
  deltaFraction: number,
  minFraction: number,
): number[] {
  const left = sizes[index];
  const right = sizes[index + 1];
  if (left === undefined || right === undefined) return [...sizes];
  const pair = left + right;
  const nextLeft = Math.min(Math.max(left + deltaFraction, minFraction), pair - minFraction);
  if (pair < minFraction * 2) return [...sizes];
  return sizes.with(index, nextLeft).with(index + 1, pair - nextLeft);
}

/** How many panes beside the main one fit at `widthPx`, so none drops under the minimum width. */
export function visiblePaneCount(paneCount: number, widthPx: number): number {
  const fit = Math.floor(widthPx / MIN_PANE_WIDTH_PX) - 1;
  return Math.max(0, Math.min(paneCount, fit));
}

/** Sizes for the first `visible` panes, scaled to fill the width when narrower windows hide some. */
export function visiblePaneSizes(sizes: readonly number[], visible: number): number[] {
  const shown = sizes.slice(0, visible + 1);
  const total = shown.reduce((sum, size) => sum + size, 0);
  return total > 0 ? shown.map((size) => size / total) : equalSizes(visible + 1);
}

const isThreadKey = (value: unknown): value is string =>
  typeof value === "string" && parseScopedThreadKey(value) !== null;

export function decodeWorkspaceLayout(persisted: unknown): WorkspaceLayout {
  const value = (persisted ?? {}) as Record<string, unknown>;
  const keys = (field: unknown, max: number) =>
    Array.isArray(field) ? [...new Set(field.filter(isThreadKey))].slice(0, max) : [];
  const tabs = keys(value.tabs, MAX_TABS);
  const panes = keys(value.panes, MAX_SPLIT_PANES);
  const sizes = Array.isArray(value.paneSizes) ? value.paneSizes : [];
  const validSizes =
    sizes.length === panes.length + 1 &&
    sizes.every((size) => typeof size === "number" && Number.isFinite(size) && size > 0);
  return {
    tabs: tabs.length < 2 ? [] : tabs,
    panes,
    paneSizes: validSizes
      ? visiblePaneSizes(sizes as number[], panes.length)
      : equalSizes(panes.length + 1),
    recent: keys(value.recent, MAX_RECENT),
  };
}

interface WorkspaceLayoutStore extends WorkspaceLayout {
  readonly update: (change: (layout: WorkspaceLayout) => WorkspaceLayout) => void;
}

const layoutOf = ({ tabs, panes, paneSizes, recent }: WorkspaceLayout): WorkspaceLayout => ({
  tabs,
  panes,
  paneSizes,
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
      version: 1,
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
