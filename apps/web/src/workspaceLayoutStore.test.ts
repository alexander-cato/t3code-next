import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_WORKSPACE_LAYOUT,
  MAX_SPLIT_PANES,
  adjacentTab,
  closePane,
  closeTab,
  decodeWorkspaceLayout,
  followRoute,
  openPane,
  openTab,
  resizePaneSizes,
  splitCandidate,
  visiblePaneCount,
  visiblePaneSizes,
  type WorkspaceLayout,
} from "./workspaceLayoutStore";

const A = "env:a";
const B = "env:b";
const C = "env:c";
const D = "env:d";

const layout = (overrides: Partial<WorkspaceLayout>): WorkspaceLayout => ({
  ...EMPTY_WORKSPACE_LAYOUT,
  ...overrides,
});

describe("followRoute", () => {
  it("only remembers the visit while no tabs are open", () => {
    const next = followRoute(EMPTY_WORKSPACE_LAYOUT, A, B);
    expect(next.tabs).toEqual([]);
    expect(next.recent).toEqual([B]);
  });

  it("navigates inside the current tab, like a browser", () => {
    expect(followRoute(layout({ tabs: [A, B] }), A, C).tabs).toEqual([C, B]);
  });

  it("adds the thread as a tab when it arrives from outside the strip", () => {
    expect(followRoute(layout({ tabs: [A, B] }), null, C).tabs).toEqual([A, B, C]);
  });

  it("leaves the strip alone when moving between its tabs", () => {
    expect(followRoute(layout({ tabs: [A, B] }), A, B).tabs).toEqual([A, B]);
  });

  it("swaps a pane with the main thread when the pane's thread is routed", () => {
    const next = followRoute(layout({ panes: [B, C], paneSizes: [0.5, 0.3, 0.2] }), A, B);
    expect(next.panes).toEqual([A, C]);
    expect(next.paneSizes).toEqual([0.5, 0.3, 0.2]);
  });

  it("drops the pane when there is no main thread to swap in", () => {
    const next = followRoute(layout({ panes: [B, C], paneSizes: [0.5, 0.3, 0.2] }), null, B);
    expect(next.panes).toEqual([C]);
    expect(next.paneSizes).toEqual([0.5, 0.5]);
  });
});

describe("tabs", () => {
  it("opens the first extra tab next to the current thread", () => {
    expect(openTab(EMPTY_WORKSPACE_LAYOUT, B, A).tabs).toEqual([A, B]);
    expect(openTab(layout({ tabs: [A, C] }), B, A).tabs).toEqual([A, B, C]);
  });

  it("moves an already open tab next to the current one instead of duplicating it", () => {
    expect(openTab(layout({ tabs: [A, B, C] }), C, A).tabs).toEqual([A, C, B]);
  });

  it("closing the current tab goes to its right neighbour, then its left", () => {
    expect(closeTab(layout({ tabs: [A, B, C] }), B, B)).toEqual({
      layout: layout({ tabs: [A, C] }),
      navigateTo: C,
    });
    expect(closeTab(layout({ tabs: [A, B, C] }), C, C).navigateTo).toBe(B);
    expect(closeTab(layout({ tabs: [A, B, C] }), A, C).navigateTo).toBeNull();
  });

  it("closing down to one tab removes the strip", () => {
    expect(closeTab(layout({ tabs: [A, B] }), B, A).layout.tabs).toEqual([]);
  });

  it("cycles both ways and wraps", () => {
    const tabs = layout({ tabs: [A, B, C] });
    expect(adjacentTab(tabs, C, 1)).toBe(A);
    expect(adjacentTab(tabs, A, -1)).toBe(C);
    expect(adjacentTab(tabs, null, 1)).toBe(A);
    expect(adjacentTab(EMPTY_WORKSPACE_LAYOUT, A, 1)).toBeNull();
  });
});

describe("split panes", () => {
  it("opens panes to the right with equal widths, never the main thread twice", () => {
    const one = openPane(EMPTY_WORKSPACE_LAYOUT, B, A);
    expect(one.panes).toEqual([B]);
    expect(one.paneSizes).toEqual([0.5, 0.5]);
    expect(openPane(one, A, A)).toBe(one);
    expect(openPane(one, B, A)).toBe(one);
    expect(closePane(openPane(one, C, A), B).panes).toEqual([C]);
  });

  it("stops at the pane limit", () => {
    let next = EMPTY_WORKSPACE_LAYOUT;
    for (let index = 0; index <= MAX_SPLIT_PANES; index += 1) {
      next = openPane(next, `env:pane-${index}`, A);
    }
    expect(next.panes).toHaveLength(MAX_SPLIT_PANES);
  });

  it("picks the next tab, then the latest visit, that is not already on screen", () => {
    const tabs = layout({ tabs: [A, B, C], panes: [B], recent: [A, D] });
    expect(splitCandidate(tabs, A, () => true)).toBe(C);
    expect(splitCandidate(layout({ recent: [A, B, D] }), A, (key) => key !== B)).toBe(D);
    expect(splitCandidate(layout({ recent: [A] }), A, () => true)).toBeNull();
  });

  it("moves only the divider's two neighbours, and keeps both above the minimum", () => {
    expect(resizePaneSizes([0.4, 0.3, 0.3], 1, 0.1, 0.1)).toEqual([0.4, 0.4, 0.19999999999999996]);
    expect(resizePaneSizes([0.5, 0.5], 0, 0.9, 0.2)).toEqual([0.8, 0.19999999999999996]);
    expect(resizePaneSizes([0.5, 0.5], 0, -0.9, 0.2)).toEqual([0.2, 0.8]);
  });

  it("fits only as many panes as stay usable, and rescales the shown ones", () => {
    expect(visiblePaneCount(3, 700)).toBe(1);
    expect(visiblePaneCount(3, 300)).toBe(0);
    expect(visiblePaneCount(2, 4000)).toBe(2);
    expect(visiblePaneSizes([0.5, 0.25, 0.25], 1)).toEqual([2 / 3, 1 / 3]);
  });
});

describe("decodeWorkspaceLayout", () => {
  it("keeps valid thread keys and rebuilds sizes that do not match the panes", () => {
    expect(
      decodeWorkspaceLayout({
        tabs: [A, "nope", B, A],
        panes: [C],
        paneSizes: [1],
        recent: [D, 7],
      }),
    ).toEqual({ tabs: [A, B], panes: [C], paneSizes: [0.5, 0.5], recent: [D] });
  });

  it("turns a lone tab or garbage into the empty layout", () => {
    expect(decodeWorkspaceLayout({ tabs: [A] })).toEqual(EMPTY_WORKSPACE_LAYOUT);
    expect(decodeWorkspaceLayout("garbage")).toEqual(EMPTY_WORKSPACE_LAYOUT);
    expect(decodeWorkspaceLayout(null)).toEqual(EMPTY_WORKSPACE_LAYOUT);
  });
});
