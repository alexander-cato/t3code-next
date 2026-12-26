import type { DesignLayer, DesignLayerId } from "@t3tools/contracts/design";

import {
  DESIGN_DEFAULT_FONT_SIZE,
  DESIGN_DEFAULT_TEXT_COLOR,
  DESIGN_FONT_FAMILY,
  DESIGN_LINE_HEIGHT,
  type DesignBounds,
  layersByParent,
  wrapText,
} from "./designCanvas.logic";

/** Chromium refuses canvases past this many pixels on a side. */
const MAX_CANVAS_SIDE = 8192;

/** Paints `bounds` of the design the way the panel shows it, at up to 2x, and returns a PNG. */
export async function renderDesignPng(
  layers: ReadonlyArray<DesignLayer>,
  bounds: DesignBounds,
): Promise<Blob> {
  const scale = Math.min(2, MAX_CANVAS_SIDE / bounds.width, MAX_CANVAS_SIDE / bounds.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bounds.width * scale));
  canvas.height = Math.max(1, Math.round(bounds.height * scale));
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("This browser cannot draw the design.");
  context.scale(scale, scale);
  context.translate(-bounds.x, -bounds.y);
  const byParent = layersByParent(layers);
  const paint = (parentId: DesignLayerId | null, originX: number, originY: number) => {
    for (const layer of byParent.get(parentId) ?? []) {
      paintLayer(context, layer, originX + layer.x, originY + layer.y, () =>
        paint(layer.id, originX + layer.x, originY + layer.y),
      );
    }
  };
  paint(null, 0, 0);
  return await new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("The design could not be exported."))),
      "image/png",
    ),
  );
}

function shapePath(
  context: CanvasRenderingContext2D,
  layer: DesignLayer,
  x: number,
  y: number,
  inset: number,
) {
  const width = Math.max(0, layer.width - inset * 2);
  const height = Math.max(0, layer.height - inset * 2);
  context.beginPath();
  if (layer.kind === "ellipse") {
    context.ellipse(
      x + layer.width / 2,
      y + layer.height / 2,
      width / 2,
      height / 2,
      0,
      0,
      Math.PI * 2,
    );
  } else {
    const radius = Math.max(0, Math.min((layer.radius ?? 0) - inset, width / 2, height / 2));
    context.roundRect(x + inset, y + inset, width, height, radius);
  }
}

function paintLayer(
  context: CanvasRenderingContext2D,
  layer: DesignLayer,
  x: number,
  y: number,
  paintChildren: () => void,
) {
  context.save();
  context.globalAlpha *= layer.opacity ?? 1;
  if (layer.fill) {
    shapePath(context, layer, x, y, 0);
    context.fillStyle = layer.fill;
    context.fill();
  }
  if (layer.kind === "frame") {
    shapePath(context, layer, x, y, 0);
    context.save();
    context.clip();
    paintChildren();
    context.restore();
  }
  if (layer.text && layer.kind !== "frame") paintText(context, layer, x, y);
  const strokeWidth = layer.strokeWidth ?? (layer.stroke ? 1 : 0);
  if (layer.stroke && strokeWidth > 0) {
    // CSS borders sit inside the box, so the stroke's center line is inset by half its width.
    shapePath(context, layer, x, y, strokeWidth / 2);
    context.strokeStyle = layer.stroke;
    context.lineWidth = strokeWidth;
    context.stroke();
  }
  context.restore();
}

function paintText(context: CanvasRenderingContext2D, layer: DesignLayer, x: number, y: number) {
  const padding = layer.padding ?? 0;
  const fontSize = layer.fontSize ?? DESIGN_DEFAULT_FONT_SIZE;
  const lineHeight = fontSize * DESIGN_LINE_HEIGHT;
  const innerWidth = Math.max(0, layer.width - padding * 2);
  context.save();
  context.beginPath();
  context.rect(x, y, layer.width, layer.height);
  context.clip();
  context.font = `${layer.fontWeight ?? 400} ${fontSize}px ${DESIGN_FONT_FAMILY}`;
  context.fillStyle = layer.color ?? DESIGN_DEFAULT_TEXT_COLOR;
  context.textBaseline = "middle";
  const align = layer.textAlign ?? "left";
  context.textAlign = align;
  const lineX =
    align === "center"
      ? x + layer.width / 2
      : align === "right"
        ? x + layer.width - padding
        : x + padding;
  const lines = wrapText(layer.text ?? "", innerWidth, (text) => context.measureText(text).width);
  lines.forEach((line, index) => {
    context.fillText(line, lineX, y + padding + lineHeight * index + lineHeight / 2);
  });
  context.restore();
}
