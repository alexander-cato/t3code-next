import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

export type SplitDirection = "horizontal" | "vertical";
export type WorkspaceTool = "preview" | "terminal" | "diff";

export type WorkspacePane =
  | { readonly kind: "main" }
  | { readonly kind: "chat"; readonly threadKey: string }
  | {
      readonly kind: WorkspaceTool;
      readonly threadKey: string;
      readonly surfaceId: string;
    };

interface WorkspaceSplit {
  readonly kind: "split";
  readonly direction: SplitDirection;
  readonly fraction: number;
  readonly first: WorkspacePaneTree;
  readonly second: WorkspacePaneTree;
}

export type WorkspacePaneTree = WorkspacePane | WorkspaceSplit;

export const MAIN_PANE: WorkspacePane = { kind: "main" };
export const MAX_SPLIT_PANES = 5;
const MIN_PANE_WIDTH = 320;
const MIN_PANE_HEIGHT = 220;

export function toolPaneKey(threadKey: string, surfaceId: string): string {
  return JSON.stringify([threadKey, surfaceId]);
}

export function paneKey(pane: WorkspacePane): string {
  switch (pane.kind) {
    case "main":
      return "main";
    case "chat":
      return pane.threadKey;
    default:
      return toolPaneKey(pane.threadKey, pane.surfaceId);
  }
}

export function listWorkspacePanes(tree: WorkspacePaneTree): readonly WorkspacePane[] {
  return tree.kind === "split"
    ? [...listWorkspacePanes(tree.first), ...listWorkspacePanes(tree.second)]
    : [tree];
}

function mapPanes(
  tree: WorkspacePaneTree,
  visit: (pane: WorkspacePane) => WorkspacePaneTree | null,
): WorkspacePaneTree | null {
  if (tree.kind !== "split") return visit(tree);
  const first = mapPanes(tree.first, visit);
  const second = mapPanes(tree.second, visit);
  if (first === null || second === null) return first ?? second;
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}

export function filterWorkspacePanes(
  tree: WorkspacePaneTree,
  keep: (pane: WorkspacePane) => boolean,
): WorkspacePaneTree {
  return mapPanes(tree, (pane) => (pane.kind === "main" || keep(pane) ? pane : null)) ?? MAIN_PANE;
}

export function replaceWorkspacePane(
  tree: WorkspacePaneTree,
  key: string,
  replacement: WorkspacePane | null,
): WorkspacePaneTree {
  return (
    mapPanes(tree, (pane) =>
      pane.kind !== "main" && paneKey(pane) === key ? replacement : pane,
    ) ?? MAIN_PANE
  );
}

export function splitWorkspacePane(
  tree: WorkspacePaneTree,
  pane: WorkspacePane,
  direction: SplitDirection,
  target?: string,
): WorkspacePaneTree {
  const panes = listWorkspacePanes(tree);
  if (panes.length > MAX_SPLIT_PANES || panes.some((entry) => paneKey(entry) === paneKey(pane))) {
    return tree;
  }
  if (target === undefined) {
    return {
      kind: "split",
      direction,
      fraction: panes.length / (panes.length + 1),
      first: tree,
      second: pane,
    };
  }
  return (
    mapPanes(tree, (entry) =>
      paneKey(entry) === target
        ? { kind: "split", direction, fraction: 0.5, first: entry, second: pane }
        : entry,
    ) ?? tree
  );
}

const isThreadKey = (value: unknown): value is string =>
  typeof value === "string" && parseScopedThreadKey(value) !== null;

export function readWorkspacePaneTree(saved: unknown): WorkspacePaneTree | null {
  const seen = new Set<string>();
  function read(node: unknown, depth: number): WorkspacePaneTree | null {
    if (depth > MAX_SPLIT_PANES || node === null || typeof node !== "object") return null;
    const value = node as Record<string, unknown>;
    if (value.kind === "split") {
      const first = read(value.first, depth + 1);
      const second = read(value.second, depth + 1);
      if (!first || !second) return first ?? second;
      return {
        kind: "split",
        direction: value.direction === "vertical" ? "vertical" : "horizontal",
        fraction:
          typeof value.fraction === "number" && value.fraction > 0 && value.fraction < 1
            ? value.fraction
            : 0.5,
        first,
        second,
      };
    }
    const pane = readPane(value);
    if (!pane || seen.has(paneKey(pane))) return null;
    if (pane.kind !== "main" && seen.size - Number(seen.has("main")) >= MAX_SPLIT_PANES)
      return null;
    seen.add(paneKey(pane));
    return pane;
  }
  const tree = read(saved, 0);
  return seen.has("main") ? tree : null;
}

function readPane(value: Record<string, unknown>): WorkspacePane | null {
  if (value.kind === "main") return MAIN_PANE;
  if (!isThreadKey(value.threadKey)) return null;
  if (value.kind === "chat") return { kind: "chat", threadKey: value.threadKey };
  const { kind, threadKey, surfaceId } = value;
  if (typeof surfaceId !== "string") return null;
  if (
    (kind === "diff" && surfaceId === "diff") ||
    (kind === "preview" && surfaceId.startsWith("browser:") && surfaceId !== "browser:new") ||
    (kind === "terminal" && surfaceId.startsWith("terminal:"))
  ) {
    return { kind, threadKey, surfaceId };
  }
  return null;
}

export function migrateWorkspacePanes(panes: unknown, sizes: unknown): WorkspacePaneTree {
  const keys = Array.isArray(panes)
    ? [...new Set(panes.filter(isThreadKey))].slice(0, MAX_SPLIT_PANES)
    : [];
  const validSizes =
    Array.isArray(sizes) &&
    sizes.length === keys.length + 1 &&
    sizes.every((size) => typeof size === "number" && Number.isFinite(size) && size > 0);
  let total = validSizes ? Number(sizes[0]) : 1;
  return keys.reduce<WorkspacePaneTree>((first, threadKey, index) => {
    const weight = validSizes ? Number(sizes[index + 1]) : 1;
    const fraction = total / (total + weight);
    total += weight;
    return {
      kind: "split",
      direction: "horizontal",
      fraction,
      first,
      second: { kind: "chat", threadKey },
    };
  }, MAIN_PANE);
}

export function resizeWorkspaceSplit(
  tree: WorkspacePaneTree,
  target: WorkspaceSplit,
  fraction: number,
): WorkspacePaneTree {
  if (tree === target) return { ...target, fraction };
  if (tree.kind !== "split") return tree;
  const first = resizeWorkspaceSplit(tree.first, target, fraction);
  const second = resizeWorkspaceSplit(tree.second, target, fraction);
  return first === tree.first && second === tree.second ? tree : { ...tree, first, second };
}

interface PaneRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function minimumSize(
  tree: WorkspacePaneTree,
  visible: ReadonlySet<WorkspacePane>,
): Pick<PaneRect, "width" | "height"> | null {
  if (tree.kind !== "split") {
    return visible.has(tree) ? { width: MIN_PANE_WIDTH, height: MIN_PANE_HEIGHT } : null;
  }
  const first = minimumSize(tree.first, visible);
  const second = minimumSize(tree.second, visible);
  if (!first || !second) return first ?? second;
  return tree.direction === "horizontal"
    ? { width: first.width + second.width, height: Math.max(first.height, second.height) }
    : { width: Math.max(first.width, second.width), height: first.height + second.height };
}

export function measureWorkspace(
  tree: WorkspacePaneTree,
  width: number,
  height: number,
  isVisible: (pane: WorkspacePane) => boolean,
) {
  // Try each pane in layout order. A narrow or short window keeps its saved arrangement.
  const visible = new Set<WorkspacePane>();
  for (const pane of listWorkspacePanes(tree)) {
    if (pane.kind !== "main" && !isVisible(pane)) continue;
    visible.add(pane);
    const size = minimumSize(tree, visible);
    if (pane.kind !== "main" && size && (size.width > width || size.height > height)) {
      visible.delete(pane);
    }
  }
  const panes: Array<{ pane: WorkspacePane; rect: PaneRect }> = [];
  const dividers: Array<{
    key: string;
    split: WorkspaceSplit;
    rect: PaneRect;
    position: number;
    size: number;
    min: number;
    max: number;
  }> = [];
  function place(node: WorkspacePaneTree, rect: PaneRect, key: string) {
    if (node.kind !== "split") {
      if (visible.has(node)) panes.push({ pane: node, rect });
      return;
    }
    const first = minimumSize(node.first, visible);
    const second = minimumSize(node.second, visible);
    if (!first || !second) {
      if (first) place(node.first, rect, key + "0");
      if (second) place(node.second, rect, key + "1");
      return;
    }
    const horizontal = node.direction === "horizontal";
    const axis = horizontal ? "width" : "height";
    const size = rect[axis];
    const min = first[axis];
    const max = size - second[axis];
    const position = Math.min(max, Math.max(min, node.fraction * size));
    const secondRect = horizontal
      ? { ...rect, left: rect.left + position, width: size - position }
      : { ...rect, top: rect.top + position, height: size - position };
    dividers.push({
      key,
      split: node,
      rect: horizontal ? { ...secondRect, width: 0 } : { ...secondRect, height: 0 },
      position,
      size,
      min,
      max,
    });
    place(node.first, { ...rect, [axis]: position }, key + "0");
    place(node.second, secondRect, key + "1");
  }
  place(tree, { left: 0, top: 0, width, height }, "");
  return { panes, dividers };
}
