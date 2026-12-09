import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A design is a static canvas of layers that agents and users edit together. It belongs to a
 * project, lives beside orchestration, and never reaches a provider unless an agent reads it.
 */
export const DESIGN_LAYERS_MAX = 400;
export const DESIGNS_PER_PROJECT_MAX = 100;
export const DESIGN_TEXT_MAX_LENGTH = 4_000;

export const DesignId = TrimmedNonEmptyString.pipe(Schema.brand("DesignId"));
export type DesignId = typeof DesignId.Type;

export const DesignLayerId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type DesignLayerId = typeof DesignLayerId.Type;

export const DesignName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

const Length = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const DesignLayerKind = Schema.Literals(["frame", "rect", "ellipse", "text"]);
export type DesignLayerKind = typeof DesignLayerKind.Type;

export const DesignTextAlign = Schema.Literals(["left", "center", "right"]);
export type DesignTextAlign = typeof DesignTextAlign.Type;

/** Colors are CSS colors. Text uses `color`; `fill` and `stroke` paint the box. */
const styleFields = {
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  fill: Schema.optionalKey(Schema.String),
  stroke: Schema.optionalKey(Schema.String),
  strokeWidth: Schema.optionalKey(Length),
  radius: Schema.optionalKey(Length),
  opacity: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  padding: Schema.optionalKey(Length),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(DESIGN_TEXT_MAX_LENGTH))),
  color: Schema.optionalKey(Schema.String),
  fontSize: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  fontWeight: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 900 })),
  ),
  textAlign: Schema.optionalKey(DesignTextAlign),
};

/**
 * One layer. Layers are a flat list: `parentId` names the frame a layer sits in, its `x`/`y` are
 * relative to that frame, and later layers paint over earlier ones.
 */
export const DesignLayer = Schema.Struct({
  id: DesignLayerId,
  kind: DesignLayerKind,
  parentId: Schema.optionalKey(DesignLayerId),
  x: Schema.Finite,
  y: Schema.Finite,
  width: Length,
  height: Length,
  ...styleFields,
});
export type DesignLayer = typeof DesignLayer.Type;

/**
 * Adds, changes or removes one layer by `id`. A new layer needs `kind`, `width` and `height` and
 * goes on top; an existing one keeps every field the change omits. `parentId: null` moves it to
 * the top level.
 */
export const DesignLayerChange = Schema.Struct({
  id: DesignLayerId,
  remove: Schema.optionalKey(Schema.Boolean),
  kind: Schema.optionalKey(DesignLayerKind),
  parentId: Schema.optionalKey(Schema.NullOr(DesignLayerId)),
  x: Schema.optionalKey(Schema.Finite),
  y: Schema.optionalKey(Schema.Finite),
  width: Schema.optionalKey(Length),
  height: Schema.optionalKey(Length),
  ...styleFields,
});
export type DesignLayerChange = typeof DesignLayerChange.Type;

export const Design = Schema.Struct({
  id: DesignId,
  projectId: ProjectId,
  name: Schema.String,
  layers: Schema.Array(DesignLayer),
  /** Counts saved changes, so clients and agents can tell versions apart. */
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Design = typeof Design.Type;

export const DesignSummary = Schema.Struct({
  id: DesignId,
  projectId: ProjectId,
  name: Schema.String,
  layerCount: NonNegativeInt,
  revision: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type DesignSummary = typeof DesignSummary.Type;

/** A project's designs, most recently changed first. */
export const DesignLibrary = Schema.Struct({
  projectId: ProjectId,
  designs: Schema.Array(DesignSummary),
});
export type DesignLibrary = typeof DesignLibrary.Type;

export const DesignLibrarySubscribeInput = Schema.Struct({ projectId: ProjectId });
export type DesignLibrarySubscribeInput = typeof DesignLibrarySubscribeInput.Type;

export const DesignSubscribeInput = Schema.Struct({ designId: DesignId });
export type DesignSubscribeInput = typeof DesignSubscribeInput.Type;

export const DesignLayerChanges = Schema.Array(DesignLayerChange).check(
  Schema.isMaxLength(DESIGN_LAYERS_MAX),
);

export const DesignCreateInput = Schema.Struct({
  projectId: ProjectId,
  name: DesignName,
  layers: Schema.optionalKey(DesignLayerChanges),
});
export type DesignCreateInput = typeof DesignCreateInput.Type;

export const DesignUpdateInput = Schema.Struct({
  designId: DesignId,
  name: Schema.optionalKey(DesignName),
  /** Clears every layer before `layers` apply. */
  replace: Schema.optionalKey(Schema.Boolean),
  layers: Schema.optionalKey(DesignLayerChanges),
});
export type DesignUpdateInput = typeof DesignUpdateInput.Type;

export const DesignDeleteInput = Schema.Struct({ designId: DesignId });
export type DesignDeleteInput = typeof DesignDeleteInput.Type;

export const DesignDeleteResult = Schema.Struct({ deleted: Schema.Boolean });
export type DesignDeleteResult = typeof DesignDeleteResult.Type;

export class DesignError extends Schema.TaggedError<DesignError>()("DesignError", {
  message: Schema.String,
  designId: Schema.optional(DesignId),
  cause: Schema.optional(Schema.Defect()),
}) {}
