import {
  DESIGN_LAYERS_MAX,
  type DesignLayer,
  type DesignLayerChange,
  type DesignLayerId,
} from "@t3tools/contracts";

/** Applies each change in order to `current` (or to nothing, with `replace`); returns a problem instead. */
export function applyDesignChanges(
  current: ReadonlyArray<DesignLayer>,
  changes: ReadonlyArray<DesignLayerChange>,
  options: { readonly replace?: boolean | undefined } = {},
): { readonly layers: ReadonlyArray<DesignLayer> } | { readonly problem: string } {
  let layers: DesignLayer[] = options.replace === true ? [] : [...current];
  for (const change of changes) {
    const index = layers.findIndex((layer) => layer.id === change.id);
    if (change.remove === true) {
      if (index !== -1) layers = withoutSubtree(layers, change.id);
      continue;
    }
    const { remove: _remove, parentId, ...fields } = change;
    const existing = layers[index];
    if (existing === undefined) {
      if (fields.kind === undefined || fields.width === undefined || fields.height === undefined) {
        return { problem: `New layer "${change.id}" needs kind, width and height.` };
      }
      layers.push({
        ...fields,
        kind: fields.kind,
        x: fields.x ?? 0,
        y: fields.y ?? 0,
        width: fields.width,
        height: fields.height,
        ...(parentId == null ? {} : { parentId }),
      });
      continue;
    }
    const { parentId: _parentId, ...rest } = existing;
    const nextParent = parentId === undefined ? existing.parentId : (parentId ?? undefined);
    layers[index] = {
      ...rest,
      ...fields,
      ...(nextParent === undefined ? {} : { parentId: nextParent }),
    };
  }
  const problem = designLayersProblem(layers);
  return problem === null ? { layers } : { problem };
}

function withoutSubtree(layers: ReadonlyArray<DesignLayer>, rootId: DesignLayerId): DesignLayer[] {
  const removed = new Set<DesignLayerId>([rootId]);
  // Children may come before their frame, so sweep until nothing new joins.
  for (let grew = true; grew;) {
    grew = false;
    for (const layer of layers) {
      if (layer.parentId !== undefined && removed.has(layer.parentId) && !removed.has(layer.id)) {
        removed.add(layer.id);
        grew = true;
      }
    }
  }
  return layers.filter((layer) => !removed.has(layer.id));
}

function designLayersProblem(layers: ReadonlyArray<DesignLayer>): string | null {
  if (layers.length > DESIGN_LAYERS_MAX) {
    return `A design holds at most ${DESIGN_LAYERS_MAX} layers.`;
  }
  const byId = new Map<DesignLayerId, DesignLayer>();
  for (const layer of layers) {
    if (byId.has(layer.id)) return `Two layers share the id "${layer.id}".`;
    byId.set(layer.id, layer);
  }
  for (const layer of layers) {
    const seen = new Set<DesignLayerId>([layer.id]);
    for (let parentId = layer.parentId; parentId !== undefined;) {
      const parent = byId.get(parentId);
      if (parent === undefined) return `Layer "${layer.id}" names a missing parent "${parentId}".`;
      if (parent.kind !== "frame") {
        return `Layer "${layer.id}" sits in "${parentId}", which is not a frame.`;
      }
      if (seen.has(parentId)) return `Layer "${layer.id}" is inside itself.`;
      seen.add(parentId);
      parentId = parent.parentId;
    }
  }
  return null;
}
