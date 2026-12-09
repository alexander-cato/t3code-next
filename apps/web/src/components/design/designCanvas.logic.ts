import type { DesignLayer, DesignLayerId } from "@t3tools/contracts";

export const DESIGN_FONT_FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
export const DESIGN_DEFAULT_TEXT_COLOR = "#111827";
export const DESIGN_DEFAULT_FONT_SIZE = 16;
export const DESIGN_LINE_HEIGHT = 1.25;

export interface DesignBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Layers by the frame they sit in, in paint order; top-level layers are under `null`. */
export function layersByParent(
  layers: ReadonlyArray<DesignLayer>,
): ReadonlyMap<DesignLayerId | null, ReadonlyArray<DesignLayer>> {
  const byParent = new Map<DesignLayerId | null, DesignLayer[]>();
  for (const layer of layers) {
    const key = layer.parentId ?? null;
    const siblings = byParent.get(key);
    if (siblings) siblings.push(layer);
    else byParent.set(key, [layer]);
  }
  return byParent;
}

/** Where a layer sits on the canvas, adding up the frames it is inside. */
export function absoluteBounds(
  layers: ReadonlyArray<DesignLayer>,
  layerId: DesignLayerId,
): DesignBounds | null {
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const layer = byId.get(layerId);
  if (layer === undefined) return null;
  let x = layer.x;
  let y = layer.y;
  const seen = new Set<DesignLayerId>([layer.id]);
  for (let parent = layer.parentId && byId.get(layer.parentId); parent;) {
    if (seen.has(parent.id)) break;
    seen.add(parent.id);
    x += parent.x;
    y += parent.y;
    parent = parent.parentId === undefined ? undefined : byId.get(parent.parentId);
  }
  return { x, y, width: layer.width, height: layer.height };
}

/** The box around every top-level layer, or null for an empty design. */
export function designBounds(layers: ReadonlyArray<DesignLayer>): DesignBounds | null {
  const topLevel = layers.filter((layer) => layer.parentId === undefined);
  if (topLevel.length === 0) return null;
  const left = Math.min(...topLevel.map((layer) => layer.x));
  const top = Math.min(...topLevel.map((layer) => layer.y));
  const right = Math.max(...topLevel.map((layer) => layer.x + layer.width));
  const bottom = Math.max(...topLevel.map((layer) => layer.y + layer.height));
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** Lines that fit `maxWidth`, breaking at spaces and keeping the text's own line breaks. */
export function wrapText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line.length === 0 ? word : `${line} ${word}`;
      if (line.length > 0 && measure(candidate) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

/** Ids short enough to read in a tool result, unique within the design. */
export function nextLayerId(layers: ReadonlyArray<DesignLayer>, kind: DesignLayer["kind"]): string {
  const taken = new Set(layers.map((layer) => layer.id));
  for (let index = 1; ; index += 1) {
    const id = `${kind}-${index}`;
    if (!taken.has(id)) return id;
  }
}

export function pngFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${slug.length > 0 ? slug : "design"}.png`;
}
