import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_WORKSPACE_LAYOUT,
  adjacentTab,
  closePane,
  closeTab,
  decodeWorkspaceLayout,
  followRoute,
  openPane,
  openTab,
  splitCandidate,
  type WorkspaceLayout,
} from "./workspaceLayoutStore";

import {
  MAIN_PANE,
  MAX_SPLIT_PANES,
  listWorkspacePanes,
  measureWorkspace,
  migrateWorkspacePanes,
  paneKey,
  replaceWorkspacePane,
  splitWorkspacePane,
} from "./workspacePaneTree";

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
    const next = followRoute(
      layout({ paneTree: migrateWorkspacePanes([B, C], [0.5, 0.3, 0.2]) }),
      A,
      B,
    );
    expect(next.paneTree).toEqual(migrateWorkspacePanes([A, C], [0.5, 0.3, 0.2]));
  });

  it("drops the pane when there is no main thread to swap in", () => {
    const next = followRoute(
      layout({ paneTree: migrateWorkspacePanes([B, C], [0.5, 0.3, 0.2]) }),
      null,
      B,
    );
    expect(next.paneTree).toEqual(migrateWorkspacePanes([C], [0.8, 0.2]));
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
    expect(one.paneTree).toEqual(migrateWorkspacePanes([B], [0.5, 0.5]));
    expect(openPane(one, A, A)).toBe(one);
    expect(openPane(one, B, A)).toBe(one);
    expect(listWorkspacePanes(closePane(openPane(one, C, A), B).paneTree).map(paneKey)).toEqual([
      "main",
      C,
    ]);
  });

  it("stops at the pane limit", () => {
    let next = EMPTY_WORKSPACE_LAYOUT;
    for (let index = 0; index <= MAX_SPLIT_PANES; index += 1) {
      next = openPane(next, `env:pane-${index}`, A);
    }
    expect(listWorkspacePanes(next.paneTree)).toHaveLength(MAX_SPLIT_PANES + 1);
  });

  it("picks the next tab, then the latest visit, that is not already on screen", () => {
    const tabs = layout({
      tabs: [A, B, C],
      paneTree: migrateWorkspacePanes([B], [0.5, 0.5]),
      recent: [A, D],
    });
    expect(splitCandidate(tabs, A, () => true)).toBe(C);
    expect(splitCandidate(layout({ recent: [A, B, D] }), A, (key) => key !== B)).toBe(D);
    expect(splitCandidate(layout({ recent: [A] }), A, () => true)).toBeNull();
  });

  it("keeps a vertical split beside the main chat and collapses its branch when a pane closes", () => {
    const chat = { kind: "chat", threadKey: B } as const;
    const terminal = { kind: "terminal", threadKey: A, surfaceId: "terminal:one" } as const;
    const sideBySide = splitWorkspacePane(MAIN_PANE, chat, "horizontal", "main");
    const nested = splitWorkspacePane(sideBySide, terminal, "vertical", B);
    const { panes, dividers } = measureWorkspace(nested, 1200, 600, () => true);
    expect(panes.map(({ pane, rect }) => [pane.kind, rect])).toEqual([
      ["main", { left: 0, top: 0, width: 600, height: 600 }],
      ["chat", { left: 600, top: 0, width: 600, height: 300 }],
      ["terminal", { left: 600, top: 300, width: 600, height: 300 }],
    ]);
    expect(dividers.map(({ split }) => split.direction)).toEqual(["horizontal", "vertical"]);
    expect(replaceWorkspacePane(nested, paneKey(terminal), null)).toEqual(sideBySide);
    expect(
      measureWorkspace(nested, 600, 600, () => true).panes.map(({ pane }) => pane.kind),
    ).toEqual(["main"]);
    expect(
      measureWorkspace(nested, 1200, 380, () => true).panes.map(({ pane }) => pane.kind),
    ).toEqual(["main", "chat"]);
  });

  it("restores the measured widths from a saved row of chat panes", () => {
    const tree = decodeWorkspaceLayout({ panes: [B, C], paneSizes: [0.5, 0.3, 0.2] }).paneTree;
    expect(
      measureWorkspace(tree, 2000, 600, () => true).panes.map(({ rect }) => rect.width),
    ).toEqual([1000, 600, 400]);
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
    ).toEqual({ tabs: [A, B], paneTree: migrateWorkspacePanes([C], [1, 1]), recent: [D] });
  });

  it("turns a lone tab or garbage into the empty layout", () => {
    expect(decodeWorkspaceLayout({ tabs: [A] })).toEqual(EMPTY_WORKSPACE_LAYOUT);
    expect(decodeWorkspaceLayout("garbage")).toEqual(EMPTY_WORKSPACE_LAYOUT);
    expect(decodeWorkspaceLayout(null)).toEqual(EMPTY_WORKSPACE_LAYOUT);
  });
});
