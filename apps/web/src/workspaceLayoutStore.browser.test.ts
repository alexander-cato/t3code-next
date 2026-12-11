import { expect, it } from "vite-plus/test";

import {
  EMPTY_WORKSPACE_LAYOUT,
  readWorkspaceLayout,
  useWorkspaceLayoutStore,
  type WorkspaceLayout,
} from "./workspaceLayoutStore";

import { migrateWorkspacePanes, splitWorkspacePane } from "./workspacePaneTree";

const STORAGE_KEY = "t3code:workspace-layout:v1";
const A = "env:a";
const B = "env:b";
const C = "env:c";

/** Restores `saved` the way app start does; disposing clears it for the next test. */
async function restore(
  saved: string | null,
): Promise<{ readonly layout: WorkspaceLayout } & Disposable> {
  // Resetting first: the store saves on every change, which would overwrite the fixture.
  useWorkspaceLayoutStore.setState(EMPTY_WORKSPACE_LAYOUT);
  if (saved === null) localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, saved);
  const cleanup = {
    [Symbol.dispose]: () => {
      useWorkspaceLayoutStore.setState(EMPTY_WORKSPACE_LAYOUT);
      localStorage.removeItem(STORAGE_KEY);
    },
  };
  try {
    await useWorkspaceLayoutStore.persist.rehydrate();
  } catch {
    // An unreadable save leaves the layout the store already had.
  }
  return { layout: readWorkspaceLayout(), ...cleanup };
}

const saved = (state: unknown, version = 1) => JSON.stringify({ state, version });

it.each([
  { name: "a first run", saved: null, expected: EMPTY_WORKSPACE_LAYOUT },
  {
    name: "a saved layout",
    saved: saved({ tabs: [A, B], panes: [C], paneSizes: [0.6, 0.4], recent: [B, A] }),
    expected: { tabs: [A, B], paneTree: migrateWorkspacePanes([C], [0.6, 0.4]), recent: [B, A] },
  },
  {
    name: "a save that predates some fields",
    saved: saved({ tabs: [A, B] }),
    expected: { ...EMPTY_WORKSPACE_LAYOUT, tabs: [A, B] },
  },
  {
    name: "a save from an older version",
    saved: saved({ tabs: [A, B], panes: [C] }, 0),
    expected: { tabs: [A, B], paneTree: migrateWorkspacePanes([C], [0.5, 0.5]), recent: [] },
  },
  {
    name: "fields of the wrong type",
    saved: saved({ tabs: {}, panes: "env:c", paneSizes: null, recent: [7] }),
    expected: EMPTY_WORKSPACE_LAYOUT,
  },
  {
    name: "a save with no state",
    saved: JSON.stringify({ version: 1 }),
    expected: EMPTY_WORKSPACE_LAYOUT,
  },
])("restores $name as a whole layout", async ({ saved, expected }) => {
  using restored = await restore(saved);
  const { layout } = restored;
  expect(layout).toEqual(expected);
  for (const field of [layout.tabs, layout.recent]) {
    expect(Array.isArray(field)).toBe(true);
  }
});

it("keeps a whole layout when the save is not JSON", async () => {
  using restored = await restore("{");
  expect(restored.layout).toEqual(EMPTY_WORKSPACE_LAYOUT);
});

it("rehydrates a saved nested layout with browser and diff panes", async () => {
  const browser = { kind: "preview", threadKey: A, surfaceId: "browser:tab" } as const;
  const diff = { kind: "diff", threadKey: A, surfaceId: "diff" } as const;
  const beside = splitWorkspacePane(EMPTY_WORKSPACE_LAYOUT.paneTree, browser, "horizontal", "main");
  const paneTree = splitWorkspacePane(beside, diff, "vertical", "main");
  const expected = { ...EMPTY_WORKSPACE_LAYOUT, paneTree };
  using restored = await restore(saved(expected, 2));
  expect(restored.layout).toEqual(expected);
});
