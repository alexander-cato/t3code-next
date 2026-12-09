import {
  DESIGN_TEXT_MAX_LENGTH,
  type Design,
  type DesignId,
  type DesignLayer,
  type DesignLayerChange,
  type DesignLayerId,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  CircleIcon,
  DownloadIcon,
  FrameIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { designEnvironment } from "~/state/designs";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  absoluteBounds,
  DESIGN_DEFAULT_FONT_SIZE,
  DESIGN_DEFAULT_TEXT_COLOR,
  DESIGN_FONT_FAMILY,
  DESIGN_LINE_HEIGHT,
  designBounds,
  layersByParent,
  nextLayerId,
  pngFilename,
} from "./designCanvas.logic";
import { renderDesignPng } from "./designExport";

const CANVAS_GUTTER = 24;

/** The thread's project's designs: pick one, see it, select layers and edit them. */
export function DesignPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const shell = useThreadShell(threadRef);
  if (shell === null) return null;
  return (
    <DesignLibraryView
      key={`${threadRef.environmentId}:${shell.projectId}`}
      environmentId={threadRef.environmentId}
      projectId={shell.projectId}
    />
  );
}

function DesignLibraryView(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    designEnvironment.library({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );
  const create = useAtomCommand(designEnvironment.create, "design create");
  const [chosenId, setChosenId] = useState<DesignId | null>(null);
  const designs = query.data?.designs ?? [];
  // The newest design shows until one is picked, so an agent's new design appears on its own.
  const shownId = designs.find((design) => design.id === chosenId)?.id ?? designs[0]?.id ?? null;

  const createDesign = async () => {
    const result = await create({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        name: gt`Design ${{ number: designs.length + 1 }}`,
        layers: [{ id: "frame-1", kind: "frame", width: 1200, height: 800, fill: "#ffffff" }],
      },
    });
    if (result._tag === "Success") setChosenId(result.value.id);
  };

  if (query.error !== null && query.data === null) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        <T>Designs could not load.</T> {query.error}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-design-panel>
      <div className="flex items-center gap-1 border-b px-2 py-1.5">
        {designs.length > 0 ? (
          <Select
            value={shownId}
            onValueChange={(value) => {
              if (value !== null) setChosenId(value);
            }}
          >
            <SelectTrigger size="xs" variant="ghost" aria-label={gt`Design`}>
              <SelectValue>
                {(id: DesignId) => designs.find((design) => design.id === id)?.name ?? ""}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {designs.map((design) => (
                <SelectItem key={design.id} value={design.id}>
                  {design.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        <Button size="xs" variant="ghost" onClick={() => void createDesign()}>
          <PlusIcon aria-hidden="true" />
          <T>New design</T>
        </Button>
      </div>
      {shownId === null ? (
        query.data === null ? null : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
            <p>
              <T>No designs in this project yet.</T>
            </p>
            <p>
              <T>Ask the agent to design something, or start one with New design.</T>
            </p>
          </div>
        )
      ) : (
        <DesignEditor key={shownId} environmentId={props.environmentId} designId={shownId} />
      )}
    </div>
  );
}

function DesignEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly designId: DesignId;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    designEnvironment.design({
      environmentId: props.environmentId,
      input: { designId: props.designId },
    }),
  );
  const update = useAtomCommand(designEnvironment.update, "design edit");
  const remove = useAtomCommand(designEnvironment.delete, "design delete");
  const [selectedId, setSelectedId] = useState<DesignLayerId | null>(null);
  const [exporting, setExporting] = useState(false);
  const design = query.data;
  if (design === null) {
    return query.error === null ? null : (
      <div className="p-4 text-sm text-muted-foreground">{query.error}</div>
    );
  }
  const selected = design.layers.find((layer) => layer.id === selectedId) ?? null;

  const change = (changes: ReadonlyArray<DesignLayerChange>, extra?: { readonly name: string }) =>
    update({
      environmentId: props.environmentId,
      input: { designId: design.id, layers: changes, ...extra },
    });

  const addLayer = (kind: DesignLayer["kind"]) => {
    const id = nextLayerId(design.layers, kind);
    // New layers go into the selected frame, or the frame around the selected layer.
    const parentId =
      selected?.kind === "frame" ? selected.id : (selected?.parentId ?? topFrameId(design));
    const base = { id, kind, x: 40, y: 40, ...(parentId ? { parentId } : {}) };
    const layer: DesignLayerChange =
      kind === "text"
        ? { ...base, width: 320, height: 40, text: gt`Text`, fontSize: 24 }
        : kind === "frame"
          ? { ...base, width: 400, height: 300, fill: "#ffffff", stroke: "#e5e7eb" }
          : { ...base, width: 160, height: 120, fill: "#93c5fd", radius: kind === "rect" ? 8 : 0 };
    void change([layer]).then((result) => {
      if (result._tag === "Success") setSelectedId(id);
    });
  };

  const removeSelected = () => {
    if (selected === null) return;
    setSelectedId(selected.parentId ?? null);
    void change([{ id: selected.id, remove: true }]);
  };

  const exportPng = async () => {
    const target = selected?.kind === "frame" ? absoluteBounds(design.layers, selected.id) : null;
    const bounds = target ?? designBounds(design.layers);
    if (bounds === null) return;
    setExporting(true);
    const blob = await renderDesignPng(design.layers, bounds).catch(() => null);
    setExporting(false);
    if (blob === null) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = pngFilename(
      selected?.kind === "frame" ? (selected.name ?? design.name) : design.name,
    );
    anchor.click();
    // Delay revocation so browsers can open the download stream.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  return (
    <>
      <div className="flex items-center gap-0.5 border-b px-2 py-1">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Add frame`}
          onClick={() => addLayer("frame")}
        >
          <FrameIcon aria-hidden="true" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Add rectangle`}
          onClick={() => addLayer("rect")}
        >
          <SquareIcon aria-hidden="true" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Add ellipse`}
          onClick={() => addLayer("ellipse")}
        >
          <CircleIcon aria-hidden="true" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Add text`}
          onClick={() => addLayer("text")}
        >
          <TypeIcon aria-hidden="true" />
        </Button>
        <span className="flex-1" />
        <Button
          size="xs"
          variant="ghost"
          disabled={exporting || design.layers.length === 0}
          onClick={() => void exportPng()}
        >
          <DownloadIcon aria-hidden="true" />
          {selected?.kind === "frame" ? gt`Export frame` : gt`Export PNG`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Delete design`}
          onClick={() => {
            if (window.confirm(gt`Delete ${{ name: design.name }}? This cannot be undone.`)) {
              void remove({ environmentId: props.environmentId, input: { designId: design.id } });
            }
          }}
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
      </div>
      <DesignCanvas
        design={design}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onDelete={removeSelected}
      />
      <div className="flex max-h-[45%] min-h-0 shrink-0 border-t">
        <LayerList design={design} selectedId={selectedId} onSelect={setSelectedId} />
        <div className="min-w-0 flex-1 overflow-y-auto p-2">
          {selected === null ? (
            <DesignProperties
              key={`${design.id}:${design.name}`}
              design={design}
              onRename={(name) => void change([], { name })}
            />
          ) : (
            <LayerProperties
              key={`${selected.id}:${design.revision}`}
              layer={selected}
              onChange={(set) => void change([{ id: selected.id, ...set }])}
              onDelete={removeSelected}
            />
          )}
        </div>
      </div>
    </>
  );
}

function topFrameId(design: Design): DesignLayerId | undefined {
  return design.layers.find((layer) => layer.kind === "frame" && layer.parentId === undefined)?.id;
}

function DesignCanvas(props: {
  readonly design: Design;
  readonly selectedId: DesignLayerId | null;
  readonly onSelect: (id: DesignLayerId | null) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const [width, setWidth] = useState(0);
  const bounds = designBounds(props.design.layers);
  const scale =
    bounds === null || width === 0 ? 1 : Math.min(1, (width - CANVAS_GUTTER * 2) / bounds.width);
  const byParent = layersByParent(props.design.layers);
  const selection =
    props.selectedId === null ? null : absoluteBounds(props.design.layers, props.selectedId);

  return (
    <div
      ref={(node) => {
        if (!node) return;
        return observeResize(node, (entries) => {
          const entry = entries.at(-1);
          if (entry) setWidth(entry.contentRect.width);
        });
      }}
      role="application"
      aria-label={gt`Design canvas`}
      tabIndex={0}
      className="min-h-0 flex-1 overflow-auto bg-muted/40 outline-none"
      onPointerDown={() => props.onSelect(null)}
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onSelect(null);
        if ((event.key === "Delete" || event.key === "Backspace") && props.selectedId !== null) {
          event.preventDefault();
          props.onDelete();
        }
      }}
    >
      {bounds === null ? (
        <p className="p-6 text-center text-sm text-muted-foreground">
          <T>This design is empty. Add a frame to start.</T>
        </p>
      ) : (
        <div
          className="relative"
          style={{
            margin: CANVAS_GUTTER,
            width: bounds.width * scale,
            height: bounds.height * scale,
          }}
        >
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{
              width: bounds.width,
              height: bounds.height,
              transform: `scale(${scale}) translate(${-bounds.x}px, ${-bounds.y}px)`,
            }}
          >
            {renderLayers(byParent, null, props.onSelect)}
            {selection ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute outline-2 outline-primary"
                style={{
                  left: selection.x,
                  top: selection.y,
                  width: selection.width,
                  height: selection.height,
                  outlineWidth: 2 / scale,
                }}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function renderLayers(
  byParent: ReturnType<typeof layersByParent>,
  parentId: DesignLayerId | null,
  onSelect: (id: DesignLayerId) => void,
): ReactNode {
  return (byParent.get(parentId) ?? []).map((layer) => (
    <div
      key={layer.id}
      data-design-layer={layer.id}
      style={layerStyle(layer)}
      onPointerDown={(event) => {
        event.stopPropagation();
        onSelect(layer.id);
      }}
    >
      {layer.kind === "frame" ? renderLayers(byParent, layer.id, onSelect) : layer.text}
    </div>
  ));
}

/** Mirrors `renderDesignPng`, so the panel and the export look the same. */
function layerStyle(layer: DesignLayer): CSSProperties {
  const strokeWidth = layer.strokeWidth ?? (layer.stroke ? 1 : 0);
  return {
    position: "absolute",
    boxSizing: "border-box",
    left: layer.x,
    top: layer.y,
    width: layer.width,
    height: layer.height,
    overflow: "hidden",
    background: layer.fill,
    border: layer.stroke && strokeWidth > 0 ? `${strokeWidth}px solid ${layer.stroke}` : undefined,
    borderRadius: layer.kind === "ellipse" ? "50%" : layer.radius,
    opacity: layer.opacity,
    padding: layer.kind === "frame" ? undefined : layer.padding,
    color: layer.color ?? DESIGN_DEFAULT_TEXT_COLOR,
    fontFamily: DESIGN_FONT_FAMILY,
    fontSize: layer.fontSize ?? DESIGN_DEFAULT_FONT_SIZE,
    fontWeight: layer.fontWeight ?? 400,
    lineHeight: DESIGN_LINE_HEIGHT,
    textAlign: layer.textAlign,
    whiteSpace: "pre-wrap",
    overflowWrap: "normal",
  };
}

function LayerList(props: {
  readonly design: Design;
  readonly selectedId: DesignLayerId | null;
  readonly onSelect: (id: DesignLayerId) => void;
}) {
  const gt = useGT();
  const byParent = layersByParent(props.design.layers);
  const rows: Array<{ readonly layer: DesignLayer; readonly depth: number }> = [];
  // Topmost first, as design tools list layers.
  const walk = (parentId: DesignLayerId | null, depth: number) => {
    for (const layer of (byParent.get(parentId) ?? []).toReversed()) {
      rows.push({ layer, depth });
      if (layer.kind === "frame") walk(layer.id, depth + 1);
    }
  };
  walk(null, 0);
  return (
    <ul aria-label={gt`Layers`} className="w-40 shrink-0 overflow-y-auto border-e py-1 text-xs">
      {rows.map(({ layer, depth }) => (
        <li key={layer.id}>
          <button
            type="button"
            aria-pressed={layer.id === props.selectedId}
            className="flex w-full min-w-0 items-center gap-1.5 py-1 pe-2 text-left hover:bg-accent aria-pressed:bg-accent"
            style={{ paddingInlineStart: 8 + depth * 12 }}
            onClick={() => props.onSelect(layer.id)}
          >
            <LayerKindIcon kind={layer.kind} />
            <span className="min-w-0 truncate">{layer.name ?? layer.text ?? layer.id}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function LayerKindIcon({ kind }: { readonly kind: DesignLayer["kind"] }) {
  const className = "size-3 shrink-0 text-muted-foreground";
  switch (kind) {
    case "frame":
      return <FrameIcon aria-hidden="true" className={className} />;
    case "rect":
      return <SquareIcon aria-hidden="true" className={className} />;
    case "ellipse":
      return <CircleIcon aria-hidden="true" className={className} />;
    case "text":
      return <TypeIcon aria-hidden="true" className={className} />;
  }
}

function DesignProperties(props: {
  readonly design: Design;
  readonly onRename: (name: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2">
      <TextField
        label={gt`Name`}
        value={props.design.name}
        onCommit={(name) => {
          if (name.trim().length > 0) props.onRename(name.trim());
        }}
      />
      <p className="text-xs text-muted-foreground">
        <T>Select a layer on the canvas or in the list to edit it.</T>
      </p>
    </div>
  );
}

type LayerPatch = Omit<DesignLayerChange, "id" | "remove">;

function LayerProperties(props: {
  readonly layer: DesignLayer;
  readonly onChange: (set: LayerPatch) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { layer, onChange } = props;
  const number = (key: "x" | "y" | "width" | "height", label: string) => (
    <NumberField
      label={label}
      value={layer[key]}
      onCommit={(value) => onChange({ [key]: value })}
    />
  );
  const optionalNumber = (
    key: "strokeWidth" | "radius" | "padding" | "fontSize" | "opacity",
    label: string,
    fallback: number,
  ) => (
    <NumberField
      label={label}
      value={layer[key] ?? fallback}
      onCommit={(value) => onChange({ [key]: value })}
    />
  );
  const color = (key: "fill" | "stroke" | "color", label: string) => (
    <TextField
      label={label}
      value={layer[key] ?? ""}
      swatch={layer[key]}
      onCommit={(value) => onChange({ [key]: value.trim() })}
    />
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <LayerKindIcon kind={layer.kind} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{layer.id}</span>
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Delete layer`}
          onClick={props.onDelete}
        >
          <Trash2Icon aria-hidden="true" />
        </Button>
      </div>
      <TextField
        label={gt`Name`}
        value={layer.name ?? ""}
        onCommit={(name) => onChange({ name })}
      />
      <div className="grid grid-cols-2 gap-2">
        {number("x", "X")}
        {number("y", "Y")}
        {number("width", gt({ context: "layer size" })`Width`)}
        {number("height", gt({ context: "layer size" })`Height`)}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {color("fill", gt({ context: "layer background color" })`Fill`)}
        {color("stroke", gt({ context: "layer border color" })`Border`)}
        {optionalNumber("strokeWidth", gt`Border width`, layer.stroke ? 1 : 0)}
        {layer.kind === "ellipse" ? null : optionalNumber("radius", gt`Corner radius`, 0)}
        {optionalNumber("opacity", gt`Opacity`, 1)}
        {layer.kind === "frame" ? null : optionalNumber("padding", gt`Padding`, 0)}
      </div>
      {layer.kind === "frame" ? null : (
        <>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <T>Text</T>
            <Textarea
              size="sm"
              rows={3}
              maxLength={DESIGN_TEXT_MAX_LENGTH}
              defaultValue={layer.text ?? ""}
              onBlur={(event) => {
                const text = event.currentTarget.value;
                if (text !== (layer.text ?? "")) onChange({ text });
              }}
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            {color("color", gt({ context: "text color" })`Text color`)}
            {optionalNumber("fontSize", gt`Font size`, DESIGN_DEFAULT_FONT_SIZE)}
          </div>
        </>
      )}
    </div>
  );
}

function NumberField(props: {
  readonly label: string;
  readonly value: number;
  readonly onCommit: (value: number) => void;
}) {
  const commit = (raw: string) => {
    const value = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(value) && value !== props.value) props.onCommit(value);
  };
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {props.label}
      <Input
        size="compact"
        type="number"
        defaultValue={String(Math.round(props.value * 100) / 100)}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(event.currentTarget.value);
        }}
      />
    </label>
  );
}

function TextField(props: {
  readonly label: string;
  readonly value: string;
  readonly swatch?: string | undefined;
  readonly onCommit: (value: string) => void;
}) {
  const commit = (value: string) => {
    if (value !== props.value) props.onCommit(value);
  };
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        {props.swatch !== undefined ? (
          <span
            aria-hidden="true"
            className="size-3 shrink-0 rounded-sm border"
            style={{ background: props.swatch }}
          />
        ) : null}
        {props.label}
      </span>
      <Input
        size="compact"
        defaultValue={props.value}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(event.currentTarget.value);
        }}
      />
    </label>
  );
}
